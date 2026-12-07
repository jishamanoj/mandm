import "server-only";
import type { ClientSession, Types } from "mongoose";
import {
  mergeAttributes,
  mergeVariantConfig,
  type AttributeDefinition,
  type VariantConfig,
} from "@/lib/category-attributes";
import type { Audience } from "@/types";
import { Category } from "@/server/models/category.model";

/** What the tree needs from each category document. */
export interface CategoryNodeLean {
  _id: Types.ObjectId;
  slug: string;
  audience: string;
  name: string;
  description?: string | null;
  image?: { url: string; publicId?: string | null } | null;
  isMain?: boolean | null;
  parent?: Types.ObjectId | null;
  isActive?: boolean | null;
  visible?: boolean | null;
  showOnHomepage?: boolean | null;
  sortOrder?: number | null;
  seo?: { title?: string | null; description?: string | null } | null;
  attributes?: AttributeDefinition[] | null;
  variantConfig?: Partial<VariantConfig> | null;
}

export const CATEGORY_TREE_PROJECTION = {
  slug: 1, audience: 1, name: 1, description: 1, image: 1, isMain: 1, parent: 1, isActive: 1, visible: 1,
  showOnHomepage: 1, sortOrder: 1, seo: 1, attributes: 1, variantConfig: 1,
} as const;

export async function loadCategoryNodes(session?: ClientSession | null) {
  return Category.find({}, CATEGORY_TREE_PROJECTION)
    .sort({ sortOrder: 1, _id: 1 })
    .session(session ?? null)
    .lean<CategoryNodeLean[]>();
}

const idKey = (id: Types.ObjectId | string) => id.toString();

/**
 * Category lookups over every category document: parents (older sub-categories without one hang
 * under their audience's main category), inherited attributes and whether a category is visible
 * to shoppers (it and every ancestor active). Built per request — the collection is small.
 */
export function buildCategoryTree(nodes: readonly CategoryNodeLean[]) {
  const byId = new Map(nodes.map((n) => [idKey(n._id), n]));
  const bySlug = new Map(nodes.map((n) => [n.slug, n]));
  const mainOf = new Map<string, CategoryNodeLean>();
  for (const n of nodes) if (n.isMain) mainOf.set(n.audience, n);

  /** The parent document; null for main categories (and for orphans with no main category yet). */
  function parentOf(n: CategoryNodeLean): CategoryNodeLean | null {
    if (n.isMain) return null;
    if (n.parent) {
      const p = byId.get(idKey(n.parent));
      if (p && p !== n) return p;
    }
    const main = mainOf.get(n.audience);
    return main && main !== n ? main : null;
  }

  /** Main category first, the category itself last. Guards against loops in bad data. */
  function chain(n: CategoryNodeLean): CategoryNodeLean[] {
    const out: CategoryNodeLean[] = [];
    const seen = new Set<string>();
    for (let cur: CategoryNodeLean | null = n; cur && !seen.has(idKey(cur._id)); cur = parentOf(cur)) {
      seen.add(idKey(cur._id));
      out.unshift(cur);
    }
    return out;
  }

  /** 0 = main category, 1 = directly under it, … */
  function depth(n: CategoryNodeLean): number {
    if (n.isMain) return 0;
    const c = chain(n);
    return c[0]?.isMain ? c.length - 1 : c.length;
  }

  const childrenOf = new Map<string, CategoryNodeLean[]>();
  for (const n of nodes) {
    const p = parentOf(n);
    if (!p) continue;
    const list = childrenOf.get(idKey(p._id)) ?? [];
    list.push(n);
    childrenOf.set(idKey(p._id), list);
  }
  const children = (n: CategoryNodeLean) =>
    [...(childrenOf.get(idKey(n._id)) ?? [])].sort((a, b) => (a.sortOrder ?? 0) - (b.sortOrder ?? 0) || idKey(a._id).localeCompare(idKey(b._id)));

  /** Every category beneath `n` (not `n` itself). */
  function descendants(n: CategoryNodeLean): CategoryNodeLean[] {
    const out: CategoryNodeLean[] = [];
    const stack = [...children(n)];
    const seen = new Set<string>([idKey(n._id)]);
    while (stack.length) {
      const c = stack.pop()!;
      if (seen.has(idKey(c._id))) continue;
      seen.add(idKey(c._id));
      out.push(c);
      stack.push(...children(c));
    }
    return out;
  }

  /** Levels below `n` (0 for a leaf) — limits how deep a moved branch may end up. */
  function height(n: CategoryNodeLean): number {
    const kids = children(n);
    return kids.length ? 1 + Math.max(...kids.map(height)) : 0;
  }

  /** It and all its ancestors are active. */
  const isLive = (n: CategoryNodeLean) => chain(n).every((c) => c.isActive !== false);

  const attributesOf = (n: CategoryNodeLean) => mergeAttributes(chain(n).map((c) => c.attributes));
  const inheritedAttributesOf = (n: CategoryNodeLean) => mergeAttributes(chain(n).slice(0, -1).map((c) => c.attributes));
  const variantConfigOf = (n: CategoryNodeLean) => mergeVariantConfig(chain(n).map((c) => c.variantConfig));

  /** Sub-categories hidden from shoppers (inactive, or under an inactive category). */
  const hiddenIds = () => nodes.filter((n) => !n.isMain && !isLive(n)).map((n) => n._id);
  /** Main categories switched off as a whole. */
  const inactiveAudiences = () => nodes.filter((n) => n.isMain && n.isActive === false).map((n) => n.audience as Audience);

  return {
    nodes,
    byId: (id: Types.ObjectId | string) => byId.get(idKey(id)),
    bySlug: (slug: string) => bySlug.get(slug),
    main: (audience: string) => mainOf.get(audience),
    slugOf: (id: Types.ObjectId) => byId.get(idKey(id))?.slug,
    idOf: (slug: string) => bySlug.get(slug)?._id,
    parentOf,
    chain,
    depth,
    children,
    descendants,
    height,
    isLive,
    attributesOf,
    inheritedAttributesOf,
    variantConfigOf,
    hiddenIds,
    inactiveAudiences,
  };
}

export type CategoryTree = ReturnType<typeof buildCategoryTree>;

export async function loadCategoryTree(session?: ClientSession | null) {
  return buildCategoryTree(await loadCategoryNodes(session));
}

/**
 * The condition every shopper-facing product query starts from: published, and not in an inactive
 * category or main category. Products themselves are untouched — reactivating brings them back.
 */
export function publicProductFilter(tree: CategoryTree): Record<string, unknown> {
  const hidden = tree.hiddenIds();
  const audiences = tree.inactiveAudiences();
  return {
    status: "active",
    visible: true,
    ...(hidden.length && { category: { $nin: hidden } }),
    ...(audiences.length && { audience: { $nin: audiences } }),
  };
}

/** Same filter, loading the categories first (cart, wishlist, reviews). */
export async function loadPublicProductFilter() {
  return publicProductFilter(await loadCategoryTree());
}

/**
 * Cart and checkout load products by ID and then check `isPublicProduct`. A product whose category
 * (or main category) is inactive is marked not visible here — in memory only, never saved — so
 * those existing checks treat it like any other product taken off sale.
 */
export async function markHiddenProducts<T extends { category?: Types.ObjectId | null; audience?: string | null; visible?: boolean | null }>(
  docs: T[],
  session?: ClientSession | null,
): Promise<T[]> {
  if (!docs.length) return docs;
  const tree = await loadCategoryTree(session);
  const hidden = new Set(tree.hiddenIds().map(idKey));
  const audiences = new Set<string>(tree.inactiveAudiences());
  for (const d of docs) {
    if ((d.category && hidden.has(idKey(d.category))) || (d.audience && audiences.has(d.audience))) d.visible = false;
  }
  return docs;
}
