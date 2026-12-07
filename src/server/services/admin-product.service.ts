import "server-only";
import type { ClientSession, Types } from "mongoose";
import type { AdminProduct, AdminVariant, ProductStatus } from "@/types/admin";
import { validateAttributeValues, type AttributeValues } from "@/lib/category-attributes";
import { buildCategoryTree, loadCategoryNodes, type CategoryTree } from "@/server/catalog/category-tree";
import { publicProductId, toStoreProduct, type ProductLean } from "@/server/catalog/mapper";
import { skuCode } from "@/server/catalog/legacy-import";
import { connectToDatabase } from "@/server/db/connect";
import { withTransaction } from "@/server/db/transaction";
import { badRequest, conflict, notFound, validationError } from "@/server/http/errors";
import { paginationMeta } from "@/server/http/response";
import { Coupon } from "@/server/models/coupon.model";
import { InventoryMovement } from "@/server/models/inventory-movement.model";
import { Product } from "@/server/models/product.model";
import { StoreSettings } from "@/server/models/store-settings.model";
import type { ProductBody } from "@/server/validation/admin-catalog";
import { skipFor } from "@/server/validation/common";
import type { z } from "zod";
import type { productListQuery } from "@/server/validation/admin-catalog";
import { audit, type AuditActor } from "./audit.service";
import { duplicateKeyMessage, productRefFilter, refreshStorefront } from "./admin-catalog.shared";
import { categoryDetails } from "./catalog.service";

/* ---------- Mapping ---------- */

interface AdminProductLean extends ProductLean {
  status: ProductStatus;
  updatedAt: Date;
  images?: { url: string; publicId?: string | null; width?: number | null; height?: number | null; alt?: string | null }[];
  colorImages?: { color: string; images?: NonNullable<AdminProductLean["images"]> }[] | null;
  variants: (ProductLean["variants"][number] & { lowStockThreshold?: number | null })[];
}

type SlugOf = (id: Types.ObjectId) => string | undefined;

export async function categorySlugIndex(session?: ClientSession) {
  return buildCategoryTree(await loadCategoryNodes(session));
}

export function toAdminProduct(doc: AdminProductLean, slugOf: SlugOf, tree?: CategoryTree): AdminProduct {
  const base = toStoreProduct(doc, slugOf, tree && categoryDetails(tree));
  const variants: AdminVariant[] = doc.variants.map((v) => ({
    sku: v.sku,
    size: v.size ?? null,
    color: v.color ? { name: v.color.name, hex: v.color.hex ?? "#CCCCCC" } : null,
    stock: v.stock,
    reserved: v.reserved,
    available: Math.max(0, v.stock - v.reserved),
    lowStockThreshold: v.lowStockThreshold ?? 0,
    isActive: v.isActive !== false,
    pricePaise: v.pricePaise,
    mrpPaise: v.mrpPaise,
  }));
  const active = variants.filter((v) => v.isActive);
  return {
    ...base,
    // Admins manage units on hand; the storefront shows what is available to buy.
    stock: active.reduce((n, v) => n + v.stock, 0),
    reserved: active.reduce((n, v) => n + v.reserved, 0),
    lowStockThreshold: active.reduce((n, v) => n + v.lowStockThreshold, 0),
    status: doc.status,
    updatedAt: doc.updatedAt.toISOString(),
    variants,
    // Every saved colour gallery, including hidden colours': re-adding one shows its photos again,
    // instead of saving over them with nothing.
    colorImages: (doc.colorImages ?? []).flatMap((g) => (g.images?.length ? [{ color: g.color, images: g.images.map((i) => i.url) }] : [])),
    // General photos first, then colour photos, so the form can send each one's Cloudinary ID back.
    imageMeta: [...(doc.images ?? []), ...(doc.colorImages ?? []).flatMap((g) => g.images ?? [])].map((i) => ({ url: i.url, publicId: i.publicId ?? null, width: i.width ?? null, height: i.height ?? null, alt: i.alt ?? "" })),
    attributes: { ...((doc.attributes ?? {}) as AttributeValues) },
  };
}

/* ---------- Reads ---------- */

export async function listAdminProducts(q: z.output<typeof productListQuery>) {
  await connectToDatabase();
  const cats = await categorySlugIndex();
  const filter: Record<string, unknown> = {};
  if (q.status) filter.status = q.status;
  if (q.audience) filter.audience = q.audience;
  if (q.category) {
    // A category also lists the products of the categories beneath it.
    const node = cats.bySlug(q.category);
    const ids = node ? [node, ...cats.descendants(node)].map((n) => n._id) : [];
    filter.$or = ids.length ? [{ category: { $in: ids } }, { tags: { $in: ids } }] : [{ _id: null }];
  }
  if (q.q) {
    const term = q.q.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    filter.$and = [{ $or: [{ name: { $regex: term, $options: "i" } }, { sku: { $regex: term, $options: "i" } }, { "variants.sku": { $regex: term, $options: "i" } }] }];
  }
  const [docs, total] = await Promise.all([
    Product.find(filter).sort({ updatedAt: -1, _id: 1 }).skip(skipFor(q)).limit(q.limit).lean<AdminProductLean[]>(),
    Product.countDocuments(filter),
  ]);
  return { items: docs.map((d) => toAdminProduct(d, cats.slugOf, cats)), meta: paginationMeta(q.page, q.limit, total) };
}

export async function getAdminProduct(ref: string) {
  await connectToDatabase();
  const [doc, cats] = await Promise.all([Product.findOne(productRefFilter(ref)).lean<AdminProductLean>(), categorySlugIndex()]);
  if (!doc) throw notFound("Product not found.");
  return toAdminProduct(doc, cats.slugOf, cats);
}

/* ---------- Writes ---------- */

const variantKey = (size: string | null | undefined, color: { name: string } | null | undefined) =>
  `${size ?? ""}|${color?.name.trim().toLowerCase() ?? ""}`;

/**
 * The product's category and extra categories (tags): sub-categories of its own main category.
 * A product can't be newly placed in an inactive category (or under an inactive one); a product
 * already there keeps its place, so editing it doesn't force a move.
 */
function resolveCategories(body: ProductBody, tree: CategoryTree, current?: { category: Types.ObjectId; tags: Types.ObjectId[] }) {
  const node = tree.bySlug(body.category);
  if (!node || node.isMain) throw badRequest("That sub-category doesn't exist.");
  if (node.audience !== body.audience) throw badRequest("The sub-category belongs to a different main category.");
  const isNew = (id: Types.ObjectId, existing: Types.ObjectId[]) => !existing.some((x) => x.equals(id));
  if (!tree.isLive(node) && isNew(node._id, current ? [current.category] : [])) {
    throw badRequest(`${node.name} is inactive. Activate it, or choose another sub-category.`);
  }
  const tags = body.tags.filter((t) => t !== body.category).map((t) => {
    const tag = tree.bySlug(t);
    if (!tag || tag.isMain || tag.audience !== body.audience) throw badRequest(`"${t}" isn't a ${body.audience} sub-category.`);
    if (!tree.isLive(tag) && isNew(tag._id, current?.tags ?? [])) throw badRequest(`${tag.name} is inactive and can't be added.`);
    return tag._id;
  });
  return { category: node._id, tags, node };
}

/**
 * Check the submitted attribute values against the category's definitions (its own and
 * inherited). Unknown keys are dropped; required attributes are enforced when the product is
 * published, like images. Returns undefined when nothing was sent (keep the saved values).
 */
function checkedAttributes(body: ProductBody, tree: CategoryTree, node: NonNullable<ReturnType<CategoryTree["bySlug"]>>, enforce: boolean) {
  if (body.attributes === undefined && !enforce) return undefined;
  const defs = tree.attributesOf(node);
  const { values, errors } = validateAttributeValues(defs, body.attributes ?? {}, { requireAll: body.status === "active" });
  const issues = Object.entries(errors).map(([key, message]) => ({ path: `attributes.${key}`, message }));
  if (issues.length) throw validationError(issues, issues.length === 1 ? issues[0].message : "Please check the product details for this category.");
  return values;
}

function generatedSku(productSku: string, size: string | null, color: { name: string } | null) {
  return [productSku, size && skuCode(size), color && skuCode(color.name)].filter(Boolean).join("-");
}

const storedImages = (images: ProductBody["images"], alt: string) =>
  images.map((i) => ({ url: i.url, publicId: i.publicId ?? undefined, width: i.width ?? undefined, height: i.height ?? undefined, alt: i.alt ?? alt }));

const colorKey = (name: string) => name.trim().toLowerCase();

/**
 * The colour galleries to store. Offered colours take exactly what was sent (an omitted or empty
 * list means "no photos"). A colour no longer offered keeps its saved photos, like its variants,
 * so nothing is deleted just because a colour was hidden.
 */
function colorGalleries(body: ProductBody, saved: { color: string; images: ProductBody["images"] }[]) {
  const offered = new Map(body.variants.flatMap((v) => (v.color ? [[colorKey(v.color.name), v.color.name] as const] : [])));
  const sent = [...offered].flatMap(([key, name]) => {
    const gallery = body.colorImages?.find((g) => colorKey(g.color) === key);
    return gallery?.images.length ? [{ color: name, images: storedImages(gallery.images, `${body.name}, ${name}`) }] : [];
  });
  return [...saved.filter((g) => !offered.has(colorKey(g.color))), ...sent];
}

/** Cloudinary IDs of every photo a product refers to. */
const productImageIds = (doc: { images: { publicId?: string | null }[]; colorImages?: { images: { publicId?: string | null }[] }[] | null }) =>
  [...doc.images, ...(doc.colorImages ?? []).flatMap((g) => [...g.images])].map((i) => i.publicId).filter(Boolean) as string[];

function scalarFields(body: ProductBody) {
  return {
    name: body.name,
    slug: body.slug,
    sku: body.sku,
    audience: body.audience,
    shortDescription: body.shortDescription,
    description: body.description,
    images: storedImages(body.images, body.name),
    fabric: body.fabric,
    care: body.care,
    status: body.status,
    featured: body.featured,
    newArrival: body.newArrival,
    bestSeller: body.bestSeller,
  };
}

function openingMovements(productId: Types.ObjectId, variants: { sku: string; stock: number }[], actor: AuditActor, note: string) {
  return variants
    .filter((v) => v.stock > 0)
    .map((v) => ({
      product: productId,
      variantSku: v.sku,
      type: "restock" as const,
      stockChange: v.stock,
      reservedChange: 0,
      stockAfter: v.stock,
      reservedAfter: 0,
      actor: { type: "admin" as const, id: actor.adminId ?? undefined, name: actor.name },
      note,
    }));
}

export async function createProduct(body: ProductBody, actor: AuditActor): Promise<AdminProduct> {
  try {
    const created = await withTransaction(async (session) => {
      const tree = await categorySlugIndex(session);
      const { category, tags, node } = resolveCategories(body, tree);
      const attributes = checkedAttributes(body, tree, node, true) ?? {};
      const variants = body.variants.map((v) => ({
        sku: v.sku ?? generatedSku(body.sku, v.size, v.color),
        size: v.size,
        color: v.color,
        pricePaise: body.pricePaise,
        mrpPaise: body.mrpPaise,
        stock: v.initialStock ?? 0,
        reserved: 0,
        lowStockThreshold: v.lowStockThreshold,
        isActive: true,
      }));
      const [doc] = await Product.create(
        [
          {
            ...scalarFields(body),
            colorImages: colorGalleries(body, []),
            category,
            tags,
            attributes,
            variants,
            pricePaise: body.pricePaise,
            mrpPaise: body.mrpPaise,
            shipping: body.weightGrams ? { weightGrams: body.weightGrams } : undefined,
            publishedAt: body.status === "active" ? new Date() : null,
          },
        ],
        { session },
      );
      const ledger = openingMovements(doc._id, doc.variants, actor, "Opening stock (new product)");
      if (ledger.length) await InventoryMovement.insertMany(ledger, { session });
      return doc._id;
    });
    const product = await getAdminProduct(created.toString());
    await audit(actor, "product.create", { type: "product", id: product.id, label: product.name }, { status: product.status, variants: product.variants?.length });
    refreshStorefront();
    return product;
  } catch (err) {
    duplicateKeyMessage(err);
    throw err;
  }
}

/**
 * Updates product details and its variant list. Existing variants keep their stock and
 * reservations untouched (stock changes only through inventory adjustments); new combinations
 * get their opening stock; removed combinations are deactivated, never deleted, so their stock
 * history and any pending reservations stay intact.
 */
export async function updateProduct(ref: string, body: ProductBody, actor: AuditActor) {
  try {
    const result = await withTransaction(async (session) => {
      const doc = await Product.findOne(productRefFilter(ref)).session(session);
      if (!doc) throw notFound("Product not found.");
      const tree = await categorySlugIndex(session);
      const { category, tags, node } = resolveCategories(body, tree, { category: doc.category, tags: doc.tags });
      // Values are checked against the (possibly new) category; an older client that sends none keeps them.
      const attributes = checkedAttributes(body, tree, node, false);
      const before = { status: doc.status, pricePaise: doc.pricePaise, mrpPaise: doc.mrpPaise, name: doc.name };
      const oldImages = productImageIds(doc);

      const existing = new Map(doc.variants.map((v) => [variantKey(v.size, v.color), v]));
      const seen = new Set<string>();
      const added: { sku: string; stock: number }[] = [];
      for (const input of body.variants) {
        const key = variantKey(input.size, input.color);
        seen.add(key);
        const current = existing.get(key);
        if (current) {
          current.isActive = true;
          current.pricePaise = body.pricePaise;
          current.mrpPaise = body.mrpPaise;
          current.lowStockThreshold = input.lowStockThreshold;
          if (input.color && current.color) current.color.hex = input.color.hex;
        } else {
          const sku = input.sku ?? generatedSku(body.sku, input.size, input.color);
          doc.variants.push({
            sku,
            size: input.size,
            color: input.color,
            pricePaise: body.pricePaise,
            mrpPaise: body.mrpPaise,
            stock: input.initialStock ?? 0,
            reserved: 0,
            lowStockThreshold: input.lowStockThreshold,
            isActive: true,
          });
          added.push({ sku, stock: input.initialStock ?? 0 });
        }
      }
      for (const [key, v] of existing) if (!seen.has(key)) v.isActive = false;

      doc.set({
        ...scalarFields(body),
        // Absent (an older admin tab, or another caller) leaves the colour photos untouched.
        ...(body.colorImages && { colorImages: colorGalleries(body, doc.toObject().colorImages as never) }),
        category,
        tags,
        ...(body.weightGrams && { "shipping.weightGrams": body.weightGrams }),
      });
      if (attributes) doc.set("attributes", attributes);
      if (body.status === "active" && !doc.publishedAt) doc.publishedAt = new Date();
      await doc.save({ session });

      const ledger = openingMovements(doc._id, added, actor, "Opening stock (new variant)");
      if (ledger.length) await InventoryMovement.insertMany(ledger, { session });

      const keptImages = new Set(productImageIds(doc));
      return { id: doc._id.toString(), before, removedImages: oldImages.filter((p) => !keptImages.has(p)) };
    });
    const product = await getAdminProduct(result.id);
    await audit(actor, "product.update", { type: "product", id: product.id, label: product.name }, {
      before: result.before,
      after: { status: product.status, price: product.price, originalPrice: product.originalPrice, name: product.name },
    });
    refreshStorefront();
    return { product, removedImages: result.removedImages };
  } catch (err) {
    duplicateKeyMessage(err);
    throw err;
  }
}

/** Deletes products. Refuses any with units reserved by an unpaid checkout. Returns their Cloudinary images for cleanup. */
export async function deleteProducts(refs: string[], actor: AuditActor) {
  const result = await withTransaction(async (session) => {
    const docs = await Product.find({ $or: refs.map(productRefFilter) }).session(session);
    if (!docs.length) throw notFound("Product not found.");
    const busy = docs.find((d) => d.variants.some((v) => v.reserved > 0));
    if (busy) throw conflict(`“${busy.name}” has units reserved by a pending checkout. Try again once it completes, or archive it instead.`);
    const ids = docs.map((d) => d._id);
    await Product.deleteMany({ _id: { $in: ids } }, { session });
    await StoreSettings.updateMany({}, { $pull: { "homepage.featuredProducts": { $in: ids } } }, { session });
    await Coupon.updateMany({}, { $pull: { products: { $in: ids } } }, { session });
    return docs.map((d) => ({
      id: publicProductId(d),
      name: d.name,
      images: productImageIds(d),
    }));
  });
  for (const d of result) await audit(actor, "product.delete", { type: "product", id: d.id, label: d.name });
  refreshStorefront();
  return { deleted: result.map((d) => d.id), images: result.flatMap((d) => d.images) };
}

export async function setProductsStatus(refs: string[], status: ProductStatus, actor: AuditActor) {
  await connectToDatabase();
  const docs = await Product.find({ $or: refs.map(productRefFilter) }, { name: 1, images: 1, legacyId: 1, publishedAt: 1 }).lean();
  if (!docs.length) throw notFound("Product not found.");
  // Publishing needs at least one image — skip (and report) any without.
  const eligible = status === "active" ? docs.filter((d) => d.images.length > 0) : docs;
  const skipped = docs.filter((d) => !eligible.includes(d)).map((d) => d.name);
  if (eligible.length) {
    const ids = eligible.map((d) => d._id);
    await Product.updateMany({ _id: { $in: ids } }, { $set: { status } });
    if (status === "active") await Product.updateMany({ _id: { $in: ids }, publishedAt: null }, { $set: { publishedAt: new Date() } });
  }
  await audit(actor, "product.status", { type: "product", label: `${eligible.length} product(s)` }, { status, ids: eligible.map((d) => publicProductId(d)), skipped });
  refreshStorefront();
  return { updated: eligible.map((d) => publicProductId(d)), skipped };
}
