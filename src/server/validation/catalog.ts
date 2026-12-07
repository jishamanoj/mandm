import "server-only";
import { z } from "zod";
import { ATTRIBUTE_KEY_RE } from "@/lib/category-attributes";
import { ATTRIBUTE_PARAM_PREFIX, MAX_ATTRIBUTE_FILTERS } from "@/lib/listing";
import { AUDIENCES } from "@/server/models/_shared";
import { pagination, queryBoolean, slug } from "./common";

const list = z
  .union([z.string(), z.array(z.string())])
  .transform((v) => (Array.isArray(v) ? v : v.split(",")).map((s) => s.trim()).filter(Boolean).slice(0, 30));

/** One or more category slugs: `a,b` or repeated keys. */
const slugList = list.pipe(z.array(slug).max(30));

const rupees = z.coerce.number().int().min(0).max(10_000_000);

export const PRODUCT_SORTS = ["featured", "newest", "price-asc", "price-desc", "best-selling", "rating", "relevance"] as const;

/** Choices for one category-attribute filter (attr_brand=Nike,Puma). */
const attributeChoices = list.pipe(z.array(z.string().max(60)).max(30));

/**
 * Category-attribute filters arrive as `attr_<key>` parameters; gather them into `attrs` before
 * validation. Keys are checked against ATTRIBUTE_KEY_RE, so they are safe as field paths.
 */
function gatherAttributeFilters(input: unknown) {
  if (!input || typeof input !== "object" || Array.isArray(input)) return input;
  const rest: Record<string, unknown> = {};
  const attrs: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(input)) {
    if (key.startsWith(ATTRIBUTE_PARAM_PREFIX)) attrs[key.slice(ATTRIBUTE_PARAM_PREFIX.length)] = value;
    else rest[key] = value;
  }
  return Object.keys(attrs).length ? { ...rest, attrs } : rest;
}

const productListFields = pagination.extend({
  q: z.string().trim().min(2).max(100).optional(),
  audience: z.enum(AUDIENCES).optional(),
  category: slugList.optional(),
  /** Search within a listing: every word must start a word of the product's name, category, colour, fabric… */
  search: z.string().trim().max(100).optional(),
  /** Also return the filter options for this listing. */
  facets: queryBoolean.optional(),
  minPrice: rupees.optional(),
  maxPrice: rupees.optional(),
  minDiscount: z.coerce.number().int().min(0).max(100).optional(),
  inStock: queryBoolean.optional(),
  featured: queryBoolean.optional(),
  newArrival: queryBoolean.optional(),
  bestSeller: queryBoolean.optional(),
  sizes: list.optional(),
  colors: list.optional(),
  sort: z.enum(PRODUCT_SORTS).optional(),
  /** Category-attribute filters: key → accepted values. Choices within one key are OR-ed. */
  attrs: z
    .record(z.string().regex(ATTRIBUTE_KEY_RE, "Unknown filter."), attributeChoices)
    .refine((r) => Object.keys(r).length <= MAX_ATTRIBUTE_FILTERS, "Too many filters.")
    .optional(),
});

/** GET /api/v1/products — prices are whole rupees in the query string. */
export const productListQuery = z.preprocess(gatherAttributeFilters, productListFields);

export type ProductListQuery = z.output<typeof productListQuery>;

export const categoryListQuery = z.object({
  audience: z.enum(AUDIENCES).optional(),
  /** Only the sub-categories directly beneath this category slug. */
  parent: slug.optional(),
});

/** A product can be addressed by slug, original catalogue ID (p001) or database ID. */
export const productRef = z.object({ ref: z.string().trim().min(1).max(160).regex(/^[a-zA-Z0-9-]+$/) });

export const categoryRef = z.object({ slug });
