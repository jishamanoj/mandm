"use client";

import { Plus, X } from "lucide-react";
import { useMemo, useState, type FormEvent } from "react";
import type { Audience, ProductColor, Size } from "@/types";
import type { AdminCategory, AdminProduct, AdminVariant, ProductStatus } from "@/types/admin";
import {
  carryOverValues,
  mergeAttributes,
  validateAttributeValues,
  type AttributeDefinition,
  type AttributeValue,
  type AttributeValues,
} from "@/lib/category-attributes";
import { getAudience } from "@/data/audiences";
import { cn, discountPercent, formatPrice, slugify } from "@/lib/utils";
import { imageDetails } from "@/lib/admin-upload";
import { colorGallery } from "@/lib/gallery";
import { uid, useAdminStore, type ProductPayload } from "@/store/admin-store";
import { toast } from "@/store/ui-store";
import { Dialog } from "@/components/ui/Dialog";
import { FormSection, SelectField, Switch, TextAreaField, TextField } from "../ui/FormControls";
import { MultiImageUpload } from "../ui/ImageUpload";
import { ColourPhotos } from "./ColourPhotos";
import { ConfirmDialog } from "../ui/ConfirmDialog";
import { ProductAttributeFields } from "./ProductAttributeFields";
import { AUDIENCE_OPTIONS, SIZE_OPTIONS, categoryLabel } from "./catalog-helpers";

function blankProduct(categoryId: string, audience: Audience): AdminProduct {
  const stamp = Date.now();
  return {
    id: uid("p"),
    slug: "",
    sku: `MM-NEW-${String(stamp).slice(-4)}`,
    name: "",
    audienceCategory: audience,
    categoryId,
    tags: [],
    shortDescription: "",
    description: "",
    originalPrice: 0,
    price: 0,
    discount: 0,
    images: [],
    sizes: [],
    colors: [],
    stock: 0,
    rating: 0,
    reviewCount: 0,
    featured: false,
    newArrival: true,
    bestSeller: false,
    fabric: "",
    care: [],
    addedAt: stamp,
    sold: 0,
    weight: 400,
    weightUnit: "g",
    packageLength: 30,
    packageWidth: 25,
    packageHeight: 3,
    status: "draft",
    lowStockThreshold: 0,
    updatedAt: new Date(stamp).toISOString(),
  };
}

/** Matches the server's rule: one variant per size × colour. */
const variantKey = (size: string | null, color: { name: string } | null) => `${size ?? ""}|${color?.name.trim().toLowerCase() ?? ""}`;

interface VariantRow {
  key: string;
  size: string | null;
  color: ProductColor | null;
  existing: AdminVariant | undefined;
}

function variantRows(p: AdminProduct): VariantRow[] {
  const sizes: (string | null)[] = p.sizes.length ? p.sizes : [null];
  const colors: (ProductColor | null)[] = p.colors.length ? p.colors : [null];
  return sizes.flatMap((size) =>
    colors.map((color) => {
      const key = variantKey(size, color);
      return { key, size, color, existing: p.variants?.find((v) => v.isActive && variantKey(v.size, v.color) === key) ?? p.variants?.find((v) => variantKey(v.size, v.color) === key) };
    }),
  );
}

const DEFAULT_VARIANT_ALERT = 2;

/** The attributes a category asks for: its ancestors' (main category first) and its own. */
function categoryAttributes(category: AdminCategory | undefined): AttributeDefinition[] {
  return category ? mergeAttributes([category.inheritedAttributes, category.attributes]) : [];
}

/** Sub-categories to choose from: live ones in tree order, plus the product's current one even if inactive. */
function categoryChoices(categories: AdminCategory[], audience: Audience, current: string) {
  return categories
    .filter((c) => !c.isMain && c.audience === audience && (c.live !== false || c.id === current))
    .map((c) => ({
      value: c.id,
      label: `${"— ".repeat(Math.max(0, (c.depth ?? 1) - 1))}${categoryLabel(c)}${c.live === false ? " (inactive)" : ""}`,
    }));
}

/** A category change that would discard attribute values, waiting for the admin to confirm. */
interface PendingCategoryChange {
  audience: Audience;
  categoryId: string;
  kept: AttributeValues;
  dropped: string[];
}

type Errors = Partial<Record<"name" | "sku" | "slug" | "price" | "originalPrice" | "images" | "sizes" | "categoryId", string>> & {
  attributes?: Record<string, string>;
};

function validate(p: AdminProduct, all: AdminProduct[], defs: AttributeDefinition[], attrs: AttributeValues): Errors {
  const e: Errors = {};
  if (!p.name.trim()) e.name = "Enter a product name.";
  if (!p.sku.trim()) e.sku = "Enter a SKU.";
  else if (all.some((x) => x.id !== p.id && x.sku.toLowerCase() === p.sku.trim().toLowerCase())) e.sku = "Another product already uses this SKU.";
  if (!p.slug.trim()) e.slug = "Enter a URL slug.";
  else if (all.some((x) => x.id !== p.id && x.slug === p.slug)) e.slug = "Another product already uses this URL.";
  if (!p.categoryId) e.categoryId = "Choose a sub-category.";
  if (!(p.originalPrice > 0)) e.originalPrice = "Enter the MRP.";
  if (!(p.price > 0)) e.price = "Enter the selling price.";
  else if (p.originalPrice > 0 && p.price > p.originalPrice) e.price = "Selling price can't be more than the MRP.";
  if (p.status === "active") {
    if (!p.images.length) e.images = "Add at least one image before publishing.";
    if (!p.sizes.length) e.sizes = "Pick at least one size before publishing.";
  }
  // Same rules as the server: types and limits always, required attributes when publishing.
  const check = validateAttributeValues(defs, attrs, { requireAll: p.status === "active" });
  if (Object.keys(check.errors).length) e.attributes = check.errors;
  return e;
}

interface Props {
  open: boolean;
  onClose: () => void;
  /** null → add a new product */
  product: AdminProduct | null;
}

export function ProductFormDrawer({ open, onClose, product }: Props) {
  // Remount the form whenever a different product is opened so state starts fresh.
  return (
    <Dialog open={open} onClose={onClose} variant="right" size="xl" title={product ? "Edit product" : "Add product"}>
      {open && <ProductForm key={product?.id ?? "new"} product={product} onDone={onClose} />}
    </Dialog>
  );
}

function ProductForm({ product, onDone }: { product: AdminProduct | null; onDone: () => void }) {
  const categories = useAdminStore((s) => s.categories);
  const products = useAdminStore((s) => s.products);
  const saveProduct = useAdminStore((s) => s.saveProduct);
  const firstWomen = categories.find((c) => c.audience === "women" && !c.isMain && c.live !== false);
  const [p, setP] = useState<AdminProduct>(() => (product ? structuredClone(product) : blankProduct(firstWomen?.id ?? "", "women")));
  /** Category-specific values (brand, warranty…); only the chosen category's attributes are sent. */
  const [attrs, setAttrs] = useState<AttributeValues>(() => ({ ...(product?.attributes ?? {}) }));
  const [pendingCategory, setPendingCategory] = useState<PendingCategoryChange | null>(null);
  const [customSize, setCustomSize] = useState("");
  const [slugTouched, setSlugTouched] = useState(Boolean(product));
  const [errors, setErrors] = useState<Errors>({});
  const [colorName, setColorName] = useState("");
  const [colorHex, setColorHex] = useState("#b3121b");
  const [saving, setSaving] = useState(false);
  /** Saving waits for uploads, so a photo still on its way isn't silently left out. */
  const [uploadingColours, setUploadingColours] = useState(false);
  /** Opening stock for new variants and alert levels, keyed by size|colour. */
  const [variantInput, setVariantInput] = useState<Record<string, { initialStock: number; threshold: number }>>({});
  const rows = useMemo(() => variantRows(p), [p]);
  const removedVariants = (p.variants ?? []).filter((v) => v.isActive && !rows.some((r) => r.key === variantKey(v.size, v.color)));
  const inputFor = (r: VariantRow) =>
    variantInput[r.key] ?? { initialStock: 0, threshold: r.existing?.lowStockThreshold ?? DEFAULT_VARIANT_ALERT };
  const setInput = (key: string, patch: Partial<{ initialStock: number; threshold: number }>, r: VariantRow) =>
    setVariantInput((prev) => ({ ...prev, [key]: { ...inputFor(r), ...prev[key], ...patch } }));

  const clearError = (key: string) =>
    setErrors((prev) => {
      if (!(key in prev)) return prev;
      const next = { ...prev };
      delete next[key as keyof Errors];
      return next;
    });
  const set = <K extends keyof AdminProduct>(key: K, value: AdminProduct[K]) => {
    setP((prev) => ({ ...prev, [key]: value }));
    clearError(key);
  };
  const audienceCats = useMemo(() => categoryChoices(categories, p.audienceCategory, p.categoryId), [categories, p.audienceCategory, p.categoryId]);
  const category = categories.find((c) => c.id === p.categoryId);
  const definitions = useMemo(() => categoryAttributes(category), [category]);
  const variantConfig = category?.effectiveVariantConfig;
  const sizeLabel = variantConfig?.sizeLabel || "Size";
  // The category's size choices (Shoes: UK sizes), else the main category's; sizes already on the product stay listed.
  const sizePresets: string[] = variantConfig?.sizeOptions.length ? variantConfig.sizeOptions : SIZE_OPTIONS[p.audienceCategory];
  const sizeChoices = [...sizePresets, ...p.sizes.filter((s) => !sizePresets.includes(s))];
  const isApparelOrHome = getAudience(p.audienceCategory).kind !== "general";

  /**
   * Move the product to another category. Shared details stay; attribute values the new category
   * also has carry over; anything else would be discarded, so the admin confirms that first.
   */
  const changeCategory = (audience: Audience, categoryId: string) => {
    const next = categories.find((c) => c.id === categoryId);
    const { kept, dropped } = carryOverValues(categoryAttributes(next), attrs);
    const change = { audience, categoryId, kept, dropped };
    if (dropped.length) setPendingCategory(change);
    else applyCategory(change);
  };
  const applyCategory = ({ audience, categoryId, kept }: PendingCategoryChange) => {
    setAttrs(kept);
    setP((prev) => ({
      ...prev,
      audienceCategory: audience,
      categoryId,
      // Clothing sizes don't carry across main categories; any size works within one.
      sizes: audience === prev.audienceCategory ? prev.sizes : prev.sizes.filter((s) => SIZE_OPTIONS[audience].includes(s)),
    }));
    setErrors((prev) => ({ ...prev, categoryId: undefined, attributes: undefined }));
  };
  const setAttr = (key: string, value: AttributeValue | null) => {
    setAttrs((prev) => {
      const next = { ...prev };
      if (value === null || value === "" || (Array.isArray(value) && !value.length)) delete next[key];
      else next[key] = value;
      return next;
    });
    setErrors((prev) => {
      if (!prev.attributes?.[key]) return prev;
      const rest = { ...prev.attributes };
      delete rest[key];
      return { ...prev, attributes: rest };
    });
  };
  const discount = discountPercent(p.originalPrice, p.price);

  const submit = (status?: ProductStatus) => async (e?: FormEvent) => {
    e?.preventDefault();
    const next = {
      ...p,
      status: status ?? p.status,
      name: p.name.trim(),
      sku: p.sku.trim().toUpperCase(),
      care: p.care.map((c) => c.trim()).filter(Boolean),
      discount,
    };
    if (uploadingColours) {
      toast.error("Wait for the colour photos to finish uploading.");
      return;
    }
    const errs = validate(next, products, definitions, attrs);
    setErrors(errs);
    if (Object.keys(errs).length) {
      toast.error("Please fix the highlighted fields.");
      return;
    }
    const payload: ProductPayload = {
      name: next.name,
      slug: next.slug,
      sku: next.sku,
      audience: next.audienceCategory,
      category: next.categoryId,
      tags: next.tags.filter((t) => t !== next.categoryId),
      shortDescription: next.shortDescription.trim(),
      description: next.description.trim(),
      images: imageDetails(next.images, next.name),
      // Only the colours the product offers; a removed colour's saved photos stay on the server.
      colorImages: next.colors.flatMap((c) => {
        const own = colorGallery(next, c.name);
        return own.length ? [{ color: c.name, images: imageDetails(own, `${next.name}, ${c.name}`) }] : [];
      }),
      pricePaise: Math.round(next.price * 100),
      mrpPaise: Math.round(next.originalPrice * 100),
      variants: rows.map((r) => ({
        size: r.size,
        color: r.color ? { name: r.color.name, hex: r.color.hex } : null,
        lowStockThreshold: inputFor(r).threshold,
        ...(!r.existing && { initialStock: inputFor(r).initialStock }),
      })),
      fabric: next.fabric.trim(),
      care: next.care,
      status: next.status,
      featured: next.featured,
      newArrival: next.newArrival,
      bestSeller: next.bestSeller,
      weightGrams: next.weight > 0 ? Math.round(next.weight) : undefined,
      // Only this category's attributes, in their stored form; the server checks them again.
      attributes: validateAttributeValues(definitions, attrs, { requireAll: false }).values,
    };
    setSaving(true);
    const res = await saveProduct(payload, product?.id ?? null);
    setSaving(false);
    if (!res.ok) {
      toast.error(res.error);
      return;
    }
    toast.success(product ? `Saved “${next.name}”` : `Added “${next.name}”`);
    onDone();
  };

  return (
    <form onSubmit={submit()} noValidate className="flex min-h-full flex-col">
      <div className="flex-1 space-y-6 px-5 py-5">
        <FormSection title="Images" description="General product photos. The first is used on product cards, and colours without their own photos show these.">
          <div className="sm:col-span-2">
            <MultiImageUpload images={p.images} onChange={(images) => set("images", images)} altBase={p.name || "Product"} purpose="product" uploadRef={p.slug || undefined} />
            {errors.images && <p className="field-error">{errors.images}</p>}
          </div>
        </FormSection>

        <FormSection title="Basic details">
          <TextField
            className="sm:col-span-2"
            label="Product name"
            required
            value={p.name}
            error={errors.name}
            onChange={(e) => {
              const name = e.target.value;
              setP((prev) => ({ ...prev, name, slug: slugTouched ? prev.slug : slugify(name) }));
              clearError("name");
              if (!slugTouched) clearError("slug");
            }}
            placeholder="e.g. Floral Printed Cotton Kurti"
          />
          <TextField
            label="URL slug"
            required
            value={p.slug}
            error={errors.slug}
            hint={`/product/${p.slug || "…"}`}
            onChange={(e) => {
              setSlugTouched(true);
              set("slug", slugify(e.target.value));
            }}
          />
          <TextField label="SKU" required value={p.sku} error={errors.sku} onChange={(e) => set("sku", e.target.value.toUpperCase())} />
          <TextField
            className="sm:col-span-2"
            label="Short description"
            value={p.shortDescription}
            maxLength={120}
            aside={`${p.shortDescription.length}/120`}
            onChange={(e) => set("shortDescription", e.target.value)}
          />
          <TextAreaField className="sm:col-span-2" label="Full description" rows={4} value={p.description} onChange={(e) => set("description", e.target.value)} />
        </FormSection>

        <FormSection title="Organisation">
          <SelectField
            label="Main category"
            value={p.audienceCategory}
            options={AUDIENCE_OPTIONS}
            onChange={(e) => {
              const audience = e.target.value as Audience;
              changeCategory(audience, categoryChoices(categories, audience, "")[0]?.value ?? "");
            }}
          />
          <SelectField
            label="Sub-category"
            required
            value={p.categoryId}
            error={errors.categoryId}
            options={audienceCats.length ? audienceCats : [{ value: "", label: "No active sub-categories — add one in Categories" }]}
            onChange={(e) => changeCategory(p.audienceCategory, e.target.value)}
          />
          {/* Fabric is a clothing and furnishing detail; it stays saved on other products but isn't asked for. */}
          {(isApparelOrHome || p.fabric) && (
            <TextField label="Fabric" value={p.fabric} onChange={(e) => set("fabric", e.target.value)} placeholder="e.g. Pure cotton" />
          )}
          <TextAreaField
            label="Care instructions"
            hint="One per line"
            rows={2}
            value={p.care.join("\n")}
            onChange={(e) => set("care", e.target.value.split("\n"))}
          />
        </FormSection>

        {definitions.length > 0 && (
          <FormSection
            title={`${category?.name ?? "Category"} details`}
            description="Asked by this category. Required details must be filled in before publishing."
          >
            <ProductAttributeFields definitions={definitions} values={attrs} onChange={setAttr} errors={errors.attributes} />
          </FormSection>
        )}

        <FormSection title="Pricing" description="Prices include GST. Shipping charges are shown separately at checkout.">
          <TextField
            label="MRP"
            required
            prefix="₹"
            type="number"
            min={0}
            inputMode="numeric"
            value={p.originalPrice || ""}
            error={errors.originalPrice}
            onChange={(e) => set("originalPrice", Number(e.target.value))}
          />
          <TextField
            label="Selling price"
            required
            prefix="₹"
            type="number"
            min={0}
            inputMode="numeric"
            value={p.price || ""}
            error={errors.price}
            hint={discount > 0 ? `${discount}% off · customer saves ${formatPrice(p.originalPrice - p.price)}` : undefined}
            onChange={(e) => set("price", Number(e.target.value))}
          />
        </FormSection>

        <FormSection title="Variants">
          <div className="sm:col-span-2">
            <p className="field-label">{sizeLabel === "Size" ? "Sizes" : sizeLabel}</p>
            <div className="flex flex-wrap gap-2" role="group" aria-label={sizeLabel}>
              {sizeChoices.map((s) => {
                const on = p.sizes.includes(s as Size);
                return (
                  <button
                    key={s}
                    type="button"
                    aria-pressed={on}
                    onClick={() => set("sizes", (on ? p.sizes.filter((x) => x !== s) : sizeChoices.filter((x) => x === s || p.sizes.includes(x as Size))) as Size[])}
                    className={cn(
                      "min-w-12 rounded-full border px-3.5 py-1.5 text-sm font-medium transition-colors",
                      on ? "border-ink bg-ink text-white" : "border-line bg-white text-ink hover:border-ink",
                    )}
                  >
                    {s}
                  </button>
                );
              })}
            </div>
            <div className="mt-3 flex flex-wrap items-center gap-2">
              <input
                value={customSize}
                onChange={(e) => setCustomSize(e.target.value.replace(/,/g, ""))}
                maxLength={40}
                placeholder={`Another ${sizeLabel.toLowerCase()}, e.g. ${sizeLabel === "Size" ? "XXXL" : sizePresets[0] ?? "128 GB"}`}
                aria-label={`New ${sizeLabel.toLowerCase()}`}
                className="field-input field-sm max-w-60 flex-1"
                onKeyDown={(e) => {
                  if (e.key === "Enter") {
                    e.preventDefault();
                    (e.currentTarget.nextElementSibling as HTMLButtonElement | null)?.click();
                  }
                }}
              />
              <button
                type="button"
                className="btn-outline btn-sm"
                onClick={() => {
                  const value = customSize.trim();
                  if (!value) return;
                  if (p.sizes.some((x) => x.toLowerCase() === value.toLowerCase())) {
                    toast.error(`That ${sizeLabel.toLowerCase()} is already added.`);
                    return;
                  }
                  set("sizes", [...p.sizes, value as Size]);
                  setCustomSize("");
                }}
              >
                <Plus size={15} aria-hidden /> Add
              </button>
            </div>
            {errors.sizes && <p className="field-error">{errors.sizes}</p>}
          </div>
          <div className="sm:col-span-2">
            <p className="field-label">Colours</p>
            <ul className="flex flex-wrap gap-2">
              {p.colors.map((c) => (
                <li key={c.name} className="inline-flex items-center gap-2 rounded-full border border-line bg-white py-1 pr-1.5 pl-1.5 text-sm">
                  <span className="h-5 w-5 rounded-full ring-1 ring-ink/10" style={{ background: c.hex }} aria-hidden />
                  {c.name}
                  <button
                    type="button"
                    onClick={() => set("colors", p.colors.filter((x) => x.name !== c.name))}
                    className="flex h-6 w-6 items-center justify-center rounded-full text-muted hover:bg-sand hover:text-danger"
                    aria-label={`Remove colour ${c.name}`}
                  >
                    <X size={13} />
                  </button>
                </li>
              ))}
            </ul>
            <div className="mt-3 flex flex-wrap items-center gap-2">
              <label className="relative h-10 w-10 shrink-0 cursor-pointer overflow-hidden rounded-full border border-line" style={{ background: colorHex }}>
                <span className="sr-only">Pick colour</span>
                <input type="color" value={colorHex} onChange={(e) => setColorHex(e.target.value)} className="absolute inset-0 cursor-pointer opacity-0" />
              </label>
              <input
                value={colorName}
                onChange={(e) => setColorName(e.target.value)}
                placeholder="Colour name, e.g. Bottle Green"
                aria-label="New colour name"
                className="field-input field-sm max-w-60 flex-1"
                onKeyDown={(e) => {
                  if (e.key === "Enter") {
                    e.preventDefault();
                    (e.currentTarget.nextElementSibling as HTMLButtonElement | null)?.click();
                  }
                }}
              />
              <button
                type="button"
                className="btn-outline btn-sm"
                onClick={() => {
                  const name = colorName.trim();
                  if (!name) return;
                  if (p.colors.some((c) => c.name.toLowerCase() === name.toLowerCase())) {
                    toast.error("That colour is already added.");
                    return;
                  }
                  set("colors", [...p.colors, { name, hex: colorHex }]);
                  setColorName("");
                }}
              >
                <Plus size={15} aria-hidden /> Add colour
              </button>
            </div>
          </div>
        </FormSection>

        {p.colors.length > 0 && (
          <FormSection title="Colour photos" description="Shoppers see a colour's own photos when they choose it. The first photo is that colour's main image.">
            <div className="sm:col-span-2">
              <ColourPhotos
                colors={p.colors}
                colorImages={p.colorImages ?? []}
                productName={p.name || "Product"}
                uploadRef={p.slug || undefined}
                onChange={(color, images) =>
                  setP((prev) => ({ ...prev, colorImages: [...(prev.colorImages ?? []).filter((g) => g.color.toLowerCase() !== color.toLowerCase()), ...(images.length ? [{ color, images }] : [])] }))
                }
                onBusyChange={setUploadingColours}
              />
            </div>
          </FormSection>
        )}

        <FormSection
          title="Inventory"
          description="Stock is tracked per variant (size or model, and colour). Set opening stock for new variants here; change existing stock from Inventory so every change is recorded."
        >
          <div className="overflow-x-auto rounded-xl border border-line sm:col-span-2">
            <table className="w-full min-w-[420px] text-sm">
              <thead className="bg-canvas text-left text-xs text-muted">
                <tr>
                  <th scope="col" className="px-3 py-2 font-semibold">Variant</th>
                  <th scope="col" className="px-3 py-2 font-semibold">SKU</th>
                  <th scope="col" className="px-3 py-2 font-semibold">Stock</th>
                  <th scope="col" className="px-3 py-2 font-semibold">Alert at</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-line">
                {rows.map((r) => {
                  const label = [r.size, r.color?.name].filter(Boolean).join(" · ") || "Single variant";
                  const input = inputFor(r);
                  return (
                    <tr key={r.key}>
                      <td className="px-3 py-2">
                        <span className="inline-flex items-center gap-2 font-medium">
                          {r.color && <span className="h-3.5 w-3.5 rounded-full ring-1 ring-ink/10" style={{ background: r.color.hex }} aria-hidden />}
                          {label}
                        </span>
                      </td>
                      <td className="px-3 py-2 text-xs text-muted">{r.existing?.sku ?? "Assigned on save"}</td>
                      <td className="px-3 py-2">
                        {r.existing ? (
                          <span className="tabular-nums">
                            {r.existing.stock}
                            {r.existing.reserved > 0 && <span className="text-xs text-muted"> ({r.existing.reserved} reserved)</span>}
                          </span>
                        ) : (
                          <input
                            type="number"
                            min={0}
                            inputMode="numeric"
                            value={input.initialStock}
                            onChange={(e) => setInput(r.key, { initialStock: Math.max(0, Math.floor(Number(e.target.value) || 0)) }, r)}
                            aria-label={`Opening stock for ${label}`}
                            className="field-input field-sm h-9 w-20 text-center tabular-nums"
                          />
                        )}
                      </td>
                      <td className="px-3 py-2">
                        <input
                          type="number"
                          min={0}
                          inputMode="numeric"
                          value={input.threshold}
                          onChange={(e) => setInput(r.key, { threshold: Math.max(0, Math.floor(Number(e.target.value) || 0)) }, r)}
                          aria-label={`Low-stock alert level for ${label}`}
                          className="field-input field-sm h-9 w-16 text-center tabular-nums"
                        />
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
          {removedVariants.length > 0 && (
            <p className="text-xs text-warning sm:col-span-2">
              {removedVariants.length} existing variant{removedVariants.length === 1 ? "" : "s"} ({removedVariants.map((v) => [v.size, v.color?.name].filter(Boolean).join(" · ")).join(", ")}) will be hidden
              from the store. Their stock history is kept.
            </p>
          )}
          <TextField label="Packed weight (g)" type="number" min={1} value={p.weight} onChange={(e) => set("weight", Math.max(1, Number(e.target.value)))} />
        </FormSection>

        <FormSection title="Visibility">
          <SelectField
            label="Status"
            value={p.status}
            options={[
              { value: "active", label: "Active — visible in store" },
              { value: "draft", label: "Draft — hidden" },
              { value: "archived", label: "Archived" },
            ]}
            onChange={(e) => set("status", e.target.value as ProductStatus)}
          />
          <div className="space-y-3 sm:col-span-2">
            <Switch label="Featured" description="Eligible for the homepage featured section" checked={p.featured} onChange={(v) => set("featured", v)} />
            <Switch label="New arrival" description="Shows the NEW badge and appears in New Arrivals" checked={p.newArrival} onChange={(v) => set("newArrival", v)} />
            <Switch label="Best seller" description="Shows the BESTSELLER badge" checked={p.bestSeller} onChange={(v) => set("bestSeller", v)} />
          </div>
        </FormSection>
      </div>

      <ConfirmDialog
        open={pendingCategory !== null}
        onClose={() => setPendingCategory(null)}
        title="Change category?"
        description={
          <>
            {categories.find((c) => c.id === pendingCategory?.categoryId)?.name ?? "The new category"} doesn&apos;t use{" "}
            <strong className="text-ink">
              {(pendingCategory?.dropped ?? []).map((k) => definitions.find((d) => d.key === k)?.label ?? k).join(", ")}
            </strong>
            . Those values will be cleared when you save. Name, photos, prices, variants and stock are kept.
          </>
        }
        confirmLabel="Change category"
        onConfirm={() => pendingCategory && applyCategory(pendingCategory)}
      />

      <div className="sticky bottom-0 flex flex-col-reverse gap-2 border-t border-line bg-white px-5 py-4 sm:flex-row sm:justify-end">
        <button type="button" onClick={onDone} className="btn-ghost btn-sm">
          Cancel
        </button>
        {p.status === "draft" ? (
          <>
            <button type="button" onClick={submit("draft")} className="btn-outline btn-sm" disabled={saving}>
              Save as draft
            </button>
            <button type="button" onClick={submit("active")} className="btn-primary btn-sm" disabled={saving}>
              {saving ? "Saving…" : "Save & publish"}
            </button>
          </>
        ) : (
          <button type="submit" className="btn-primary btn-sm" disabled={saving}>
            {saving ? "Saving…" : product ? "Save changes" : "Add product"}
          </button>
        )}
      </div>
    </form>
  );
}
