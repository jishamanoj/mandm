import "server-only";
import type { Types } from "mongoose";
import type { AttributeDefinition, VariantConfig } from "@/lib/category-attributes";
import { AUDIENCES as AUDIENCE_INFO } from "@/data/audiences";
import { IMG, portrait } from "@/data/images";
import type { Audience } from "@/types";
import { Category } from "@/server/models/category.model";

/*
 * Category-tree migration. Safe to run any number of times, against any existing data:
 *
 *  1. Adds one main-category document (isMain) per audience — Women, Men, Kids, Home & Living and
 *     Others — unless it already exists. Their attribute sets are only written when created.
 *  2. Links existing sub-categories that have no parent to their main category. Nothing else on
 *     them changes: IDs, slugs, names, images, order and visibility stay as they are.
 *  3. Adds Shoes and Electronics under Others (with their attributes and size naming) unless a
 *     category with that slug already exists.
 *
 * It never deletes or overwrites categories, and never touches products or orders.
 */

const attr = (a: Partial<AttributeDefinition> & Pick<AttributeDefinition, "key" | "label" | "type">, displayOrder: number): AttributeDefinition => ({
  required: false,
  filterable: false,
  searchable: false,
  options: [],
  unit: null,
  helpText: null,
  min: null,
  max: null,
  maxLength: null,
  ...a,
  displayOrder,
});

const FITS = ["Regular", "Slim", "Relaxed", "Loose", "Oversized", "Tailored"];

/** Clothing details beyond the existing size, colour and fabric fields. All optional, so existing products stay valid. */
const clothing = (extra: AttributeDefinition[] = []): AttributeDefinition[] => [
  attr({ key: "material", label: "Material", type: "text", filterable: false, searchable: true, helpText: "Beyond the fabric: lining, embellishment, blend…" }, 10),
  attr({ key: "fit", label: "Fit", type: "select", options: FITS, filterable: true }, 20),
  ...extra,
];

export const MAIN_CATEGORY_ATTRIBUTES: Record<Audience, AttributeDefinition[]> = {
  women: clothing(),
  men: clothing(),
  kids: clothing([
    attr({ key: "gender", label: "Gender", type: "select", options: ["Boys", "Girls", "Unisex"], filterable: true }, 30),
    attr({ key: "age_group", label: "Age group", type: "select", options: ["0–2 years", "3–5 years", "6–8 years", "9–12 years"], filterable: true }, 40),
  ]),
  "home-living": [
    attr({ key: "material", label: "Material", type: "text", searchable: true }, 10),
    attr({ key: "dimensions", label: "Dimensions", type: "text", helpText: "e.g. 90 × 100 in" }, 20),
  ],
  // Each Others sub-category defines its own; only the brand is common to all of them.
  others: [attr({ key: "brand", label: "Brand", type: "text", filterable: true, searchable: true, maxLength: 60 }, 5)],
};

export const SHOE_SIZES = ["UK 3", "UK 4", "UK 5", "UK 6", "UK 7", "UK 8", "UK 9", "UK 10", "UK 11", "UK 12"];

interface SubCategoryPreset {
  slug: string;
  name: string;
  description: string;
  image: string;
  attributes: AttributeDefinition[];
  variantConfig: VariantConfig;
  seo: { title: string; description: string };
}

export const OTHERS_SUBCATEGORIES: SubCategoryPreset[] = [
  {
    slug: "shoes",
    name: "Shoes",
    description: "Sneakers, sandals, formal and everyday footwear in every size.",
    image: portrait(IMG.redSneaker),
    attributes: [
      // Brand is inherited from Others, and required here.
      attr({ key: "brand", label: "Brand", type: "text", required: true, filterable: true, searchable: true, maxLength: 60 }, 5),
      attr({ key: "material", label: "Material", type: "select", options: ["Leather", "Synthetic leather", "Canvas", "Mesh", "Suede", "Rubber", "Textile"], filterable: true }, 10),
      attr({ key: "sole_type", label: "Sole type", type: "select", options: ["Rubber", "EVA", "PU", "TPR", "Leather"], filterable: true }, 20),
      attr({ key: "gender", label: "Gender / age group", type: "select", options: ["Men", "Women", "Unisex", "Boys", "Girls"], filterable: true }, 30),
      attr({ key: "closure", label: "Closure", type: "select", options: ["Lace-up", "Slip-on", "Velcro", "Buckle", "Zip"], filterable: true }, 40),
      attr({ key: "specifications", label: "Product specifications", type: "text", maxLength: 1000, helpText: "Heel height, toe shape, care…" }, 50),
    ],
    // Shoe sizes are the variant sizes, so each size has its own stock.
    variantConfig: { sizeLabel: "Shoe size", sizeOptions: SHOE_SIZES },
    seo: { title: "Shoes — Sneakers, Sandals & Formal Footwear", description: "Shop shoes at M&M COLLECTIONS: sneakers, sandals and formal footwear in UK sizes, delivered across India." },
  },
  {
    slug: "electronics",
    name: "Electronics",
    description: "Headphones, speakers, chargers and everyday gadgets with brand warranty.",
    image: portrait(IMG.headphones),
    attributes: [
      attr({ key: "brand", label: "Brand", type: "text", required: true, filterable: true, searchable: true, maxLength: 60 }, 5),
      attr({ key: "model_number", label: "Model number", type: "text", required: true, searchable: true, maxLength: 60 }, 10),
      attr({ key: "warranty_months", label: "Warranty period", type: "number", unit: "months", min: 0, max: 120, filterable: true }, 20),
      attr({ key: "connectivity", label: "Connectivity", type: "multiselect", options: ["Bluetooth", "Wi-Fi", "USB-C", "Micro-USB", "Lightning", "3.5 mm jack", "NFC"], filterable: true }, 30),
      attr({ key: "power", label: "Power / battery", type: "text", maxLength: 120, helpText: "e.g. 40 hours playback, 500 mAh" }, 40),
      attr({ key: "dimensions", label: "Product dimensions", type: "text", maxLength: 120 }, 50),
      attr({ key: "technical_specs", label: "Technical specifications", type: "text", maxLength: 2000 }, 60),
    ],
    // A variant is one model / configuration (with its own colour, if any) and its own stock.
    variantConfig: { sizeLabel: "Model / configuration", sizeOptions: [] },
    seo: { title: "Electronics — Headphones, Speakers & Gadgets", description: "Shop electronics at M&M COLLECTIONS: headphones, speakers, chargers and gadgets with brand warranty, delivered across India." },
  },
];

export interface MigrationReport {
  mainCreated: string[];
  linked: number;
  subCreated: string[];
  skipped: string[];
}

/** Run the migration (see the file comment). */
export async function migrateCategoryTree(): Promise<MigrationReport> {
  const report: MigrationReport = { mainCreated: [], linked: 0, subCreated: [], skipped: [] };
  const mains = new Map<Audience, Types.ObjectId>();

  for (const [i, info] of AUDIENCE_INFO.entries()) {
    const existingMain = await Category.findOne({ audience: info.id, isMain: true }, { _id: 1 }).lean();
    if (existingMain) {
      mains.set(info.id, existingMain._id);
      continue;
    }
    const clash = await Category.findOne({ slug: info.id }, { _id: 1, audience: 1 }).lean();
    if (clash) {
      // A sub-category already uses the main category's slug: leave it alone and report it.
      report.skipped.push(`main category "${info.id}" (the slug is already used by another category)`);
      continue;
    }
    const res = await Category.updateOne(
      { slug: info.id },
      {
        $setOnInsert: {
          slug: info.id,
          audience: info.id,
          name: info.label,
          description: info.tagline,
          image: { url: info.cardImage, alt: info.title },
          isMain: true,
          parent: null,
          isActive: true,
          visible: true,
          showOnHomepage: true,
          sortOrder: i,
          seo: { title: info.title, description: info.tagline },
          attributes: MAIN_CATEGORY_ATTRIBUTES[info.id],
          variantConfig: { sizeLabel: null, sizeOptions: [] },
        },
      },
      { upsert: true },
    );
    if (res.upsertedCount) report.mainCreated.push(info.id);
    const created = await Category.findOne({ slug: info.id, isMain: true }, { _id: 1 }).lean();
    if (created) mains.set(info.id, created._id);
  }

  for (const [audience, mainId] of mains) {
    const res = await Category.updateMany(
      { audience, isMain: { $ne: true }, $or: [{ parent: null }, { parent: { $exists: false } }] },
      { $set: { parent: mainId } },
    );
    report.linked += res.modifiedCount;
  }

  const othersId = mains.get("others");
  if (othersId) {
    const last = await Category.findOne({ parent: othersId }).sort({ sortOrder: -1 }).lean();
    let order = (last?.sortOrder ?? -1) + 1;
    for (const preset of OTHERS_SUBCATEGORIES) {
      const clash = await Category.findOne({ slug: preset.slug }, { audience: 1 }).lean();
      if (clash) {
        if (clash.audience !== "others") report.skipped.push(`"${preset.slug}" (already used by a ${clash.audience} category)`);
        continue;
      }
      const res = await Category.updateOne(
        { slug: preset.slug },
        {
          $setOnInsert: {
            slug: preset.slug,
            audience: "others",
            name: preset.name,
            description: preset.description,
            image: { url: preset.image, alt: preset.name },
            isMain: false,
            parent: othersId,
            isActive: true,
            visible: true,
            showOnHomepage: true,
            sortOrder: order++,
            seo: preset.seo,
            attributes: preset.attributes,
            variantConfig: preset.variantConfig,
          },
        },
        { upsert: true },
      );
      if (res.upsertedCount) report.subCreated.push(preset.slug);
    }
  } else {
    report.skipped.push("Shoes and Electronics (no Others main category)");
  }

  return report;
}
