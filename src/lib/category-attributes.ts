/**
 * Category-specific product attributes: the definitions an admin configures on a category, how a
 * category inherits them from its ancestors, and how a product's values are checked and shown.
 *
 * Client-safe and dependency-free: the server uses it as the authoritative validator, and the
 * admin product form uses the same rules to render fields and flag mistakes before saving.
 */

export const ATTRIBUTE_TYPES = ["text", "number", "select", "multiselect", "boolean", "date"] as const;
export type AttributeType = (typeof ATTRIBUTE_TYPES)[number];

export const ATTRIBUTE_TYPE_LABELS: Record<AttributeType, string> = {
  text: "Text",
  number: "Number",
  select: "Single choice",
  multiselect: "Multiple choice",
  boolean: "Yes / No",
  date: "Date",
};

/** Lower-case key used in the database and in filter URLs (attr_brand=…). Never contains "." or "$". */
export const ATTRIBUTE_KEY_RE = /^[a-z][a-z0-9_]{0,39}$/;

/** Deepest sub-category level below a main category (Others → Shoes → Sneakers → Running). */
export const MAX_CATEGORY_DEPTH = 3;
export const MAX_ATTRIBUTES_PER_CATEGORY = 40;
export const MAX_ATTRIBUTE_OPTIONS = 100;
/** Longest text value when a definition doesn't set its own limit. */
export const DEFAULT_TEXT_MAX = 300;
export const TEXT_MAX_LIMIT = 2000;

export interface AttributeDefinition {
  key: string;
  label: string;
  type: AttributeType;
  required: boolean;
  /** Offered as a storefront filter on listings that include this category. */
  filterable: boolean;
  /** Matched by the storefront's search box. */
  searchable: boolean;
  displayOrder: number;
  /** Choices for select / multiselect. */
  options: string[];
  /** Shown after number values: "months", "mAh". */
  unit?: string | null;
  helpText?: string | null;
  /** Number range. */
  min?: number | null;
  max?: number | null;
  /** Text length limit. */
  maxLength?: number | null;
}

/**
 * How a category names and pre-fills the product's purchasable variants. The variant `size` slot
 * holds clothing sizes, shoe sizes or an electronics model/configuration, so stock, cart, checkout
 * and reservations keep using the one existing inventory system.
 */
export interface VariantConfig {
  /** "Shoe size (UK)", "Model / configuration". Null → "Size". */
  sizeLabel: string | null;
  /** Quick-pick choices in the admin form. Empty → the main category's defaults. */
  sizeOptions: string[];
}

export const EMPTY_VARIANT_CONFIG: VariantConfig = { sizeLabel: null, sizeOptions: [] };

export type AttributeValue = string | number | boolean | string[];
export type AttributeValues = Record<string, AttributeValue>;

/** A product's attribute as the storefront shows it: only filled, still-configured attributes. */
export interface ProductSpec {
  key: string;
  label: string;
  value: string;
  /** Set when the attribute is searchable, so the storefront's quick search matches it too. */
  searchable?: true;
}

/**
 * Definitions a category ends up with: its ancestors' (main category first) and its own. A deeper
 * category may redefine a key it inherits, which replaces the inherited definition.
 */
export function mergeAttributes(chain: readonly (readonly AttributeDefinition[] | null | undefined)[]): AttributeDefinition[] {
  const byKey = new Map<string, AttributeDefinition>();
  for (const level of chain) for (const def of level ?? []) byKey.set(def.key, def);
  return [...byKey.values()].sort((a, b) => a.displayOrder - b.displayOrder || a.label.localeCompare(b.label));
}

/** The nearest category in the chain (deepest first) that names its variants decides. */
export function mergeVariantConfig(chain: readonly (Partial<VariantConfig> | null | undefined)[]): VariantConfig {
  let sizeLabel: string | null = null;
  let sizeOptions: string[] = [];
  for (const level of chain) {
    if (level?.sizeLabel) sizeLabel = level.sizeLabel;
    if (level?.sizeOptions?.length) sizeOptions = [...level.sizeOptions];
  }
  return { sizeLabel, sizeOptions };
}

const CONTROL_CHARS = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g;
const cleanText = (v: string) => v.replace(CONTROL_CHARS, "").trim();
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

function isRealDate(v: string) {
  if (!DATE_RE.test(v)) return false;
  const d = new Date(`${v}T00:00:00Z`);
  return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === v;
}

const isEmpty = (v: unknown) =>
  v === undefined || v === null || (typeof v === "string" && cleanText(v) === "") || (Array.isArray(v) && v.length === 0);

/** Match a submitted choice to a configured option, ignoring case and spacing. */
function matchOption(def: AttributeDefinition, raw: unknown): string | undefined {
  if (typeof raw !== "string") return undefined;
  const wanted = cleanText(raw).toLowerCase();
  return def.options.find((o) => o.toLowerCase() === wanted);
}

/** One value → its stored form, or an error message. */
export function normalizeAttributeValue(def: AttributeDefinition, raw: unknown): { value: AttributeValue } | { error: string } {
  switch (def.type) {
    case "text": {
      if (typeof raw !== "string" && typeof raw !== "number") return { error: `${def.label} must be text.` };
      const text = cleanText(String(raw));
      const max = Math.min(def.maxLength ?? DEFAULT_TEXT_MAX, TEXT_MAX_LIMIT);
      if (text.length > max) return { error: `${def.label} can be at most ${max} characters.` };
      return { value: text };
    }
    case "number": {
      const n = typeof raw === "number" ? raw : typeof raw === "string" && raw.trim() !== "" ? Number(raw.trim()) : NaN;
      if (!Number.isFinite(n)) return { error: `${def.label} must be a number.` };
      if (def.min != null && n < def.min) return { error: `${def.label} must be at least ${def.min}.` };
      if (def.max != null && n > def.max) return { error: `${def.label} must be at most ${def.max}.` };
      return { value: n };
    }
    case "select": {
      const option = matchOption(def, raw);
      return option === undefined ? { error: `Choose a valid ${def.label.toLowerCase()}.` } : { value: option };
    }
    case "multiselect": {
      const list = Array.isArray(raw) ? raw : typeof raw === "string" ? [raw] : null;
      if (!list) return { error: `${def.label} must be a list of choices.` };
      const picked: string[] = [];
      for (const item of list) {
        const option = matchOption(def, item);
        if (option === undefined) return { error: `"${String(item).slice(0, 40)}" isn't a ${def.label.toLowerCase()} choice.` };
        if (!picked.includes(option)) picked.push(option);
      }
      // Keep the configured order so the storefront reads the same everywhere.
      return { value: def.options.filter((o) => picked.includes(o)) };
    }
    case "boolean": {
      if (typeof raw === "boolean") return { value: raw };
      if (raw === "true") return { value: true };
      if (raw === "false") return { value: false };
      return { error: `${def.label} must be yes or no.` };
    }
    case "date": {
      if (typeof raw !== "string" || !isRealDate(raw.trim())) return { error: `${def.label} must be a date (YYYY-MM-DD).` };
      return { value: raw.trim() };
    }
  }
}

export interface AttributeCheck {
  /** Values to store, keyed by attribute key. Empty values and unknown keys are left out. */
  values: AttributeValues;
  /** Problems by attribute key. */
  errors: Record<string, string>;
  /** Submitted keys this category doesn't define (dropped, never stored). */
  unknown: string[];
}

/**
 * Check a product's attribute values against its category's definitions. `requireAll` enforces
 * required attributes (the server does so when a product is published).
 */
export function validateAttributeValues(
  defs: readonly AttributeDefinition[],
  input: Readonly<Record<string, unknown>> | null | undefined,
  { requireAll = true }: { requireAll?: boolean } = {},
): AttributeCheck {
  const values: AttributeValues = {};
  const errors: Record<string, string> = {};
  const known = new Set(defs.map((d) => d.key));
  const unknown = Object.keys(input ?? {}).filter((k) => !known.has(k));
  for (const def of defs) {
    const raw = input?.[def.key];
    if (isEmpty(raw)) {
      if (def.required && requireAll) errors[def.key] = `${def.label} is required.`;
      continue;
    }
    const result = normalizeAttributeValue(def, raw);
    if ("error" in result) errors[def.key] = result.error;
    else if (!isEmpty(result.value)) values[def.key] = result.value;
    else if (def.required && requireAll) errors[def.key] = `${def.label} is required.`;
  }
  return { values, errors, unknown };
}

/** A stored value as shoppers read it: "12 months", "Bluetooth, USB-C", "Yes". */
export function formatAttributeValue(def: AttributeDefinition, value: unknown): string {
  if (isEmpty(value)) return "";
  switch (def.type) {
    case "boolean":
      return value === true || value === "true" ? "Yes" : value === false || value === "false" ? "No" : "";
    case "multiselect":
      return (Array.isArray(value) ? value : [value]).map(String).join(", ");
    case "number":
      return def.unit ? `${value} ${def.unit}` : String(value);
    case "date": {
      const s = String(value);
      if (!isRealDate(s)) return s;
      return new Date(`${s}T00:00:00Z`).toLocaleDateString("en-IN", { day: "numeric", month: "short", year: "numeric", timeZone: "UTC" });
    }
    default:
      return String(value);
  }
}

/** Display list for a product: configured attributes with a value, in display order. */
export function productSpecs(defs: readonly AttributeDefinition[], values: Readonly<Record<string, unknown>> | null | undefined): ProductSpec[] {
  if (!values) return [];
  return defs.flatMap((def) => {
    const value = formatAttributeValue(def, values[def.key]);
    return value ? [{ key: def.key, label: def.label, value, ...(def.searchable && { searchable: true as const }) }] : [];
  });
}

/**
 * Moving a product to another category: values whose attribute exists in the new category with
 * the same type carry over (choices only if still offered); the rest would be discarded.
 */
export function carryOverValues(
  next: readonly AttributeDefinition[],
  values: Readonly<AttributeValues>,
): { kept: AttributeValues; dropped: string[] } {
  const kept: AttributeValues = {};
  const dropped: string[] = [];
  for (const [key, value] of Object.entries(values)) {
    if (isEmpty(value)) continue;
    const def = next.find((d) => d.key === key);
    const result = def ? normalizeAttributeValue(def, value) : null;
    if (result && "value" in result && !isEmpty(result.value)) kept[key] = result.value;
    else dropped.push(key);
  }
  return { kept, dropped };
}

/** Problems with a set of definitions an admin wants to save (beyond per-field shape checks). */
export function definitionProblems(defs: readonly AttributeDefinition[]): string[] {
  const problems: string[] = [];
  const keys = new Set<string>();
  for (const d of defs) {
    if (!ATTRIBUTE_KEY_RE.test(d.key)) problems.push(`"${d.key}" isn't a valid key: use lower-case letters, numbers and underscores, starting with a letter.`);
    if (keys.has(d.key)) problems.push(`The key "${d.key}" is used twice.`);
    keys.add(d.key);
    if ((d.type === "select" || d.type === "multiselect") && d.options.length === 0) problems.push(`${d.label} needs at least one choice.`);
    const lower = d.options.map((o) => o.toLowerCase());
    if (new Set(lower).size !== lower.length) problems.push(`${d.label} has the same choice twice.`);
    if (d.options.some((o) => o.includes(","))) problems.push(`${d.label}: choices can't contain commas.`);
    if (d.min != null && d.max != null && d.min > d.max) problems.push(`${d.label}: the minimum is above the maximum.`);
  }
  return problems;
}

/** "Warranty Period" → "warranty_period". */
export function attributeKeyFrom(label: string) {
  const key = label
    .toLowerCase()
    .normalize("NFKD")
    .replace(/[^a-z0-9]+/g, "_")
    .replace(/^_+|_+$/g, "")
    .replace(/^[^a-z]+/, "")
    .slice(0, 40);
  return key || "attribute";
}

/** Values a listing filter compares against: the text plus its number / yes-no reading. */
export function filterMatchValues(values: readonly string[]): (string | number | boolean)[] {
  const out: (string | number | boolean)[] = [];
  for (const v of values) {
    out.push(v);
    if (v === "true") out.push(true);
    else if (v === "false") out.push(false);
    else if (/^-?\d+(\.\d+)?$/.test(v)) out.push(Number(v));
  }
  return out;
}
