import "server-only";
import { isValidObjectId, type Model, type QueryFilter, type SortOrder, type Types } from "mongoose";
import { unstable_cache } from "next/cache";
import { cache } from "react";
import { createCatalog, type CatalogSnapshot } from "@/lib/catalog-query";
import type { ListingFacets } from "@/lib/listing";
import { availableVariant, listingFacets, searchConditions } from "@/server/catalog/listing-filter";
import type { AttributeDefinition } from "@/lib/category-attributes";
import type { Category, Product } from "@/types";
import type { PaginationMeta } from "@/types/api";
import {
  PRODUCT_PUBLIC_PROJECTION,
  toStoreCategory,
  toStoreProduct,
  type CategoryDetails,
  type ProductLean,
} from "@/server/catalog/mapper";
import { loadCategoryTree, publicProductFilter, type CategoryNodeLean, type CategoryTree } from "@/server/catalog/category-tree";
import { eligibleCountsFrom, storefrontVisibility, type StorefrontVisibility } from "@/server/catalog/category-visibility";
import { filterMatchValues } from "@/lib/category-attributes";
import { connectToDatabase } from "@/server/db/connect";
import { notFound } from "@/server/http/errors";
import { paginationMeta } from "@/server/http/response";
import { Product as ProductModel } from "@/server/models/product.model";
import type { ProductListQuery } from "@/server/validation/catalog";
import { skipFor } from "@/server/validation/common";

/** Cache tag for all public catalogue data — call revalidateTag(CATALOG_TAG) after admin edits. */
export const CATALOG_TAG = "catalog";

type RawDoc<M> = M extends Model<infer T> ? T : never;
type ProductFilter = QueryFilter<RawDoc<typeof ProductModel>>;

/** Each product's category attributes and variant label, for its spec list. */
export function categoryDetails(tree: CategoryTree): CategoryDetails {
  const cache = new Map<string, ReturnType<CategoryDetails>>();
  return (id: Types.ObjectId) => {
    const key = id.toString();
    if (!cache.has(key)) {
      const node = tree.byId(id);
      cache.set(key, node ? { attributes: tree.attributesOf(node), sizeLabel: tree.variantConfigOf(node).sizeLabel } : undefined);
    }
    return cache.get(key);
  };
}

/**
 * Sub-categories shoppers can see, in menu order (each followed by its own sub-categories):
 * shown by storefrontVisibility (active along the branch; populated, in Others) and shown in
 * navigation along the whole branch.
 */
function storefrontCategories(tree: CategoryTree, visibility: StorefrontVisibility): Category[] {
  const out: Category[] = [];
  const visit = (n: CategoryNodeLean, depth: number) => {
    if (n.visible === false || !visibility.isCategoryShown(n)) return;
    out.push(
      toStoreCategory(n, {
        parent: depth > 1 ? (tree.parentOf(n)?.slug ?? null) : null,
        depth,
        showInNavigation: true,
        showOnHomepage: n.showOnHomepage !== false,
        seo: n.seo,
      }),
    );
    for (const c of tree.children(n)) visit(c, depth + 1);
  };
  const mains = tree.nodes.filter((n) => n.isMain);
  for (const main of mains) if (visibility.isCategoryShown(main)) for (const c of tree.children(main)) visit(c, 1);
  // Sub-categories of an audience that has no main-category document yet (before the migration).
  const roots = tree.nodes.filter((n) => !n.isMain && !tree.parentOf(n) && !mains.some((m) => m.audience === n.audience));
  for (const n of roots) visit(n, 1);
  return out;
}

/** Every visible category and active product, mapped to storefront shapes. Uncached. */
export async function loadCatalogSnapshot(): Promise<CatalogSnapshot> {
  await connectToDatabase();
  const tree = await loadCategoryTree();
  const prods = await ProductModel.find(publicProductFilter(tree) as ProductFilter, PRODUCT_PUBLIC_PROJECTION)
    .sort({ publishedAt: 1, _id: 1 })
    .lean<ProductLean[]>();
  const details = categoryDetails(tree);
  // Visibility is worked out from the products just loaded — no extra query — and cached with them.
  const visibility = storefrontVisibility(tree, eligibleCountsFrom(prods));
  const inactiveAudiences = tree.inactiveAudiences();
  const hiddenAudiences = visibility.hiddenAudiences();
  return {
    categories: storefrontCategories(tree, visibility),
    products: prods.map((p) => toStoreProduct(p, tree.slugOf, details)),
    ...(inactiveAudiences.length && { inactiveAudiences }),
    ...(hiddenAudiences.length && { hiddenAudiences }),
  };
}

/**
 * Cached snapshot for storefront pages. Refreshed every 5 minutes, or immediately when an admin
 * change calls revalidateTag(CATALOG_TAG). Stock shown here may lag slightly; checkout always
 * re-reads live stock from the database.
 */
export const getCatalogSnapshot = unstable_cache(loadCatalogSnapshot, ["catalog-snapshot-v6"], {
  tags: [CATALOG_TAG],
  revalidate: 300,
});

/** Per-request memoised catalogue for server components. */
export const getCatalog = cache(async () => createCatalog(await getCatalogSnapshot()));

/* ---------- API queries (straight from MongoDB, indexed + paginated) ---------- */

const SORTS: Record<NonNullable<ProductListQuery["sort"]>, Record<string, SortOrder | { $meta: "textScore" }>> = {
  // Sold-out items always sink to the end, matching the storefront.
  featured: { inStock: -1, featured: -1, soldCount: -1, _id: 1 },
  newest: { inStock: -1, newArrival: -1, publishedAt: -1, _id: 1 },
  "price-asc": { inStock: -1, pricePaise: 1, _id: 1 },
  "price-desc": { inStock: -1, pricePaise: -1, _id: 1 },
  "best-selling": { inStock: -1, soldCount: -1, _id: 1 },
  rating: { inStock: -1, "reviewStats.average": -1, "reviewStats.count": -1, _id: 1 },
  relevance: { score: { $meta: "textScore" }, inStock: -1, soldCount: -1 },
};

/**
 * The storefront's one product listing: filtering, sorting and pagination all happen in MongoDB.
 * Choices within a filter are OR-ed; different filters are AND-ed. Size and colour must be met by
 * one variant that is on sale with units available (stock − reserved), so a sold-out size, or a
 * size and colour only found on different variants, never matches.
 */
export async function listProducts(q: ProductListQuery): Promise<{ items: Product[]; meta: PaginationMeta; facets?: ListingFacets }> {
  await connectToDatabase();
  const tree = await loadCategoryTree();
  const subCategories = tree.nodes.filter((n) => !n.isMain);

  // The listing itself, which the filter options are drawn from.
  const base: Record<string, unknown> = publicProductFilter(tree);
  if (q.featured !== undefined) base.featured = q.featured;
  if (q.newArrival !== undefined) base.newArrival = q.newArrival;
  if (q.bestSeller !== undefined) base.bestSeller = q.bestSeller;
  const byAudience: Record<string, unknown> = q.audience ? { audience: q.audience } : {};
  let byCategory: Record<string, unknown> = {};
  const chosen = (q.category ?? []).map(tree.bySlug).filter((n): n is CategoryNodeLean => !!n && !n.isMain && tree.isLive(n));
  if (q.category?.length) {
    // A category lists its sub-categories' products too. An unknown or hidden slug matches nothing.
    const ids = [...new Map(chosen.flatMap((n) => [n, ...tree.descendants(n)]).filter(tree.isLive).map((n) => [n._id.toString(), n._id])).values()];
    byCategory = { $or: [{ category: { $in: ids } }, { tags: { $in: ids } }] };
  }

  const filter: Record<string, unknown> = { ...base, ...byAudience, ...byCategory };
  if (q.search) {
    const conditions = searchConditions(q.search, subCategories, searchableAttributeKeys(tree));
    if (conditions.length) filter.$and = conditions;
  }
  for (const [key, values] of Object.entries(q.attrs ?? {})) {
    if (values.length) filter[`attributes.${key}`] = { $in: filterMatchValues(values) };
  }
  if (q.q) filter.$text = { $search: q.q };
  if (q.minPrice !== undefined || q.maxPrice !== undefined) {
    filter.pricePaise = {
      ...(q.minPrice !== undefined && { $gte: q.minPrice * 100 }),
      ...(q.maxPrice !== undefined && { $lte: q.maxPrice * 100 }),
    };
  }
  if (q.minDiscount !== undefined) filter.discountPercent = { $gte: q.minDiscount };
  if (q.inStock) filter.inStock = true;
  if (q.sizes?.length || q.colors?.length) filter.$expr = availableVariant({ sizes: q.sizes, colors: q.colors });

  const sortKey = q.sort ?? (q.q ? "relevance" : "featured");
  const sort = sortKey === "relevance" && !q.q ? SORTS.featured : SORTS[sortKey];
  // Listings skip the long description; text searches also return the relevance score.
  const { description: _omit, ...listFields } = PRODUCT_PUBLIC_PROJECTION;
  void _omit;
  const projection = sortKey === "relevance" && q.q ? { ...listFields, score: { $meta: "textScore" } } : listFields;

  const [docs, total, facets] = await Promise.all([
    ProductModel.find(filter as ProductFilter, projection)
      .sort(sort as Record<string, SortOrder>)
      .skip(skipFor(q))
      .limit(q.limit)
      .lean<ProductLean[]>(),
    ProductModel.countDocuments(filter as ProductFilter),
    q.facets ? listingFacets(base, byAudience, byCategory, tree.slugOf, facetAttributes(tree, q.audience, chosen)) : undefined,
  ]);

  const details = categoryDetails(tree);
  return {
    items: docs.map((p) => toStoreProduct(p, tree.slugOf, details)),
    meta: paginationMeta(q.page, q.limit, total),
    ...(facets && { facets }),
  };
}

/** Product by slug, original ID (p001) or database ID — read fresh from MongoDB. */
export async function getProductDetail(ref: string): Promise<{ product: Product; related: Product[] }> {
  await connectToDatabase();
  const or: Record<string, unknown>[] = [{ slug: ref.toLowerCase() }, { legacyId: ref }];
  if (isValidObjectId(ref)) or.push({ _id: ref });
  const tree = await loadCategoryTree();
  const doc = await ProductModel.findOne({ ...publicProductFilter(tree), $or: or } as ProductFilter, PRODUCT_PUBLIC_PROJECTION).lean<ProductLean>();
  if (!doc) throw notFound("Product not found.");
  const product = toStoreProduct(doc, tree.slugOf, categoryDetails(tree));
  const related = (await getCatalog()).getRelatedProducts(product, 4);
  return { product, related };
}

/** Visible sub-categories, optionally of one main category and/or directly under one category. */
export async function listCategories(audience?: Category["audience"], parent?: string) {
  const { categories } = await getCatalogSnapshot();
  return categories.filter((c) => (!audience || c.audience === audience) && (parent === undefined || c.parent === parent));
}

export async function getCategoryDetail(slug: string) {
  const catalog = await getCatalog();
  const category = catalog.getCategory(slug);
  if (!category) throw notFound("Category not found.");
  return {
    category,
    productCount: catalog.getProductsByCategory(category.id).length,
    path: catalog.getCategoryPath(category.id),
    children: catalog.getChildCategories(category.id),
  };
}

/**
 * Fresh (uncached) lookup for checkout pricing: only the products in the bag, straight from
 * MongoDB, so prices and stock are never stale. IDs may be original IDs (p001) or database IDs.
 */
export async function loadProductsForCheckout(ids: string[]): Promise<(id: string) => Product | undefined> {
  const unique = [...new Set(ids.filter((id) => typeof id === "string" && id.length <= 64))].slice(0, 50);
  if (!unique.length) return () => undefined;
  await connectToDatabase();
  const objectIds = unique.filter((id) => isValidObjectId(id));
  const tree = await loadCategoryTree();
  const docs = await ProductModel.find(
    { ...publicProductFilter(tree), $or: [{ legacyId: { $in: unique } }, { _id: { $in: objectIds } }] } as ProductFilter,
    PRODUCT_PUBLIC_PROJECTION,
  ).lean<ProductLean[]>();
  const details = categoryDetails(tree);
  const byId = new Map<string, Product>();
  for (const doc of docs) {
    const p = toStoreProduct(doc, tree.slugOf, details);
    byId.set(p.id, p);
    byId.set(doc._id.toString(), p);
  }
  return (id) => byId.get(id);
}

/** Attribute keys shoppers can search by (brand, model number…), from every live category. */
function searchableAttributeKeys(tree: CategoryTree): string[] {
  const keys = new Set<string>();
  for (const n of tree.nodes) if (tree.isLive(n)) for (const d of n.attributes ?? []) if (d.searchable) keys.add(d.key);
  return [...keys].slice(0, 12);
}

/**
 * Attributes to offer as filters: those of the chosen categories and their sub-categories, or —
 * on a main-category listing — of the main category and everything in it. Mixed listings (Shop
 * All, New Arrivals across audiences) offer none, so unrelated filters don't pile up.
 */
function facetAttributes(tree: CategoryTree, audience: string | undefined, chosen: CategoryNodeLean[]): AttributeDefinition[] {
  let scope: CategoryNodeLean[] = [];
  if (chosen.length) scope = chosen.flatMap((n) => [n, ...tree.descendants(n)]);
  else if (audience) scope = tree.nodes.filter((n) => n.audience === audience);
  const byKey = new Map<string, AttributeDefinition>();
  for (const n of scope) {
    if (!tree.isLive(n)) continue;
    for (const d of tree.attributesOf(n)) if (d.filterable && d.type !== "date" && !byKey.has(d.key)) byKey.set(d.key, d);
  }
  return [...byKey.values()].sort((a, b) => a.displayOrder - b.displayOrder).slice(0, 12);
}
