import "server-only";
import type { ClientSession, Types } from "mongoose";
import type { z } from "zod";
import { MAX_CATEGORY_DEPTH, mergeAttributes, type AttributeDefinition } from "@/lib/category-attributes";
import type { AdminCategory } from "@/types/admin";
import type { Audience } from "@/types";
import { DEFAULT_AUDIENCE, getAudience } from "@/data/audiences";
import { buildCategoryTree, loadCategoryNodes, type CategoryNodeLean, type CategoryTree } from "@/server/catalog/category-tree";
import { loadEligibleCounts, storefrontVisibility, type StorefrontVisibility } from "@/server/catalog/category-visibility";
import { connectToDatabase } from "@/server/db/connect";
import { withTransaction } from "@/server/db/transaction";
import { badRequest, conflict, notFound } from "@/server/http/errors";
import { AUDIENCES } from "@/server/models/_shared";
import { Category } from "@/server/models/category.model";
import { Coupon } from "@/server/models/coupon.model";
import { Product } from "@/server/models/product.model";
import type { categoryAttributesBody, categoryBody, categoryPatch } from "@/server/validation/admin-catalog";
import { audit, type AuditActor } from "./audit.service";
import { categoryRefFilter, duplicateKeyMessage, refreshStorefront } from "./admin-catalog.shared";

/*
 * The category tree as the admin manages it. Main categories (one per audience, `isMain`) can be
 * edited and switched off but not deleted or moved; sub-categories can be nested up to
 * MAX_CATEGORY_DEPTH levels, moved within their main category, and deleted only when nothing
 * depends on them (or after their products are moved to another category).
 */

type CategoryBody = z.output<typeof categoryBody>;
type CategoryPatch = z.output<typeof categoryPatch>;

/** Sibling group of a category: same parent (sub-categories without one share their main category's group). */
function siblingKey(tree: CategoryTree, n: CategoryNodeLean) {
  if (n.isMain) return "main";
  return tree.parentOf(n)?._id.toString() ?? `audience:${n.audience}`;
}

const cleanAttributes = (defs: AttributeDefinition[] | null | undefined): AttributeDefinition[] =>
  (defs ?? []).map((d) => ({
    key: d.key,
    label: d.label,
    type: d.type,
    required: !!d.required,
    filterable: !!d.filterable,
    searchable: !!d.searchable,
    displayOrder: d.displayOrder ?? 0,
    options: [...(d.options ?? [])],
    unit: d.unit ?? null,
    helpText: d.helpText ?? null,
    min: d.min ?? null,
    max: d.max ?? null,
    maxLength: d.maxLength ?? null,
  }));

function toAdminCategory(tree: CategoryTree, n: CategoryNodeLean, counts: ProductCounts, visibility: StorefrontVisibility): AdminCategory {
  const parent = tree.parentOf(n);
  const branch = n.isMain ? [n, ...tree.nodes.filter((c) => c.audience === n.audience && !c.isMain)] : [n, ...tree.descendants(n)];
  const sum = (pick: (c: CountRow) => number) => branch.reduce((t, c) => t + pick(counts.get(c._id.toString()) ?? NO_COUNTS), 0);
  const own = counts.get(n._id.toString()) ?? NO_COUNTS;
  // The storefront's own rule (category-visibility.ts), plus the navigation flag along the branch.
  let hiddenReason = visibility.hiddenReason(n);
  if (!hiddenReason && tree.chain(n).some((c) => !c.isMain && c.visible === false)) hiddenReason = "not-in-navigation";
  return {
    id: n.slug,
    slug: n.slug,
    audience: n.audience as Audience,
    name: n.name,
    description: n.description ?? "",
    image: n.image?.url ?? "",
    imagePublicId: n.image?.publicId ?? null,
    isMain: !!n.isMain,
    parent: n.isMain || !parent || parent.isMain ? null : parent.slug,
    depth: tree.depth(n),
    isActive: n.isActive !== false,
    live: tree.isLive(n),
    visible: n.visible !== false,
    showInNavigation: n.visible !== false,
    showOnHomepage: n.showOnHomepage !== false,
    sortOrder: n.sortOrder ?? 0,
    seo: { title: n.seo?.title ?? "", description: n.seo?.description ?? "" },
    attributes: cleanAttributes(n.attributes),
    inheritedAttributes: cleanAttributes(tree.inheritedAttributesOf(n)),
    variantConfig: { sizeLabel: n.variantConfig?.sizeLabel ?? null, sizeOptions: [...(n.variantConfig?.sizeOptions ?? [])] },
    effectiveVariantConfig: tree.variantConfigOf(n),
    childCount: tree.children(n).length,
    productCount: own.total,
    totalProductCount: sum((c) => c.total),
    publishedProductCount: sum((c) => c.published),
    draftProductCount: sum((c) => c.draft),
    publicProductCount: n.isMain ? visibility.audienceCount(n.audience) : visibility.branchCount(n),
    publicVisible: hiddenReason === null,
    hiddenReason,
  };
}

/** Tree order: main categories in storefront order, each followed by its branch depth-first. */
function treeOrder(tree: CategoryTree): CategoryNodeLean[] {
  const out: CategoryNodeLean[] = [];
  const seen = new Set<string>();
  const visit = (n: CategoryNodeLean) => {
    if (seen.has(n._id.toString())) return;
    seen.add(n._id.toString());
    out.push(n);
    tree.children(n).forEach(visit);
  };
  for (const audience of AUDIENCES) {
    const main = tree.main(audience);
    if (main) visit(main);
    // Sub-categories of an audience with no main-category document yet (before the migration).
    tree.nodes.filter((n) => n.audience === audience && !n.isMain && !tree.parentOf(n)).forEach(visit);
  }
  tree.nodes.forEach(visit);
  return out;
}

interface CountRow {
  total: number;
  /** Status active and not hidden. */
  published: number;
  draft: number;
}
const NO_COUNTS: CountRow = { total: 0, published: 0, draft: 0 };
type ProductCounts = Map<string, CountRow>;

/** Products per (primary) category, split by status — one aggregation. */
async function productCounts(session?: ClientSession | null): Promise<ProductCounts> {
  const rows = await Product.aggregate<{ _id: unknown } & CountRow>([
    {
      $group: {
        _id: "$category",
        total: { $sum: 1 },
        published: { $sum: { $cond: [{ $and: [{ $eq: ["$status", "active"] }, { $ne: ["$visible", false] }] }, 1, 0] } },
        draft: { $sum: { $cond: [{ $eq: ["$status", "draft"] }, 1, 0] } },
      },
    },
  ]).session(session ?? null);
  return new Map(rows.map(({ _id, ...c }) => [String(_id), c]));
}

/** Tree, counts and storefront visibility, read together. */
async function loadAdminView() {
  const [nodes, counts] = await Promise.all([loadCategoryNodes(), productCounts()]);
  const tree = buildCategoryTree(nodes);
  const visibility = storefrontVisibility(tree, await loadEligibleCounts(tree));
  return { tree, counts, visibility };
}

export async function listAdminCategories(): Promise<AdminCategory[]> {
  await connectToDatabase();
  const { tree, counts, visibility } = await loadAdminView();
  return treeOrder(tree).map((n) => toAdminCategory(tree, n, counts, visibility));
}

async function getAdminCategory(ref: string) {
  const { tree, counts, visibility } = await loadAdminView();
  const doc = await Category.findOne(categoryRefFilter(ref), { _id: 1 }).lean();
  const n = doc && tree.byId(doc._id);
  if (!n) throw notFound("Category not found.");
  return toAdminCategory(tree, n, counts, visibility);
}

const imageDoc = (img: CategoryBody["image"], alt: string) =>
  img ? { url: img.url, publicId: img.publicId ?? undefined, width: img.width ?? undefined, height: img.height ?? undefined, alt: img.alt ?? alt } : null;

/** Where a new or moved sub-category goes: under `parentSlug`, or directly under its main category. */
function resolveParent(tree: CategoryTree, audience: string, parentSlug: string | null) {
  if (!parentSlug) {
    const main = tree.main(audience);
    return { node: main ?? null, depth: 0 };
  }
  const node = tree.bySlug(parentSlug);
  if (!node) throw badRequest("The parent category doesn't exist.");
  if (node.audience !== audience) throw badRequest(`The parent category belongs to ${getAudience(node.audience as Audience).label}, not ${getAudience(audience as Audience).label}.`);
  return { node, depth: tree.depth(node) };
}

function nextSortOrder(tree: CategoryTree, key: string, except?: Types.ObjectId) {
  const siblings = tree.nodes.filter((n) => siblingKey(tree, n) === key && (!except || !n._id.equals(except)));
  return siblings.reduce((max, n) => Math.max(max, n.sortOrder ?? 0), -1) + 1;
}

export async function createCategory(body: CategoryBody, actor: AuditActor) {
  await connectToDatabase();
  if ((AUDIENCES as readonly string[]).includes(body.slug)) throw conflict("This URL slug is reserved for a main category.");
  const tree = buildCategoryTree(await loadCategoryNodes());
  const parent = resolveParent(tree, body.audience, body.parent);
  if (parent.depth + 1 > MAX_CATEGORY_DEPTH) throw badRequest(`Categories can be nested at most ${MAX_CATEGORY_DEPTH} levels below a main category.`);
  const key = parent.node ? parent.node._id.toString() : `audience:${body.audience}`;
  try {
    await Category.create({
      slug: body.slug,
      audience: body.audience,
      name: body.name,
      description: body.description,
      image: imageDoc(body.image, body.name),
      parent: parent.node?._id ?? null,
      isActive: body.isActive,
      visible: body.visible,
      showOnHomepage: body.showOnHomepage,
      seo: body.seo,
      attributes: body.attributes,
      variantConfig: body.variantConfig,
      sortOrder: nextSortOrder(tree, key),
    });
  } catch (err) {
    duplicateKeyMessage(err);
    throw err;
  }
  const category = await getAdminCategory(body.slug);
  await audit(actor, "category.create", { type: "category", id: category.slug, label: category.name }, { parent: category.parent, depth: category.depth });
  refreshStorefront();
  return category;
}

export async function updateCategory(ref: string, patch: CategoryPatch, actor: AuditActor) {
  await connectToDatabase();
  const doc = await Category.findOne(categoryRefFilter(ref));
  if (!doc) throw notFound("Category not found.");
  const tree = buildCategoryTree(await loadCategoryNodes());
  const node = tree.byId(doc._id)!;
  const oldImage = doc.image?.publicId ?? null;

  if (doc.isMain) {
    if (patch.parent) throw badRequest("A main category can't be moved under another category.");
    if (patch.name !== undefined && patch.name !== doc.name) throw badRequest("A main category's name is part of the storefront's navigation and can't be renamed here.");
    if (patch.isActive === false && doc.audience === DEFAULT_AUDIENCE) {
      throw badRequest(`${doc.name} is the store's default collection and can't be deactivated.`);
    }
  } else if (patch.parent !== undefined) {
    const parent = resolveParent(tree, doc.audience, patch.parent);
    const current = tree.parentOf(node);
    const moving = (parent.node?._id.toString() ?? null) !== (current?._id.toString() ?? null);
    if (moving) {
      if (parent.node && (parent.node._id.equals(doc._id) || tree.descendants(node).some((d) => d._id.equals(parent.node!._id)))) {
        throw badRequest("A category can't be moved under itself or one of its own sub-categories.");
      }
      if (parent.depth + 1 + tree.height(node) > MAX_CATEGORY_DEPTH) {
        throw badRequest(`That would nest categories more than ${MAX_CATEGORY_DEPTH} levels below the main category.`);
      }
      doc.parent = parent.node?._id ?? null;
      doc.sortOrder = nextSortOrder(tree, parent.node ? parent.node._id.toString() : `audience:${doc.audience}`, doc._id);
    }
  }

  if (patch.name !== undefined) doc.name = patch.name;
  if (patch.description !== undefined) doc.description = patch.description;
  if (patch.visible !== undefined) doc.visible = patch.visible;
  if (patch.isActive !== undefined) doc.isActive = patch.isActive;
  if (patch.showOnHomepage !== undefined) doc.showOnHomepage = patch.showOnHomepage;
  if (patch.seo !== undefined) doc.set("seo", patch.seo);
  if (patch.attributes !== undefined) doc.set("attributes", patch.attributes);
  if (patch.variantConfig !== undefined) doc.set("variantConfig", patch.variantConfig);
  if (patch.image !== undefined) doc.set("image", imageDoc(patch.image, doc.name));
  await doc.save();
  const category = await getAdminCategory(doc.slug);
  const { attributes, ...logged } = patch;
  await audit(actor, "category.update", { type: "category", id: category.slug, label: category.name }, {
    ...logged,
    ...(attributes && { attributes: attributes.map((a) => a.key) }),
  });
  refreshStorefront();
  const removedImage = oldImage && oldImage !== (doc.image?.publicId ?? null) ? oldImage : null;
  return { category, removedImage };
}

/**
 * Deletes a sub-category. Refused for main categories, for categories with sub-categories, and
 * while products use it as their main sub-category — unless `reassignTo` names another active
 * sub-category of the same main category, in which case those products move there first.
 * Orders keep their own copy of what was bought, so history is unaffected.
 */
export async function deleteCategory(ref: string, actor: AuditActor, reassignTo?: string) {
  const removed = await withTransaction(async (session) => {
    const doc = await Category.findOne(categoryRefFilter(ref)).session(session);
    if (!doc) throw notFound("Category not found.");
    if (doc.isMain) throw conflict("Main categories can't be deleted. Deactivate it instead to hide it from the store.");
    const tree = buildCategoryTree(await loadCategoryNodes(session));
    const children = tree.children(tree.byId(doc._id)!);
    if (children.length) {
      throw conflict(`${doc.name} has ${children.length} sub-categor${children.length === 1 ? "y" : "ies"}. Move or delete ${children.length === 1 ? "it" : "them"} first.`);
    }
    const inUse = await Product.countDocuments({ category: doc._id }).session(session);
    let reassigned = 0;
    if (inUse) {
      if (!reassignTo) throw conflict(`${inUse} product${inUse === 1 ? " uses" : "s use"} this category. Move them to another category first, or hide it.`);
      const target = tree.bySlug(reassignTo);
      if (!target || target.isMain || target._id.equals(doc._id)) throw badRequest("Choose another sub-category to move the products to.");
      if (target.audience !== doc.audience) throw badRequest("Products can only be moved to a sub-category of the same main category.");
      if (!tree.isLive(target)) throw badRequest(`${target.name} is inactive. Choose an active category to move the products to.`);
      const res = await Product.updateMany({ category: doc._id }, { $set: { category: target._id }, $pull: { tags: target._id } }, { session });
      reassigned = res.modifiedCount;
    }
    await Product.updateMany({ tags: doc._id }, { $pull: { tags: doc._id } }, { session });
    await Coupon.updateMany({ categories: doc._id }, { $pull: { categories: doc._id } }, { session });
    await doc.deleteOne({ session });
    return { slug: doc.slug, name: doc.name, image: doc.image?.publicId ?? null, reassigned, reassignedTo: reassigned ? reassignTo : undefined };
  });
  await audit(actor, "category.delete", { type: "category", id: removed.slug, label: removed.name }, removed.reassigned ? { reassigned: removed.reassigned, to: removed.reassignedTo } : undefined);
  refreshStorefront();
  return removed;
}

/** Swaps a category with its neighbour among its siblings (same parent). */
export async function moveCategory(ref: string, direction: -1 | 1, actor: AuditActor) {
  const moved = await withTransaction(async (session) => {
    const doc = await Category.findOne(categoryRefFilter(ref)).session(session);
    if (!doc) throw notFound("Category not found.");
    const tree = buildCategoryTree(await loadCategoryNodes(session));
    const node = tree.byId(doc._id)!;
    const key = siblingKey(tree, node);
    const siblings = tree.nodes
      .filter((n) => siblingKey(tree, n) === key)
      .sort((a, b) => (a.sortOrder ?? 0) - (b.sortOrder ?? 0) || a._id.toString().localeCompare(b._id.toString()));
    const i = siblings.findIndex((c) => c._id.equals(doc._id));
    const j = i + direction;
    if (j < 0 || j >= siblings.length) return null;
    [siblings[i], siblings[j]] = [siblings[j], siblings[i]];
    // Rewrite a clean 0..n order, which also repairs any duplicate sort values.
    await Category.bulkWrite(
      siblings.map((c, index) => ({ updateOne: { filter: { _id: c._id }, update: { $set: { sortOrder: index } } } })),
      { session },
    );
    return doc.slug;
  });
  if (moved) {
    await audit(actor, "category.reorder", { type: "category", id: moved }, { direction });
    refreshStorefront();
  }
  return listAdminCategories();
}

/* ---------- Attribute configuration ---------- */

export interface CategoryAttributesView {
  category: string;
  /** The category's own definitions. */
  attributes: AttributeDefinition[];
  /** From its ancestors, main category first. */
  inherited: AttributeDefinition[];
  /** What its products are asked for: inherited + own, in display order. */
  effective: AttributeDefinition[];
  variantConfig: { sizeLabel: string | null; sizeOptions: string[] };
}

function attributesView(tree: CategoryTree, n: CategoryNodeLean): CategoryAttributesView {
  const own = cleanAttributes(n.attributes);
  const inherited = cleanAttributes(tree.inheritedAttributesOf(n));
  return { category: n.slug, attributes: own, inherited, effective: mergeAttributes([inherited, own]), variantConfig: tree.variantConfigOf(n) };
}

export async function getCategoryAttributes(ref: string): Promise<CategoryAttributesView> {
  await connectToDatabase();
  const tree = buildCategoryTree(await loadCategoryNodes());
  const doc = await Category.findOne(categoryRefFilter(ref), { _id: 1 }).lean();
  const n = doc && tree.byId(doc._id);
  if (!n) throw notFound("Category not found.");
  return attributesView(tree, n);
}

export async function setCategoryAttributes(ref: string, body: z.output<typeof categoryAttributesBody>, actor: AuditActor) {
  await connectToDatabase();
  const doc = await Category.findOne(categoryRefFilter(ref));
  if (!doc) throw notFound("Category not found.");
  doc.set("attributes", body.attributes);
  if (body.variantConfig) doc.set("variantConfig", body.variantConfig);
  await doc.save();
  await audit(actor, "category.attributes", { type: "category", id: doc.slug, label: doc.name }, { attributes: body.attributes.map((a) => a.key) });
  refreshStorefront();
  return getCategoryAttributes(doc.slug);
}
