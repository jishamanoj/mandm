import { describe, expect, it } from "vitest";
import {
  attributeKeyFrom,
  carryOverValues,
  definitionProblems,
  filterMatchValues,
  formatAttributeValue,
  mergeAttributes,
  mergeVariantConfig,
  productSpecs,
  validateAttributeValues,
  type AttributeDefinition,
} from "./category-attributes";
import { listingQuery, listingSearch, parseListing, type ListingScope } from "./listing";
import { countActiveFilters } from "./catalog";

const def = (d: Partial<AttributeDefinition> & Pick<AttributeDefinition, "key" | "type">): AttributeDefinition => ({
  label: d.key,
  required: false,
  filterable: false,
  searchable: false,
  displayOrder: 0,
  options: [],
  ...d,
});

const brand = def({ key: "brand", label: "Brand", type: "text", required: true, displayOrder: 5 });
const material = def({ key: "material", label: "Material", type: "select", options: ["Leather", "Mesh"], displayOrder: 10 });
const ports = def({ key: "ports", label: "Ports", type: "multiselect", options: ["USB-C", "Bluetooth", "NFC"], displayOrder: 20 });
const warranty = def({ key: "warranty", label: "Warranty", type: "number", unit: "months", min: 0, max: 60, displayOrder: 30 });
const waterproof = def({ key: "waterproof", label: "Waterproof", type: "boolean", displayOrder: 40 });
const launched = def({ key: "launched", label: "Launched", type: "date", displayOrder: 50 });
const ALL = [brand, material, ports, warranty, waterproof, launched];

describe("inheritance", () => {
  it("merges ancestors first; a deeper category redefines a key", () => {
    const optionalBrand = { ...brand, required: false, displayOrder: 1 };
    const merged = mergeAttributes([[optionalBrand], [material], [brand, ports]]);
    expect(merged.map((d) => d.key)).toEqual(["brand", "material", "ports"]);
    expect(merged[0].required).toBe(true);
  });

  it("takes the nearest variant naming", () => {
    expect(mergeVariantConfig([{ sizeLabel: null, sizeOptions: [] }, { sizeLabel: "Shoe size", sizeOptions: ["UK 7"] }, { sizeLabel: null, sizeOptions: [] }])).toEqual({
      sizeLabel: "Shoe size",
      sizeOptions: ["UK 7"],
    });
    expect(mergeVariantConfig([undefined, null])).toEqual({ sizeLabel: null, sizeOptions: [] });
  });
});

describe("validating values", () => {
  it("normalises every type and drops empty values and unknown keys", () => {
    const { values, errors, unknown } = validateAttributeValues(ALL, {
      brand: "  Nike\u0007 ",
      material: "leather",
      ports: ["nfc", "USB-C", "nfc"],
      warranty: "12",
      waterproof: "false",
      launched: "2026-02-28",
      extra: "x",
    });
    expect(errors).toEqual({});
    expect(unknown).toEqual(["extra"]);
    expect(values).toEqual({ brand: "Nike", material: "Leather", ports: ["USB-C", "NFC"], warranty: 12, waterproof: false, launched: "2026-02-28" });
    expect(validateAttributeValues(ALL, { brand: "Nike", material: "", ports: [] }).values).toEqual({ brand: "Nike" });
  });

  it("reports wrong types, limits and choices", () => {
    const { errors } = validateAttributeValues(ALL, {
      brand: "x".repeat(301),
      material: "Plastic",
      ports: ["Telepathy"],
      warranty: 61,
      waterproof: "maybe",
      launched: "2026-02-30",
    });
    expect(Object.keys(errors).sort()).toEqual(["brand", "launched", "material", "ports", "warranty", "waterproof"]);
    expect(validateAttributeValues([warranty], { warranty: "abc" }).errors.warranty).toMatch(/number/);
    expect(validateAttributeValues([warranty], { warranty: { $gt: 1 } }).errors.warranty).toMatch(/number/);
  });

  it("enforces required attributes only when asked", () => {
    expect(validateAttributeValues(ALL, {}).errors).toEqual({ brand: "Brand is required." });
    expect(validateAttributeValues(ALL, { brand: "   " }, { requireAll: false }).errors).toEqual({});
  });
});

describe("showing values", () => {
  it("formats values and lists only filled, configured attributes in order", () => {
    expect(formatAttributeValue(warranty, 24)).toBe("24 months");
    expect(formatAttributeValue(waterproof, true)).toBe("Yes");
    expect(formatAttributeValue(ports, ["USB-C", "NFC"])).toBe("USB-C, NFC");
    expect(formatAttributeValue(launched, "2026-02-28")).toBe("28 Feb 2026");
    const specs = productSpecs([{ ...brand, searchable: true }, material, warranty], { warranty: 6, brand: "Sony", legacy: "kept but not shown", material: "" });
    expect(specs).toEqual([
      { key: "brand", label: "Brand", value: "Sony", searchable: true },
      { key: "warranty", label: "Warranty", value: "6 months" },
    ]);
    expect(productSpecs(ALL, null)).toEqual([]);
  });
});

describe("changing category", () => {
  it("keeps values the new category also has with the same meaning, and lists the rest", () => {
    const next = [brand, def({ key: "material", type: "select", options: ["Mesh"] }), def({ key: "warranty", type: "text" })];
    const { kept, dropped } = carryOverValues(next, { brand: "Nike", material: "Leather", warranty: 12, ports: ["NFC"] });
    expect(kept).toEqual({ brand: "Nike", warranty: "12" });
    expect(dropped.sort()).toEqual(["material", "ports"]);
  });
});

describe("definitions", () => {
  it("flags bad keys, duplicates, missing choices, commas and ranges", () => {
    expect(definitionProblems(ALL)).toEqual([]);
    const problems = definitionProblems([
      def({ key: "Bad Key", type: "text" }),
      def({ key: "dup", type: "text" }),
      def({ key: "dup", type: "text" }),
      def({ key: "pick", type: "select" }),
      def({ key: "twice", type: "select", options: ["A", "a"] }),
      def({ key: "comma", type: "select", options: ["A, B"] }),
      def({ key: "range", type: "number", min: 5, max: 1 }),
    ]);
    expect(problems).toHaveLength(6);
  });

  it("derives keys from labels", () => {
    expect(attributeKeyFrom("Warranty Period")).toBe("warranty_period");
    expect(attributeKeyFrom("3.5 mm jack")).toBe("mm_jack");
    expect(attributeKeyFrom("!!!")).toBe("attribute");
  });

  it("matches filter values as text, numbers and yes/no", () => {
    expect(filterMatchValues(["12", "true", "Nike"])).toEqual(["12", 12, "true", true, "Nike"]);
  });
});

describe("listing URLs with attribute filters", () => {
  const scope: ListingScope = { audience: "others", category: "shoes", defaultSort: "featured" };
  const parse = (qs: string) => parseListing(new URLSearchParams(qs), scope, []);

  it("reads attr_ parameters and writes them back in a stable order", () => {
    const state = parse("attr_material=Mesh&attr_brand=Nike,Puma&sizes=UK 7&utm_source=x&attr_Bad-Key=1");
    expect(state.filters.attributes).toEqual({ material: ["Mesh"], brand: ["Nike", "Puma"] });
    expect(state.filters.sizes).toEqual(["UK 7"]);
    expect(countActiveFilters(state.filters)).toBe(4);
    expect(listingSearch(state, scope, "utm_source=x&attr_old=1")).toBe("?utm_source=x&sizes=UK+7&attr_brand=Nike%2CPuma&attr_material=Mesh");
    expect(listingQuery(state, scope)).toContain("attr_brand=Nike%2CPuma");
  });

  it("drops attribute filters that are cleared", () => {
    const state = parse("attr_brand=Nike");
    const cleared = { ...state, filters: { ...state.filters, attributes: {} } };
    expect(listingSearch(cleared, scope, "attr_brand=Nike")).toBe("");
  });
});
