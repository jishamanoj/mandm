import "server-only";
import { z } from "zod";
import {
  ATTRIBUTE_KEY_RE,
  ATTRIBUTE_TYPES,
  MAX_ATTRIBUTE_OPTIONS,
  MAX_ATTRIBUTES_PER_CATEGORY,
  TEXT_MAX_LIMIT,
  definitionProblems,
} from "@/lib/category-attributes";
import { MAX_COLOR_IMAGES } from "@/lib/gallery";
import { imageInput } from "@/server/catalog/images";
import { AUDIENCES } from "@/server/models/_shared";
import { paise, pagination, queryBoolean, slug } from "./common";

const text = (max: number) => z.string().trim().max(max);
const sku = z.string().trim().toUpperCase().min(2).max(64).regex(/^[A-Z0-9][A-Z0-9-]*$/, "Use letters, numbers and hyphens only.");

/** A product or category reference: original ID (p001), slug, or database ID. */
export const refParam = z.object({ id: z.string().trim().min(1).max(160).regex(/^[a-zA-Z0-9-]+$/) });

const colorInput = z.object({
  name: z.string().trim().min(1).max(40),
  hex: z.string().regex(/^#[0-9a-f]{6}$/i, "Use a hex colour like #B3121B."),
});

/** A raw attribute value from the product form; its type is checked against the category's definition. */
const attributeValueInput = z.union([
  z.string().max(TEXT_MAX_LIMIT),
  z.number().finite(),
  z.boolean(),
  z.array(z.string().max(60)).max(MAX_ATTRIBUTE_OPTIONS),
  z.null(),
]);

const variantInput = z.object({
  /** Omit for a new variant — the server builds one from the product SKU, size and colour. */
  sku: sku.optional(),
  size: text(40).min(1).nullable(),
  color: colorInput.nullable(),
  /** Opening stock for a NEW variant. Existing variants change stock only via inventory adjustments. */
  initialStock: z.number().int().min(0).max(100_000).optional(),
  lowStockThreshold: z.number().int().min(0).max(10_000).default(2),
});

export const productBody = z
  .object({
    name: text(160).min(1, "Enter a product name."),
    slug,
    sku,
    audience: z.enum(AUDIENCES),
    /** Category slug. */
    category: slug,
    tags: z.array(slug).max(20).default([]),
    shortDescription: text(300).default(""),
    description: text(5000).default(""),
    images: z.array(imageInput).max(12).default([]),
    /** Photos per colour. Omit to leave the saved colour photos as they are. */
    colorImages: z
      .array(z.object({ color: text(40).min(1), images: z.array(imageInput).max(MAX_COLOR_IMAGES, `A colour can have up to ${MAX_COLOR_IMAGES} photos.`) }))
      .max(40)
      .optional(),
    pricePaise: paise.min(100, "Enter the selling price."),
    mrpPaise: paise.min(100, "Enter the MRP."),
    variants: z.array(variantInput).min(1, "Add at least one variant.").max(200),
    fabric: text(300).default(""),
    care: z.array(text(200).min(1)).max(20).default([]),
    status: z.enum(["draft", "active", "archived"]),
    featured: z.boolean().default(false),
    newArrival: z.boolean().default(false),
    bestSeller: z.boolean().default(false),
    weightGrams: z.number().int().min(1).max(100_000).optional(),
    /**
     * Category-specific attribute values, keyed by attribute key. Checked against the chosen
     * category's definitions by the service (unknown keys are dropped). Omit to keep saved values.
     */
    attributes: z
      .record(z.string().regex(ATTRIBUTE_KEY_RE, "Unknown attribute."), attributeValueInput)
      .refine((r) => Object.keys(r).length <= 80, "Too many attributes.")
      .optional(),
  })
  .superRefine((p, ctx) => {
    if (p.pricePaise > p.mrpPaise) ctx.addIssue({ code: "custom", path: ["pricePaise"], message: "Selling price can't be more than the MRP." });
    if (p.status === "active" && !p.images.length) ctx.addIssue({ code: "custom", path: ["images"], message: "Add at least one image before publishing." });
    const keys = p.variants.map((v) => `${v.size ?? ""}|${v.color?.name.toLowerCase() ?? ""}`);
    if (new Set(keys).size !== keys.length) ctx.addIssue({ code: "custom", path: ["variants"], message: "Each size and colour combination can only appear once." });

    // Every colour gallery belongs to one of this product's colours, and no photo to two colours.
    const offered = new Set(p.variants.flatMap((v) => (v.color ? [v.color.name.toLowerCase()] : [])));
    const seenColors = new Set<string>();
    const owner = new Map<string, string>();
    (p.colorImages ?? []).forEach((gallery, i) => {
      const name = gallery.color.toLowerCase();
      const fail = (message: string) => ctx.addIssue({ code: "custom", path: ["colorImages", i], message });
      if (!offered.has(name)) fail(`"${gallery.color}" isn't one of this product's colours.`);
      if (seenColors.has(name)) fail(`${gallery.color} has two photo lists.`);
      seenColors.add(name);
      for (const image of gallery.images) {
        const other = owner.get(image.url);
        if (other !== undefined) fail(other === name ? `${gallery.color} has the same photo twice.` : "The same photo can't belong to two colours.");
        owner.set(image.url, name);
      }
    });
  });

export type ProductBody = z.output<typeof productBody>;

export const productListQuery = pagination.extend({
  limit: z.coerce.number().int().min(1).max(500).default(100),
  q: text(100).optional(),
  status: z.enum(["draft", "active", "archived"]).optional(),
  audience: z.enum(AUDIENCES).optional(),
  category: slug.optional(),
});

export const bulkProductsBody = z.discriminatedUnion("action", [
  z.object({ action: z.literal("status"), ids: z.array(z.string().min(1).max(64)).min(1).max(200), status: z.enum(["draft", "active", "archived"]) }),
  z.object({ action: z.literal("delete"), ids: z.array(z.string().min(1).max(64)).min(1).max(200) }),
]);

const nullableText = (max: number) =>
  z
    .string()
    .trim()
    .max(max)
    .nullable()
    .transform((v) => v || null);

const optionalNumber = z.number().finite().nullable().optional();

/** One attribute definition an admin configures on a category. */
export const attributeDefinitionInput = z.object({
  key: z.string().trim().regex(ATTRIBUTE_KEY_RE, "Use lower-case letters, numbers and underscores, starting with a letter."),
  label: text(60).min(1, "Enter a label."),
  type: z.enum(ATTRIBUTE_TYPES),
  required: z.boolean().default(false),
  filterable: z.boolean().default(false),
  searchable: z.boolean().default(false),
  displayOrder: z.number().int().min(0).max(999).default(0),
  options: z.array(text(60).min(1)).max(MAX_ATTRIBUTE_OPTIONS).default([]),
  unit: nullableText(20).optional(),
  helpText: nullableText(200).optional(),
  min: optionalNumber,
  max: optionalNumber,
  maxLength: z.number().int().min(1).max(TEXT_MAX_LIMIT).nullable().optional(),
});

export const attributeDefinitionsInput = z
  .array(attributeDefinitionInput)
  .max(MAX_ATTRIBUTES_PER_CATEGORY, `A category can have up to ${MAX_ATTRIBUTES_PER_CATEGORY} attributes.`)
  .transform((defs) =>
    defs.map((d) => ({
      ...d,
      // Choices only mean something for select types; number limits only for numbers.
      options: d.type === "select" || d.type === "multiselect" ? d.options : [],
      min: d.type === "number" ? (d.min ?? null) : null,
      max: d.type === "number" ? (d.max ?? null) : null,
      maxLength: d.type === "text" ? (d.maxLength ?? null) : null,
      unit: d.type === "number" ? (d.unit ?? null) : null,
      helpText: d.helpText ?? null,
    })),
  )
  .superRefine((defs, ctx) => {
    for (const message of definitionProblems(defs)) ctx.addIssue({ code: "custom", message });
  });

export const variantConfigInput = z.object({
  /** What the variant "size" is called for this category: "Shoe size (UK)", "Model". */
  sizeLabel: nullableText(30).default(null),
  /** Quick-pick choices in the product form. */
  sizeOptions: z
    .array(text(40).min(1))
    .max(60)
    .default([])
    .refine((l) => new Set(l.map((x) => x.toLowerCase())).size === l.length, "Each size option can only appear once.")
    .refine((l) => l.every((x) => !x.includes(",")), "Size options can't contain commas."),
});

const seoInput = z.object({
  title: text(120).default(""),
  description: text(300).default(""),
});

export const categoryBody = z.object({
  name: text(80).min(1, "Enter a category name."),
  slug,
  audience: z.enum(AUDIENCES),
  /** Parent sub-category slug; null = directly under the main category. */
  parent: slug.nullable().default(null),
  description: text(500).default(""),
  image: imageInput.nullable(),
  /** Shown in menus and category listings. */
  visible: z.boolean().default(true),
  /** Inactive hides the category, its sub-categories and their products from the storefront. */
  isActive: z.boolean().default(true),
  showOnHomepage: z.boolean().default(true),
  seo: seoInput.optional(),
  attributes: attributeDefinitionsInput.default([]),
  variantConfig: variantConfigInput.optional(),
});

/**
 * Slug and main category are fixed once created (they are part of storefront URLs and menus).
 * Every field is optional and nothing defaults, so a PATCH only changes what it sends.
 */
export const categoryPatch = z.object({
  name: text(80).min(1, "Enter a category name.").optional(),
  parent: slug.nullable().optional(),
  description: text(500).optional(),
  image: imageInput.nullable().optional(),
  visible: z.boolean().optional(),
  isActive: z.boolean().optional(),
  showOnHomepage: z.boolean().optional(),
  seo: seoInput.optional(),
  attributes: attributeDefinitionsInput.optional(),
  variantConfig: variantConfigInput.optional(),
});

/** PUT /admin/categories/:id/attributes */
export const categoryAttributesBody = z.object({
  attributes: attributeDefinitionsInput,
  variantConfig: variantConfigInput.optional(),
});

/** DELETE /admin/categories/:id?reassignTo=slug — move its products there first. */
export const categoryDeleteQuery = z.object({ reassignTo: slug.optional() });

export const categoryMoveBody = z.object({ direction: z.union([z.literal(-1), z.literal(1)]) });

export const ADJUST_REASONS = ["Restock", "Return", "Correction", "Damaged", "Sale"] as const;

export const inventoryAdjustBody = z.object({
  productId: z.string().min(1).max(64),
  variantSku: sku,
  mode: z.enum(["add", "remove", "set"]),
  quantity: z.number().int().min(0).max(100_000),
  reason: z.enum(ADJUST_REASONS),
  note: text(300).optional(),
});

export const thresholdBody = z.object({
  productId: z.string().min(1).max(64),
  variantSku: sku,
  threshold: z.number().int().min(0).max(10_000),
});

export const inventoryQuery = z.object({
  includeArchived: queryBoolean.optional(),
});

export const movementsQuery = z.object({
  limit: z.coerce.number().int().min(1).max(200).default(30),
  productId: z.string().min(1).max(64).optional(),
});
