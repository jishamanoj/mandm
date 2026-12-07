import "server-only";
import { Schema } from "mongoose";
import { ATTRIBUTE_KEY_RE, ATTRIBUTE_TYPES } from "@/lib/category-attributes";
import { AUDIENCES, baseOptions, defineModel, ImageSchema } from "./_shared";

/**
 * One attribute a category asks of its products (brand, warranty period, sole type…).
 * Sub-categories inherit their ancestors' attributes; see src/lib/category-attributes.ts.
 */
const AttributeDefinitionSchema = new Schema(
  {
    key: { type: String, required: true, trim: true, match: ATTRIBUTE_KEY_RE },
    label: { type: String, required: true, trim: true, maxlength: 60 },
    type: { type: String, enum: ATTRIBUTE_TYPES, required: true },
    required: { type: Boolean, default: false },
    filterable: { type: Boolean, default: false },
    searchable: { type: Boolean, default: false },
    displayOrder: { type: Number, default: 0 },
    options: { type: [{ type: String, trim: true, maxlength: 60 }], default: [] },
    unit: { type: String, trim: true, maxlength: 20, default: null },
    helpText: { type: String, trim: true, maxlength: 200, default: null },
    min: { type: Number, default: null },
    max: { type: Number, default: null },
    maxLength: { type: Number, min: 1, max: 2000, default: null },
  },
  { _id: false },
);

/**
 * The category tree. Each main category (Women / Men / Kids / Home & Living / Others) has one
 * document with `isMain: true` whose slug is the audience key; sub-categories sit beneath it
 * (`parent`), up to MAX_CATEGORY_DEPTH levels deep. Sub-category slugs match the storefront URL
 * (/categories/[slug]) so links and SEO are preserved.
 *
 * Older sub-categories may have no `parent`: they hang directly under their audience's main
 * category, which the code treats exactly like an explicit link (the migration fills it in).
 */
const CategorySchema = new Schema(
  {
    slug: { type: String, required: true, trim: true, lowercase: true, match: /^[a-z0-9]+(?:-[a-z0-9]+)*$/ },
    audience: { type: String, enum: AUDIENCES, required: true },
    name: { type: String, required: true, trim: true, maxlength: 80 },
    description: { type: String, trim: true, maxlength: 500, default: "" },
    image: { type: ImageSchema, default: null },
    /** The main-category document for its audience. */
    isMain: { type: Boolean, default: false },
    parent: { type: Schema.Types.ObjectId, ref: "Category", default: null },
    /**
     * Inactive: hidden from the storefront with all its sub-categories and products, and no new
     * products may be assigned to it. Nothing is deleted; reactivating restores it.
     */
    isActive: { type: Boolean, default: true },
    /** Shown in menus and category listings (historically "visible"). Its page still opens when off. */
    visible: { type: Boolean, default: true },
    showOnHomepage: { type: Boolean, default: true },
    sortOrder: { type: Number, default: 0 },
    seo: {
      title: { type: String, trim: true, maxlength: 120 },
      description: { type: String, trim: true, maxlength: 300 },
    },
    /** This category's own attributes; its products also get every ancestor's. */
    attributes: { type: [AttributeDefinitionSchema], default: [] },
    /** How this category names its products' variants (falls back to its ancestors'). */
    variantConfig: {
      sizeLabel: { type: String, trim: true, maxlength: 30, default: null },
      sizeOptions: { type: [{ type: String, trim: true, maxlength: 40 }], default: [] },
    },
  },
  baseOptions,
);

CategorySchema.index({ slug: 1 }, { unique: true });
CategorySchema.index({ audience: 1, visible: 1, sortOrder: 1 });
CategorySchema.index({ parent: 1, sortOrder: 1 });
// At most one main-category document per audience.
CategorySchema.index({ audience: 1 }, { unique: true, partialFilterExpression: { isMain: true }, name: "one_main_per_audience" });

export const Category = defineModel("Category", CategorySchema, "categories");
