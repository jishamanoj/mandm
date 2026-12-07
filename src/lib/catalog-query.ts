import type { Audience, Category, Product, ProductColor, Size } from "@/types";

/**
 * Catalogue lookups over a snapshot loaded from MongoDB. Same helpers the storefront used
 * against the static data files, so components keep their logic — only the source changed.
 * Client-safe: no server imports.
 */

export interface CatalogSnapshot {
  products: Product[];
  /** Sub-categories shoppers can see, in menu order (each followed by its own sub-categories). */
  categories: Category[];
  /** Main categories switched off in the admin (hidden from menus and the storefront). */
  inactiveAudiences?: Audience[];
  /**
   * Every main category shoppers can't see right now: switched off, or Others while it has no
   * published products. Snapshots cached before this field existed fall back to inactiveAudiences.
   */
  hiddenAudiences?: Audience[];
}

/**
 * Name that stays unambiguous outside its audience — "Men's Shirts", "Kids' T-Shirts", "Dresses", "Bedsheets".
 * Shared with the admin, whose categories use the same audience + name shape.
 */
export function categoryFullName(c: Pick<Category, "audience" | "name">) {
  // Only Men and Kids get a prefix; Women, Home & Living and Others (Shoes, Electronics…) keep their name.
  if ((c.audience !== "men" && c.audience !== "kids") || /^(men|kids)/i.test(c.name)) return c.name;
  return `${c.audience === "men" ? "Men's" : "Kids'"} ${c.name}`;
}

export function productInCategory(product: Product, categoryId: string) {
  return product.categoryId === categoryId || product.tags.includes(categoryId as never);
}

export const ALL_SIZES: Size[] = [
  "XS", "S", "M", "L", "XL", "XXL", "Free Size",
  "28", "30", "32", "34", "36",
  "0-6M", "6-12M", "1-2Y", "3-4Y", "5-6Y", "7-8Y", "9-10Y",
  "Single", "Double", "Queen", "King", "Standard", "16 × 16 in", "18 × 18 in", "24 × 24 in",
];

export function createCatalog({ products, categories, inactiveAudiences = [], hiddenAudiences = inactiveAudiences }: CatalogSnapshot) {
  const byId = new Map(products.map((p) => [p.id, p]));
  const bySlug = new Map(products.map((p) => [p.slug, p]));
  const categoryById = new Map(categories.map((c) => [c.id, c]));
  const childrenOf = (id: string) => categories.filter((c) => c.parent === id);
  /** The category and every sub-category beneath it. */
  const branch = (id: string): string[] => [id, ...childrenOf(id).flatMap((c) => branch(c.id))];

  return {
    products,
    categories,
    inactiveAudiences,
    hiddenAudiences,

    getProductById: (id: string) => byId.get(id),
    getProductBySlug: (slug: string) => bySlug.get(slug),
    getCategory: (id: string) => categoryById.get(id as Category["id"]),
    /** Every visible sub-category of a main category, nested ones included. */
    getCategoriesByAudience: (audience: Audience) => categories.filter((c) => c.audience === audience),
    /** The first level under a main category — what menus list. */
    getTopCategories: (audience: Audience) => categories.filter((c) => c.audience === audience && !c.parent),
    /** Sub-categories directly beneath a category. */
    getChildCategories: childrenOf,
    /** Ancestors of a category, top level first (not the category itself). */
    getCategoryPath(id: string): Category[] {
      const path: Category[] = [];
      for (let c = categoryById.get(id as Category["id"]); c?.parent; ) {
        const parent = categoryById.get(c.parent as Category["id"]);
        if (!parent || path.includes(parent)) break;
        path.unshift(parent);
        c = parent;
      }
      return path;
    },
    /** Shown on the storefront: active and — for Others — holding at least one published product. */
    isAudienceActive: (audience: Audience) => !hiddenAudiences.includes(audience) && !inactiveAudiences.includes(audience),

    /** Products in a category or any category beneath it. */
    getProductsByCategory(categoryId: string) {
      const ids = branch(categoryId);
      return products.filter((p) => ids.some((id) => productInCategory(p, id)));
    },
    getProductsByAudience: (audience: Audience) => products.filter((p) => p.audienceCategory === audience),

    /** Optionally limited to one audience — the homepage passes "women". */
    getNewArrivals(limit?: number, audience?: Audience) {
      const list = products
        .filter((p) => p.newArrival && (!audience || p.audienceCategory === audience))
        .sort((a, b) => b.addedAt - a.addedAt);
      return limit ? list.slice(0, limit) : list;
    },

    getBestSellers(limit?: number, audience?: Audience) {
      const list = products
        .filter((p) => p.bestSeller && (!audience || p.audienceCategory === audience))
        .sort((a, b) => b.sold - a.sold);
      return limit ? list.slice(0, limit) : list;
    },

    /** Never mixes audiences: a men's shirt only suggests other men's products. */
    getRelatedProducts(product: Product, limit = 4) {
      return products
        .filter((p) => p.id !== product.id && p.audienceCategory === product.audienceCategory)
        .map((p) => {
          let score = 0;
          if (p.categoryId === product.categoryId) score += 3;
          score += p.tags.filter((t) => t === product.categoryId || product.tags.includes(t)).length;
          return { p, score };
        })
        .filter((x) => x.score > 0)
        .sort((a, b) => b.score - a.score || b.p.rating - a.p.rating)
        .slice(0, limit)
        .map((x) => x.p);
    },

    allColors(): ProductColor[] {
      return Array.from(new Map(products.flatMap((p) => p.colors).map((c) => [c.name, c])).values());
    },
  };
}

export type Catalog = ReturnType<typeof createCatalog>;
