"use client";

import Link from "next/link";
import { ArrowDown, ArrowUp, FolderPlus, FolderTree, Pencil, Plus, Settings2, Trash2 } from "lucide-react";
import { useMemo, useState, type FormEvent } from "react";
import type { Audience } from "@/types";
import type { AdminCategory } from "@/types/admin";
import { DEFAULT_AUDIENCE, getAudience } from "@/data/audiences";
import { MAX_CATEGORY_DEPTH, definitionProblems, mergeAttributes } from "@/lib/category-attributes";
import { imageDetails } from "@/lib/admin-upload";
import { cn, slugify } from "@/lib/utils";
import { useAdminStore } from "@/store/admin-store";
import { toast } from "@/store/ui-store";
import { Dialog } from "@/components/ui/Dialog";
import { ProductImage } from "@/components/ui/ProductImage";
import { Badge } from "../ui/Badge";
import { ConfirmDialog } from "../ui/ConfirmDialog";
import { TableEmpty } from "../ui/DataTable";
import { FormSection, SelectField, Switch, TextAreaField, TextField } from "../ui/FormControls";
import { SingleImageUpload } from "../ui/ImageUpload";
import { PageHeader } from "../ui/PageHeader";
import { LoadError, TableSkeleton } from "../ui/QueryState";
import { FilterSelect, SearchInput, Tabs } from "../ui/Toolbar";
import { AttributesEditor, fromDrafts, toDrafts, type DraftAttribute } from "./AttributesEditor";
import { AUDIENCE_OPTIONS, categoryLabel } from "./catalog-helpers";

type StatusFilter = "all" | "active" | "inactive" | "hidden" | "offline";

/** Indented label for parent pickers: "Shoes › Sneakers". */
function pathLabel(c: AdminCategory, byId: Map<string, AdminCategory>) {
  const names = [c.name];
  for (let p = c.parent ? byId.get(c.parent) : undefined; p; p = p.parent ? byId.get(p.parent) : undefined) names.unshift(p.name);
  return names.join(" › ");
}

/** Every category beneath `id`. */
function descendantIds(id: string, all: AdminCategory[]): Set<string> {
  const out = new Set<string>();
  const walk = (parent: string) =>
    all.filter((c) => c.parent === parent && !c.isMain).forEach((c) => {
      out.add(c.id);
      walk(c.id);
    });
  walk(id);
  return out;
}

/** How many levels sit below a category (0 = none). */
function heightOf(id: string, all: AdminCategory[]): number {
  const kids = all.filter((c) => c.parent === id && !c.isMain);
  return kids.length ? 1 + Math.max(...kids.map((k) => heightOf(k.id, all))) : 0;
}

function statusBadges(c: AdminCategory) {
  return (
    <>
      {c.isActive === false ? (
        <Badge tone="muted">Inactive</Badge>
      ) : c.live === false ? (
        <Badge tone="warning">Parent inactive</Badge>
      ) : (
        <Badge tone="success">Active</Badge>
      )}
      {c.hiddenReason === "no-products" && (
        <Badge tone="warning">Hidden from store · no published products</Badge>
      )}
      {c.publicVisible && getAudience(c.audience).showWhen === "has-products" && <Badge tone="accent">On the store</Badge>}
      {!c.isMain && !c.visible && <Badge tone="neutral">Hidden from menus</Badge>}
      {!c.isMain && c.showOnHomepage === false && (c.depth ?? 1) === 1 && <Badge tone="muted" dot={false}>Not on homepage</Badge>}
    </>
  );
}

/* ---------- Form ---------- */

interface FormProps {
  category: AdminCategory | null;
  audience: Audience;
  /** Parent slug for a new sub-category (null = directly under the main category). */
  parent: string | null;
  onDone: () => void;
}

function CategoryForm({ category, audience, parent, onDone }: FormProps) {
  const categories = useAdminStore((s) => s.categories);
  const save = useAdminStore((s) => s.saveCategory);
  const isMain = Boolean(category?.isMain);
  const [c, setC] = useState<AdminCategory>(
    () =>
      category ?? {
        id: "",
        slug: "",
        name: "",
        description: "",
        image: "",
        audience,
        parent,
        visible: true,
        isActive: true,
        showOnHomepage: true,
        sortOrder: 0,
        seo: { title: "", description: "" },
        attributes: [],
        variantConfig: { sizeLabel: null, sizeOptions: [] },
      },
  );
  const [drafts, setDrafts] = useState<DraftAttribute[]>(() => toDrafts(category?.attributes ?? []));
  const [sizeOptionsText, setSizeOptionsText] = useState((category?.variantConfig?.sizeOptions ?? []).join(", "));
  const [slugTouched, setSlugTouched] = useState(Boolean(category));
  const [errors, setErrors] = useState<{ name?: string; slug?: string; image?: string; attributes?: string[] }>({});
  const [saving, setSaving] = useState(false);

  const byId = useMemo(() => new Map(categories.map((x) => [x.id, x])), [categories]);
  const main = categories.find((x) => x.isMain && x.audience === c.audience);
  // Ancestors' attributes (main category first), for display and for clashing keys.
  const inherited = useMemo(() => {
    if (isMain) return [];
    const chain: AdminCategory[] = [];
    for (let p = c.parent ? byId.get(c.parent) : undefined; p; p = p.parent ? byId.get(p.parent) : undefined) chain.unshift(p);
    if (main) chain.unshift(main);
    return mergeAttributes(chain.map((x) => x.attributes));
  }, [byId, c.parent, isMain, main]);

  // Parents it may move under: same main category, not itself or below it, and still within the depth limit.
  const blocked = category ? descendantIds(category.id, categories) : new Set<string>();
  const below = category ? heightOf(category.id, categories) : 0;
  const parentOptions = [
    { value: "", label: `Directly under ${getAudience(c.audience).label}` },
    ...categories
      .filter((x) => !x.isMain && x.audience === c.audience && x.id !== category?.id && !blocked.has(x.id) && (x.depth ?? 1) + 1 + below <= MAX_CATEGORY_DEPTH)
      .map((x) => ({ value: x.id, label: `${"— ".repeat(Math.max(0, (x.depth ?? 1) - 1))}${pathLabel(x, byId)}${x.isActive === false ? " (inactive)" : ""}` })),
  ];

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    const errs: typeof errors = {};
    if (!isMain) {
      if (!c.name.trim()) errs.name = "Enter a category name.";
      if (!c.slug) errs.slug = "Enter a URL slug.";
      else if (categories.some((x) => x.slug === c.slug && x.id !== c.id)) errs.slug = "This URL is already used by another category.";
      else if (AUDIENCE_OPTIONS.some((a) => a.value === c.slug)) errs.slug = "This URL is reserved for a main category.";
      if (!c.image) errs.image = "Add a category image.";
    }
    const attributes = fromDrafts(drafts);
    const problems = [
      ...attributes.filter((a) => !a.label).map(() => "Every attribute needs a label."),
      ...definitionProblems(attributes),
    ];
    if (problems.length) errs.attributes = [...new Set(problems)];
    setErrors(errs);
    if (Object.keys(errs).length) {
      toast.error("Please fix the highlighted fields.");
      return;
    }
    setSaving(true);
    const name = c.name.trim();
    const image = c.image ? (c.image === category?.image ? { url: c.image, publicId: category.imagePublicId ?? null } : imageDetails([c.image], name)[0]) : null;
    const sizeOptions = [...new Set(sizeOptionsText.split(",").map((s) => s.trim()).filter(Boolean))];
    const res = await save(
      {
        ...c,
        id: c.id || c.slug,
        name,
        attributes,
        variantConfig: { sizeLabel: c.variantConfig?.sizeLabel?.trim() || null, sizeOptions },
      },
      !category,
      image,
    );
    setSaving(false);
    if (!res.ok) {
      toast.error(res.error);
      return;
    }
    toast.success(category ? `${name} saved` : `${name} added`);
    onDone();
  };

  const seoTitle = c.seo?.title ?? "";
  const seoDescription = c.seo?.description ?? "";

  return (
    <form onSubmit={submit} noValidate className="flex min-h-full flex-col">
      <div className="flex-1 space-y-6 px-5 py-5">
        <FormSection title="Details">
          <div className="sm:row-span-3">
            <p className="field-label">Image{!isMain && <span className="text-accent"> *</span>}</p>
            <SingleImageUpload image={c.image || null} onChange={(img) => setC({ ...c, image: img ?? "" })} alt={c.name || "Category"} />
            {errors.image && <p className="field-error">{errors.image}</p>}
          </div>
          {isMain ? (
            <div>
              <p className="field-label">Main category</p>
              <p className="text-sm font-semibold">{c.name}</p>
              <p className="mt-1 text-xs text-muted">Main categories are part of the storefront&apos;s navigation; their name and address ({getAudience(c.audience).href}) are fixed.</p>
            </div>
          ) : (
            <>
              <TextField
                label="Name"
                required
                value={c.name}
                maxLength={80}
                error={errors.name}
                onChange={(e) => setC({ ...c, name: e.target.value, slug: slugTouched ? c.slug : slugify(e.target.value) })}
                data-autofocus
              />
              <TextField
                label="URL slug"
                required
                value={c.slug}
                error={errors.slug}
                hint={category ? `/categories/${c.slug} — fixed once created` : `/categories/${c.slug || "…"}`}
                disabled={Boolean(category)}
                onChange={(e) => {
                  setSlugTouched(true);
                  setC({ ...c, slug: slugify(e.target.value) });
                }}
              />
              <SelectField
                label="Parent category"
                value={c.parent ?? ""}
                options={parentOptions}
                hint={`Up to ${MAX_CATEGORY_DEPTH} levels below the main category.`}
                onChange={(e) => setC({ ...c, parent: e.target.value || null })}
              />
            </>
          )}
          <TextAreaField className="sm:col-span-2" label="Description" value={c.description} rows={3} maxLength={500} aside={`${c.description.length}/500`} onChange={(e) => setC({ ...c, description: e.target.value })} />
        </FormSection>

        <FormSection title="Status & visibility">
          <div className="space-y-3 sm:col-span-2">
            <Switch
              label="Active"
              description={
                isMain && c.audience === DEFAULT_AUDIENCE
                  ? "The default collection is always active."
                  : "Inactive hides it, everything beneath it and their products from the store. Nothing is deleted; orders and stock are kept."
              }
              checked={c.isActive !== false}
              disabled={isMain && c.audience === DEFAULT_AUDIENCE}
              onChange={(v) => setC({ ...c, isActive: v })}
            />
            {!isMain && (
              <>
                <Switch label="Show in navigation" description="Listed in menus, category pages and filters" checked={c.visible} onChange={(v) => setC({ ...c, visible: v })} />
                <Switch label="Show on homepage" description="Included in the homepage category row (first-level categories)" checked={c.showOnHomepage !== false} onChange={(v) => setC({ ...c, showOnHomepage: v })} />
              </>
            )}
          </div>
        </FormSection>

        <FormSection title="Search engines" description="Leave empty to use the name and description.">
          <TextField
            className="sm:col-span-2"
            label="SEO title"
            value={seoTitle}
            maxLength={120}
            aside={`${seoTitle.length}/120`}
            onChange={(e) => setC({ ...c, seo: { title: e.target.value, description: seoDescription } })}
          />
          <TextAreaField
            className="sm:col-span-2"
            label="Meta description"
            rows={2}
            value={seoDescription}
            maxLength={300}
            aside={`${seoDescription.length}/300`}
            onChange={(e) => setC({ ...c, seo: { title: seoTitle, description: e.target.value } })}
          />
        </FormSection>

        <FormSection
          title="Product attributes"
          description="Extra details products in this category are asked for (brand, warranty, sole type…). Sub-categories inherit them."
        >
          <div className="sm:col-span-2">
            <AttributesEditor
              value={drafts}
              onChange={setDrafts}
              inherited={inherited}
              inheritedFrom={c.parent && byId.get(c.parent) ? pathLabel(byId.get(c.parent)!, byId) : main?.name}
              errors={errors.attributes}
            />
          </div>
        </FormSection>

        <FormSection title="Variants" description="Each variant has its own stock. Name the size option for this category, e.g. Shoe size or Model.">
          <TextField
            label="Size label"
            value={c.variantConfig?.sizeLabel ?? ""}
            maxLength={30}
            placeholder={category?.effectiveVariantConfig?.sizeLabel || "Size"}
            hint="Shown to shoppers. Empty = inherited."
            onChange={(e) => setC({ ...c, variantConfig: { sizeLabel: e.target.value, sizeOptions: c.variantConfig?.sizeOptions ?? [] } })}
          />
          <TextField
            label="Size choices"
            value={sizeOptionsText}
            placeholder={(category?.effectiveVariantConfig?.sizeOptions ?? []).join(", ") || "e.g. UK 6, UK 7, UK 8"}
            hint="Comma-separated quick picks in the product form. Empty = inherited."
            onChange={(e) => setSizeOptionsText(e.target.value)}
          />
        </FormSection>
      </div>
      <div className="sticky bottom-0 flex flex-col-reverse gap-2 border-t border-line bg-white px-5 py-4 sm:flex-row sm:justify-end">
        <button type="button" onClick={onDone} className="btn-ghost btn-sm">
          Cancel
        </button>
        <button type="submit" className="btn-primary btn-sm" disabled={saving}>
          {saving ? "Saving…" : category ? "Save changes" : "Add category"}
        </button>
      </div>
    </form>
  );
}

/* ---------- Delete ---------- */

function DeleteCategoryDialog({ category, onClose }: { category: AdminCategory; onClose: () => void }) {
  const categories = useAdminStore((s) => s.categories);
  const remove = useAdminStore((s) => s.deleteCategory);
  const save = useAdminStore((s) => s.saveCategory);
  const products = category.productCount ?? 0;
  const children = category.childCount ?? 0;
  const byId = new Map(categories.map((x) => [x.id, x]));
  const targets = categories.filter((x) => !x.isMain && x.audience === category.audience && x.id !== category.id && x.live !== false);
  const [target, setTarget] = useState(targets[0]?.id ?? "");
  const [busy, setBusy] = useState(false);

  if (children > 0) {
    return (
      <ConfirmDialog
        open
        onClose={onClose}
        title="Can't delete yet"
        description={
          <>
            <strong className="text-ink">{category.name}</strong> has {children} sub-categor{children === 1 ? "y" : "ies"}. Move or delete {children === 1 ? "it" : "them"} first, or
            deactivate this category instead.
          </>
        }
        confirmLabel="Deactivate instead"
        destructive={false}
        onConfirm={() => void save({ ...category, isActive: false }, false).then((r) => (r.ok ? toast.success(`${category.name} deactivated`) : toast.error(r.error)))}
      />
    );
  }

  if (products > 0) {
    const run = async () => {
      setBusy(true);
      const r = await remove(category.id, target);
      setBusy(false);
      if (!r.ok) return toast.error(r.error);
      toast.success(`${products} product${products === 1 ? "" : "s"} moved to ${byId.get(target)?.name}; ${category.name} deleted`);
      onClose();
    };
    return (
      <Dialog
        open
        onClose={onClose}
        title={`Delete ${category.name}?`}
        footer={
          <div className="flex flex-col-reverse gap-2 sm:flex-row sm:justify-end">
            <button type="button" onClick={onClose} className="btn-ghost btn-sm" data-autofocus>
              Cancel
            </button>
            <button
              type="button"
              className="btn-outline btn-sm"
              onClick={() => void save({ ...category, isActive: false }, false).then((r) => (r.ok ? (toast.success(`${category.name} deactivated`), onClose()) : toast.error(r.error)))}
            >
              Deactivate instead
            </button>
            <button type="button" className="btn btn-sm bg-danger text-white hover:bg-accent-dark" disabled={!target || busy} onClick={() => void run()}>
              {busy ? "Moving…" : "Move products & delete"}
            </button>
          </div>
        }
      >
        <div className="space-y-4 px-5 py-4 text-sm">
          <p className="text-muted">
            <strong className="text-ink">{category.name}</strong> is the category of {products} product{products === 1 ? "" : "s"}. Choose where they go; their details, photos,
            variants and stock are kept, and past orders aren&apos;t affected.
          </p>
          {targets.length ? (
            <SelectField
              label="Move products to"
              value={target}
              options={targets.map((x) => ({ value: x.id, label: pathLabel(x, byId) }))}
              onChange={(e) => setTarget(e.target.value)}
            />
          ) : (
            <p className="rounded-lg bg-gold-soft px-3 py-2 text-warning">There&apos;s no other active category in {getAudience(category.audience).label} to move them to. Deactivate this category instead.</p>
          )}
        </div>
      </Dialog>
    );
  }

  return (
    <ConfirmDialog
      open
      onClose={onClose}
      title="Delete category?"
      description={
        <>
          <strong className="text-ink">{categoryLabel(category)}</strong> will be removed. It has no products or sub-categories.
        </>
      }
      confirmLabel="Delete"
      onConfirm={() => void remove(category.id).then((r) => (r.ok ? toast.success("Category deleted") : toast.error(r.error)))}
    />
  );
}

/* ---------- Page ---------- */

export function CategoriesView() {
  const categories = useAdminStore((s) => s.categories);
  const status = useAdminStore((s) => s.catalogStatus);
  const loadCatalog = useAdminStore((s) => s.loadCatalog);
  const save = useAdminStore((s) => s.saveCategory);
  const move = useAdminStore((s) => s.moveCategory);
  const [tab, setTab] = useState<Audience>("women");
  const [query, setQuery] = useState("");
  const [statusFilter, setStatusFilter] = useState<StatusFilter>("all");
  const [form, setForm] = useState<{ category: AdminCategory | null; parent: string | null } | null>(null);
  const [deleting, setDeleting] = useState<AdminCategory | null>(null);

  const byId = useMemo(() => new Map(categories.map((c) => [c.id, c])), [categories]);
  const main = categories.find((c) => c.isMain && c.audience === tab);
  const info = getAudience(tab);
  const tree = categories.filter((c) => !c.isMain && c.audience === tab);
  const term = query.trim().toLowerCase();
  const matches = (c: AdminCategory) =>
    (!term || c.name.toLowerCase().includes(term) || c.slug.includes(term)) &&
    (statusFilter === "all" ||
      (statusFilter === "active" && c.live !== false) ||
      (statusFilter === "inactive" && c.live === false) ||
      (statusFilter === "hidden" && !c.visible) ||
      (statusFilter === "offline" && c.publicVisible === false));
  const filtering = Boolean(term) || statusFilter !== "all";
  const list = filtering ? tree.filter(matches) : tree;
  const siblingsOf = (c: AdminCategory) => tree.filter((x) => (x.parent ?? null) === (c.parent ?? null));
  const count = (a: Audience) => categories.filter((c) => !c.isMain && c.audience === a).length;
  const toggleActive = (c: AdminCategory, v: boolean) =>
    void save({ ...c, isActive: v }, false).then((r) => (r.ok ? toast.success(v ? `${c.name} is active` : `${c.name} deactivated`) : toast.error(r.error)));

  if ((status === "idle" || status === "loading") && !categories.length) {
    return (
      <>
        <PageHeader breadcrumbs={[{ label: "Categories" }]} title="Categories" />
        <div className="card">
          <TableSkeleton rows={6} />
        </div>
      </>
    );
  }
  if (status === "error" && !categories.length) {
    return (
      <>
        <PageHeader breadcrumbs={[{ label: "Categories" }]} title="Categories" />
        <div className="card">
          <LoadError message="We couldn't load the categories." onRetry={() => void loadCatalog(true)} />
        </div>
      </>
    );
  }

  return (
    <>
      <PageHeader
        breadcrumbs={[{ label: "Categories" }]}
        title="Categories"
        description="Organise each main category into sub-categories (up to three levels), choose what shoppers see, and set the product details each category asks for. The order here is the order shoppers see."
        actions={
          <button type="button" className="btn-primary btn-sm" onClick={() => setForm({ category: null, parent: null })}>
            <Plus size={16} aria-hidden /> Add sub-category
          </button>
        }
      />

      <Tabs<Audience>
        label="Main category"
        value={tab}
        onChange={(t) => {
          setTab(t);
          setQuery("");
        }}
        items={AUDIENCE_OPTIONS.map((a) => ({ value: a.value, label: a.label, count: count(a.value) }))}
        className="mb-5"
      />

      {/* Main category */}
      <section aria-label={`${info.label} main category`} className="card mb-5 flex flex-col gap-4 p-4 sm:flex-row sm:items-center">
        <div className="relative h-20 w-16 shrink-0 overflow-hidden rounded-lg bg-sand">
          <ProductImage src={main?.image || info.cardImage} alt="" fill sizes="64px" />
        </div>
        <div className="min-w-0 flex-1">
          <div className="flex flex-wrap items-center gap-2">
            <h2 className="text-base font-semibold">{info.title}</h2>
            {main ? statusBadges(main) : <Badge tone="warning">Not set up</Badge>}
          </div>
          <p className="mt-1 text-sm text-muted">
            {tree.length} sub-categor{tree.length === 1 ? "y" : "ies"} · {main?.totalProductCount ?? tree.reduce((n, c) => n + (c.productCount ?? 0), 0)} products
            {main && ` (${main.publishedProductCount ?? 0} published, ${main.draftProductCount ?? 0} draft)`}
            {main && ` · ${(main.attributes ?? []).length} attribute${(main.attributes ?? []).length === 1 ? "" : "s"} for every product`}
          </p>
          {info.showWhen === "has-products" && main && (
            <p className={cn("mt-1 text-xs", main.publicVisible ? "text-muted" : "text-warning")} role="status">
              {main.hiddenReason === "no-products"
                ? `${info.label} is currently hidden from the storefront because it has no published products. It appears automatically when the first one is published.`
                : main.publicVisible
                  ? `${info.label} is on the storefront with ${main.publicProductCount ?? 0} published product${main.publicProductCount === 1 ? "" : "s"}. Only sub-categories with published products are shown; it hides again if none are left.`
                  : `${info.label} is switched off, so it is hidden from the storefront.`}
            </p>
          )}
          {!main && <p className="mt-1 text-xs text-warning">Run the category migration (npm run db:migrate:categories) to manage this main category&apos;s settings.</p>}
        </div>
        <div className="flex flex-wrap items-center gap-2">
          {main && tab !== DEFAULT_AUDIENCE && (
            <Switch hideLabel label={`${info.label} active`} checked={main.isActive !== false} onChange={(v) => toggleActive(main, v)} />
          )}
          {main && (
            <button type="button" className="btn-outline btn-sm" onClick={() => setForm({ category: main, parent: null })}>
              <Settings2 size={15} aria-hidden /> Settings & attributes
            </button>
          )}
          <Link href={info.href} target="_blank" className="btn-ghost btn-sm">
            View in store ↗
          </Link>
        </div>
      </section>

      <div className="mb-4 flex flex-col gap-2 sm:flex-row">
        <SearchInput value={query} onChange={setQuery} placeholder={`Search ${info.label} categories…`} label="Search categories" className="sm:max-w-xs sm:flex-1" />
        <FilterSelect<StatusFilter>
          label="Status"
          value={statusFilter}
          onChange={setStatusFilter}
          className="sm:w-48"
          options={[
            { value: "all", label: "All statuses" },
            { value: "active", label: "Active" },
            { value: "inactive", label: "Inactive" },
            { value: "hidden", label: "Hidden from menus" },
            { value: "offline", label: "Not on the store" },
          ]}
        />
      </div>

      {list.length ? (
        <ul className="card divide-y divide-line">
          {list.map((c) => {
            const siblings = siblingsOf(c);
            const i = siblings.findIndex((x) => x.id === c.id);
            const depth = c.depth ?? 1;
            const n = c.totalProductCount ?? c.productCount ?? 0;
            const attrs = (c.attributes ?? []).length;
            return (
              <li key={c.id} className="flex flex-col gap-3 p-3 sm:flex-row sm:items-center" style={{ paddingLeft: filtering ? undefined : `${0.75 + (depth - 1) * 1.75}rem` }}>
                <div className="flex min-w-0 flex-1 items-center gap-3">
                  <div className={cn("relative h-14 w-11 shrink-0 overflow-hidden rounded-md bg-sand", c.live === false && "opacity-50")}>
                    {c.image && <ProductImage src={c.image} alt="" fill sizes="44px" unoptimized={c.image.startsWith("blob:")} />}
                  </div>
                  <div className="min-w-0">
                    <p className="truncate font-semibold">{filtering ? pathLabel(c, byId) : c.name}</p>
                    <p className="truncate text-xs text-muted">
                      /categories/{c.slug} · {n} product{n === 1 ? "" : "s"}
                      {n > 0 && ` (${c.publishedProductCount ?? 0} published, ${c.draftProductCount ?? 0} draft)`}
                      {attrs > 0 && ` · ${attrs} attribute${attrs === 1 ? "" : "s"}`}
                    </p>
                    <div className="mt-1 flex flex-wrap gap-1.5">{statusBadges(c)}</div>
                  </div>
                </div>
                <div className="flex items-center justify-end gap-1">
                  <Switch hideLabel label={`${c.name} active`} checked={c.isActive !== false} onChange={(v) => toggleActive(c, v)} className="mr-2" />
                  {!filtering && (
                    <>
                      <button type="button" className="icon-btn h-8 w-8 text-muted disabled:opacity-30" disabled={i <= 0} onClick={() => void move(c.id, -1).then((r) => !r.ok && toast.error(r.error))} aria-label={`Move ${c.name} up`}>
                        <ArrowUp size={15} />
                      </button>
                      <button type="button" className="icon-btn h-8 w-8 text-muted disabled:opacity-30" disabled={i === siblings.length - 1} onClick={() => void move(c.id, 1).then((r) => !r.ok && toast.error(r.error))} aria-label={`Move ${c.name} down`}>
                        <ArrowDown size={15} />
                      </button>
                    </>
                  )}
                  <button
                    type="button"
                    className="icon-btn h-8 w-8 text-muted disabled:opacity-30"
                    disabled={depth >= MAX_CATEGORY_DEPTH}
                    title={depth >= MAX_CATEGORY_DEPTH ? `Categories can be nested ${MAX_CATEGORY_DEPTH} levels deep` : undefined}
                    onClick={() => setForm({ category: null, parent: c.id })}
                    aria-label={`Add a sub-category under ${c.name}`}
                  >
                    <FolderPlus size={15} />
                  </button>
                  <button type="button" className="icon-btn h-8 w-8 text-muted" onClick={() => setForm({ category: c, parent: c.parent ?? null })} aria-label={`Edit ${c.name}`}>
                    <Pencil size={15} />
                  </button>
                  <button type="button" className="icon-btn h-8 w-8 text-muted hover:bg-danger-soft hover:text-danger" onClick={() => setDeleting(c)} aria-label={`Delete ${c.name}`}>
                    <Trash2 size={15} />
                  </button>
                </div>
              </li>
            );
          })}
        </ul>
      ) : (
        <div className="card py-14">
          {filtering ? (
            <TableEmpty icon={<FolderTree size={24} />} title="No matching categories" description="Try another search or status." />
          ) : (
            <TableEmpty
              icon={<FolderTree size={24} />}
              title="No sub-categories yet"
              description={`Add the first ${info.label} sub-category.`}
              action={
                <button type="button" className="btn-primary btn-sm" onClick={() => setForm({ category: null, parent: null })}>
                  <Plus size={15} aria-hidden /> Add sub-category
                </button>
              }
            />
          )}
        </div>
      )}

      <Dialog
        open={form !== null}
        onClose={() => setForm(null)}
        variant="right"
        size="xl"
        title={
          form?.category
            ? form.category.isMain
              ? `${form.category.name} settings`
              : `Edit ${form.category.name}`
            : form?.parent
              ? `Add under ${byId.get(form.parent)?.name ?? "category"}`
              : `Add ${info.label} sub-category`
        }
      >
        {form && <CategoryForm key={form.category?.id ?? `new-${form.parent ?? ""}`} category={form.category} audience={tab} parent={form.parent} onDone={() => setForm(null)} />}
      </Dialog>

      {deleting && <DeleteCategoryDialog key={deleting.id} category={byId.get(deleting.id) ?? deleting} onClose={() => setDeleting(null)} />}
    </>
  );
}
