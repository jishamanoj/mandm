import "server-only";
import type { ClientSession, Types } from "mongoose";
import { AUDIENCES, getAudience, isAudience } from "@/data/audiences";
import type { Audience } from "@/types";
import { Product } from "@/server/models/product.model";
import { publicProductFilter, type CategoryNodeLean, type CategoryTree } from "./category-tree";

/*
 * The one place that decides which categories shoppers can see.
 *
 * - A category is shown only when it and every ancestor are active (unchanged rule).
 * - Main categories marked `showWhen: "always"` (Women, Men, Kids, Home & Living) and their
 *   sub-categories are shown even while empty, as before.
 * - Main categories marked `showWhen: "has-products"` (Others) are shown only while at least one
 *   eligible product sits somewhere in them, and so is each of their sub-categories: only when
 *   its own branch has one.
 *
 * An eligible product is one the storefront would show: it passes publicProductFilter (published,
 * visible, not in an inactive category or main category). Stock doesn't matter — a sold-out
 * product still keeps its category on the storefront.
 *
 * Counts come from the products the storefront snapshot already loads (no extra query), or from
 * one aggregation for the admin. The snapshot is cached under the catalogue tag, which every
 * product and category change already refreshes, so visibility never goes stale.
 */

/** Eligible products per category ID — a product counts towards its category and each tag. */
export type EligibleCounts = ReadonlyMap<string, number>;

/** Counts from products already filtered with publicProductFilter. */
export function eligibleCountsFrom(products: readonly { category?: Types.ObjectId | null; tags?: readonly Types.ObjectId[] | null }[]): EligibleCounts {
  const counts = new Map<string, number>();
  for (const p of products) {
    const ids = new Set([p.category, ...(p.tags ?? [])].filter((id): id is Types.ObjectId => !!id).map(String));
    for (const id of ids) counts.set(id, (counts.get(id) ?? 0) + 1);
  }
  return counts;
}

/** Same counts straight from MongoDB (admin screens; one indexed aggregation). */
export async function loadEligibleCounts(tree: CategoryTree, session?: ClientSession | null): Promise<EligibleCounts> {
  const rows = await Product.aggregate<{ _id: unknown; n: number }>([
    { $match: publicProductFilter(tree) },
    { $project: { ids: { $setUnion: [["$category"], { $ifNull: ["$tags", []] }] } } },
    { $unwind: "$ids" },
    { $match: { ids: { $ne: null } } },
    { $group: { _id: "$ids", n: { $sum: 1 } } },
  ]).session(session ?? null);
  return new Map(rows.map((r) => [String(r._id), r.n]));
}

/** Main categories shown only while they hold products (from the audience config). */
export const showsOnlyWithProducts = (audience: string) => isAudience(audience) && getAudience(audience).showWhen === "has-products";

export type HiddenReason = "inactive" | "parent-inactive" | "no-products" | "not-in-navigation";

export function storefrontVisibility(tree: CategoryTree, counts: EligibleCounts) {
  const memo = new Map<string, number>();
  /** Eligible products in a category's live branch (the category itself included). */
  function branchCount(n: CategoryNodeLean): number {
    const key = n._id.toString();
    const cached = memo.get(key);
    if (cached !== undefined) return cached;
    memo.set(key, 0); // guards against loops in bad data
    let total = tree.isLive(n) ? (counts.get(key) ?? 0) : 0;
    for (const c of tree.children(n)) if (tree.isLive(c)) total += branchCount(c);
    memo.set(key, total);
    return total;
  }

  /** Eligible products anywhere in a main category (sub-categories without a main document included). */
  function audienceCount(audience: string): number {
    const main = tree.main(audience);
    if (main) return branchCount(main);
    return tree.nodes.filter((n) => n.audience === audience && !n.isMain && !tree.parentOf(n)).reduce((sum, n) => sum + branchCount(n), 0);
  }

  /** Why a category isn't on the storefront, or null when it is. Navigation flags (`visible`) are reported but checked separately. */
  function hiddenReason(n: CategoryNodeLean): HiddenReason | null {
    if (n.isActive === false) return "inactive";
    if (!tree.isLive(n)) return "parent-inactive";
    if (showsOnlyWithProducts(n.audience) && (n.isMain ? audienceCount(n.audience) : branchCount(n)) === 0) return "no-products";
    return null;
  }

  /** Shown to shoppers: active along its branch and, in a has-products main category, populated. */
  const isCategoryShown = (n: CategoryNodeLean) => hiddenReason(n) === null;

  /** Main categories hidden from the storefront: switched off, or a has-products one that is empty. */
  const hiddenAudiences = (): Audience[] =>
    AUDIENCES.map((a) => a.id).filter((a) => tree.main(a)?.isActive === false || (showsOnlyWithProducts(a) && audienceCount(a) === 0));

  return { branchCount, audienceCount, hiddenReason, isCategoryShown, hiddenAudiences };
}

export type StorefrontVisibility = ReturnType<typeof storefrontVisibility>;
