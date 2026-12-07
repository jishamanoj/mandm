import { describe, expect, it } from "vitest";
import { AUDIENCES, countLabel, getAudience, isAudience } from "@/data/audiences";
import { categories, categoryFullName, getCategoriesByAudience, getCategory } from "@/data/categories";
import { getProductsByAudience } from "@/data/products";
import { searchCategories } from "./catalog";

describe("main categories", () => {
  it("lists Women, Men, Kids, Home & Living, then Others", () => {
    expect(AUDIENCES.map((a) => a.id)).toEqual(["women", "men", "kids", "home-living", "others"]);
    expect(getAudience("home-living")).toMatchObject({ label: "Home & Living", href: "/home-living", kind: "home" });
    expect(getAudience("others")).toMatchObject({ label: "Others", href: "/others", kind: "general" });
  });

  it("recognises every main category id and rejects others", () => {
    for (const a of AUDIENCES) expect(isAudience(a.id)).toBe(true);
    expect(isAudience("home")).toBe(false);
    expect(isAudience("")).toBe(false);
  });

  it("keeps the existing Women / Men / Kids sub-categories unchanged", () => {
    expect(getCategoriesByAudience("women")).toHaveLength(12);
    expect(getCategoriesByAudience("men")).toHaveLength(8);
    expect(getCategoriesByAudience("kids")).toHaveLength(8);
  });

  it("has the four Home & Living sub-categories in order", () => {
    expect(getCategoriesByAudience("home-living").map((c) => c.name)).toEqual([
      "Bedsheets",
      "Pillow Covers",
      "Cushion Covers",
      "Blankets",
    ]);
    expect(getCategory("home-bedsheets")?.audience).toBe("home-living");
  });

  it("uses unique category slugs across the store", () => {
    expect(new Set(categories.map((c) => c.slug)).size).toBe(categories.length);
  });

  it("names Home & Living sub-categories without a prefix", () => {
    expect(categoryFullName(getCategory("home-pillow-covers")!)).toBe("Pillow Covers");
    expect(categoryFullName(getCategory("men-shirts")!)).toBe("Men's Shirts");
  });

  it("names Others sub-categories without a prefix (not \"Kids' Shoes\")", () => {
    expect(categoryFullName({ audience: "others", name: "Shoes" })).toBe("Shoes");
    expect(categoryFullName({ audience: "others", name: "Electronics" })).toBe("Electronics");
    expect(categoryFullName({ audience: "kids", name: "Dresses" })).toBe("Kids' Dresses");
  });

  it("starts Home & Living with no invented products", () => {
    expect(getProductsByAudience("home-living")).toHaveLength(0);
  });

  it("counts clothing as styles and home products as products", () => {
    expect(countLabel(3, "women")).toBe("3 styles");
    expect(countLabel(1, "home-living")).toBe("1 product");
  });
});

describe("searchCategories", () => {
  it("finds a Home & Living sub-category by name, singular or plural", () => {
    expect(searchCategories("bedsheets", categories).map((c) => c.id)).toEqual(["home-bedsheets"]);
    expect(searchCategories("blanket", categories).map((c) => c.id)).toEqual(["home-blankets"]);
    expect(searchCategories("cushion cover", categories).map((c) => c.id)).toEqual(["home-cushion-covers"]);
  });

  it("finds all Home & Living sub-categories from the main category's keywords", () => {
    expect(searchCategories("bedding", categories).map((c) => c.audience)).toEqual(Array(4).fill("home-living"));
  });

  it("does not let 'men' match women's categories", () => {
    expect(searchCategories("men", categories, 50).every((c) => c.audience === "men")).toBe(true);
  });

  it("ignores empty and single-letter queries", () => {
    expect(searchCategories("", categories)).toEqual([]);
    expect(searchCategories("a", categories)).toEqual([]);
  });
});
