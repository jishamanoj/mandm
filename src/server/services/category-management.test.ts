import { MongoMemoryReplSet } from "mongodb-memory-server";
import { NextRequest, type NextResponse } from "next/server";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { POST as login } from "@/app/api/v1/admin/auth/login/route";
import { GET as listCats, POST as createCat } from "@/app/api/v1/admin/categories/route";
import { DELETE as deleteCat, PATCH as patchCat } from "@/app/api/v1/admin/categories/[id]/route";
import { GET as getAttrs, PUT as putAttrs } from "@/app/api/v1/admin/categories/[id]/attributes/route";
import { POST as moveCat } from "@/app/api/v1/admin/categories/[id]/move/route";
import { GET as listAdminProducts, POST as createProd } from "@/app/api/v1/admin/products/route";
import { GET as getProd, PUT as putProd } from "@/app/api/v1/admin/products/[id]/route";
import { GET as publicCategories } from "@/app/api/v1/categories/route";
import { GET as publicProducts } from "@/app/api/v1/products/route";
import { DEFAULT_ROLE_PERMISSIONS } from "@/server/auth/permissions";
import { hashPassword } from "@/server/auth/password";
import { migrateCategoryTree } from "@/server/catalog/category-migration";
import { resetEnvCache } from "@/server/config/env";
import { connectToDatabase, disconnectFromDatabase } from "@/server/db/connect";
import * as models from "@/server/models";
import { Admin, Cart, Category, InventoryMovement, Order, Product, Role, Wishlist } from "@/server/models";
import { productListQuery } from "@/server/validation/catalog";
import { addCartItem } from "./cart.service";
import { getProductDetail, listProducts, loadCatalogSnapshot } from "./catalog.service";
import { quoteCheckout } from "./checkout.service";
import { addToWishlist, getWishlist } from "./wishlist.service";

vi.mock("next/cache", () => ({ unstable_cache: (fn: unknown) => fn, revalidateTag: vi.fn() }));

const ORIGIN = "http://localhost:3000";
const PW = "Correct-horse-42";
const IMG = "https://images.unsplash.com/photo-1542291026-7eec264c27ff?ar=4:5";
let rs: MongoMemoryReplSet;
type Jar = Record<string, string>;
const jars: Record<string, Jar> = {};

function req(path: string, init: { method?: string; body?: unknown; as?: string } = {}) {
  const headers: Record<string, string> = { origin: ORIGIN };
  if (init.body !== undefined) headers["content-type"] = "application/json";
  const jar = jars[init.as ?? "owner"];
  if (jar) headers.cookie = Object.entries(jar).map(([k, v]) => `${k}=${v}`).join("; ");
  return new NextRequest(`${ORIGIN}${path}`, { method: init.method ?? "GET", headers, body: init.body === undefined ? undefined : JSON.stringify(init.body) });
}
const p = <T extends Record<string, string>>(params: T = {} as T) => ({ params: Promise.resolve(params) });
const json = async (res: Response) => (await res.json()) as { success: boolean; message: string; data: any; meta?: any; error?: { code: string; message: string; issues?: { path: string; message: string }[] } }; // eslint-disable-line @typescript-eslint/no-explicit-any
const q = (input: Record<string, unknown> = {}) => productListQuery.parse({ limit: "100", ...input });

const guest = (key: string) => ({ kind: "guest" as const, key, token: `t-${key}`, isNew: false, rateKey: key });

const shoe = (over: Record<string, unknown> = {}) => ({
  name: "Street Runner Sneaker",
  slug: "street-runner-sneaker",
  sku: "MM-SH-RUN",
  audience: "others",
  category: "shoes",
  images: [{ url: IMG }],
  pricePaise: 249900,
  mrpPaise: 299900,
  variants: [
    { size: "UK 7", color: { name: "Red", hex: "#B3121B" }, initialStock: 4 },
    { size: "UK 8", color: { name: "Red", hex: "#B3121B" }, initialStock: 0 },
  ],
  status: "active",
  attributes: { brand: "Nike", material: "mesh", sole_type: "Rubber", gender: "Unisex" },
  ...over,
});

const gadget = (over: Record<string, unknown> = {}) => ({
  name: "Wave Wireless Headphones",
  slug: "wave-wireless-headphones",
  sku: "MM-EL-WAVE",
  audience: "others",
  category: "electronics",
  images: [{ url: IMG }],
  pricePaise: 399900,
  mrpPaise: 499900,
  variants: [
    { size: "Standard", color: { name: "Black", hex: "#111111" }, initialStock: 6 },
    { size: "Pro", color: { name: "Black", hex: "#111111" }, initialStock: 2 },
  ],
  status: "active",
  attributes: { brand: "Sony", model_number: "WH-100", warranty_months: 12, connectivity: ["usb-c", "Bluetooth"], power: "40 h playback" },
  ...over,
});

async function createProduct(body: Record<string, unknown>) {
  const res = await createProd(req("/api/v1/admin/products", { method: "POST", body }), p());
  return { status: res.status, body: await json(res) };
}

const post = (body: Record<string, unknown>, as = "owner") => createCat(req("/api/v1/admin/categories", { method: "POST", body, as }), p());
const patch = (id: string, body: Record<string, unknown>, as = "owner") => patchCat(req(`/api/v1/admin/categories/${id}`, { method: "PATCH", body, as }), p({ id }));
const del = (id: string, reassignTo?: string) =>
  deleteCat(req(`/api/v1/admin/categories/${id}${reassignTo ? `?reassignTo=${reassignTo}` : ""}`, { method: "DELETE" }), p({ id }));

beforeAll(async () => {
  rs = await MongoMemoryReplSet.create({ replSet: { count: 1, storageEngine: "wiredTiger" } });
  vi.stubEnv("MONGODB_URI", rs.getUri());
  vi.stubEnv("MONGODB_DB_NAME", "mm-category-test");
  vi.stubEnv("JWT_ACCESS_SECRET", "a".repeat(48));
  vi.stubEnv("JWT_REFRESH_SECRET", "r".repeat(48));
  vi.stubEnv("GUEST_TOKEN_SECRET", "g".repeat(48));
  resetEnvCache();
  await connectToDatabase();
  for (const m of Object.values(models)) {
    await m.createCollection();
    await m.syncIndexes();
  }
  for (const [key, permissions] of Object.entries(DEFAULT_ROLE_PERMISSIONS)) await Role.create({ key, name: key, permissions: [...permissions] });
  for (const key of ["owner", "manager", "staff"] as const) {
    const role = await Role.findOne({ key });
    await Admin.create({ name: key, email: `${key}@t.in`, passwordHash: await hashPassword(PW), role: role!._id });
    const res = await login(req("/api/v1/admin/auth/login", { method: "POST", body: { identifier: `${key}@t.in`, password: PW }, as: "none" }), p());
    jars[key] = Object.fromEntries((res as NextResponse).cookies.getAll().map((c) => [c.name, c.value]));
  }
}, 240_000);

/** The pre-upgrade shape: sub-categories with no parent and no main-category documents. */
async function seedLegacy() {
  await Category.insertMany([
    { slug: "kurtis", audience: "women", name: "Kurtis", sortOrder: 0, image: { url: IMG } },
    { slug: "dresses", audience: "women", name: "Dresses", sortOrder: 1, visible: false },
    { slug: "men-shirts", audience: "men", name: "Shirts", sortOrder: 0 },
    { slug: "home-bedsheets", audience: "home-living", name: "Bedsheets", sortOrder: 0 },
  ]);
}

/** A product as the original catalogue import stored it: no attributes, legacy ID. */
async function legacyProduct() {
  const kurtis = await Category.findOne({ slug: "kurtis" });
  return Product.create({
    legacyId: "p001",
    slug: "old-cotton-kurti",
    name: "Old Cotton Kurti",
    sku: "MM-OLD-1",
    audience: "women",
    category: kurtis!._id,
    images: [{ url: IMG }],
    variants: [{ sku: "MM-OLD-1-M", size: "M", pricePaise: 99900, mrpPaise: 129900, stock: 5, reserved: 0 }],
    pricePaise: 99900,
    mrpPaise: 129900,
    fabric: "Cotton",
    status: "active",
    publishedAt: new Date(),
  });
}

beforeEach(async () => {
  await Promise.all([Product.deleteMany({}), Category.deleteMany({}), InventoryMovement.deleteMany({}), Cart.deleteMany({}), Wishlist.deleteMany({}), Order.deleteMany({})]);
  await seedLegacy();
  await migrateCategoryTree();
});

afterEach(() => vi.restoreAllMocks());

afterAll(async () => {
  await disconnectFromDatabase();
  await rs?.stop();
  vi.unstubAllEnvs();
  resetEnvCache();
});

/* ---------- Migration ---------- */

describe("category migration", () => {
  it("adds main categories, links existing sub-categories and adds Shoes and Electronics", async () => {
    const mains = await Category.find({ isMain: true }).lean();
    expect(mains.map((m) => m.slug).sort()).toEqual(["home-living", "kids", "men", "others", "women"]);
    const women = mains.find((m) => m.slug === "women")!;
    const others = mains.find((m) => m.slug === "others")!;
    const kurtis = await Category.findOne({ slug: "kurtis" }).lean();
    expect(String(kurtis!.parent)).toBe(String(women._id));
    // Nothing else about an existing category changes.
    expect(kurtis).toMatchObject({ name: "Kurtis", sortOrder: 0, image: { url: IMG } });
    expect((await Category.findOne({ slug: "dresses" }).lean())!.visible).toBe(false);
    const shoes = await Category.findOne({ slug: "shoes" }).lean();
    expect(String(shoes!.parent)).toBe(String(others._id));
    expect(shoes!.variantConfig?.sizeLabel).toBe("Shoe size");
    expect((await Category.findOne({ slug: "electronics" }).lean())!.attributes.map((a) => a.key)).toContain("warranty_months");
  });

  it("is idempotent and keeps IDs and admin edits", async () => {
    const before = await Category.find().sort({ slug: 1 }).lean();
    await Category.updateOne({ slug: "shoes" }, { $set: { name: "Footwear", attributes: [] } });
    const report = await migrateCategoryTree();
    expect(report).toMatchObject({ mainCreated: [], linked: 0, subCreated: [] });
    const after = await Category.find().sort({ slug: 1 }).lean();
    expect(after.map((c) => String(c._id))).toEqual(before.map((c) => String(c._id)));
    expect(await Category.countDocuments()).toBe(before.length);
    expect((await Category.findOne({ slug: "shoes" }).lean())!).toMatchObject({ name: "Footwear", attributes: [] });
  });

  it("never touches products and leaves a clashing slug alone", async () => {
    await Category.deleteMany({ isMain: true });
    await Category.deleteOne({ slug: "electronics" });
    await Category.create({ slug: "electronics", audience: "home-living", name: "Home electronics" });
    const product = await legacyProduct();
    const report = await migrateCategoryTree();
    expect(report.skipped.join(" ")).toContain("electronics");
    expect((await Category.findOne({ slug: "electronics" }).lean())!.audience).toBe("home-living");
    expect((await Product.findById(product._id).lean())!.updatedAt).toEqual(product.updatedAt);
  });
});

/* ---------- Admin category management ---------- */

describe("admin categories: tree", () => {
  it("lists main categories with their branches, attributes and counts", async () => {
    const { data } = await json(await listCats(req("/api/v1/admin/categories"), p()));
    const others = data.find((c: { slug: string }) => c.slug === "others");
    expect(others).toMatchObject({ isMain: true, depth: 0, childCount: 2, live: true });
    expect(data.find((c: { slug: string }) => c.slug === "shoes")).toMatchObject({ parent: null, depth: 1, audience: "others" });
    const shoes = data.find((c: { slug: string }) => c.slug === "shoes");
    expect(shoes.inheritedAttributes.map((a: { key: string }) => a.key)).toEqual(["brand"]);
    // Tree order: each main category is followed by its own sub-categories.
    const order = data.map((c: { slug: string }) => c.slug);
    expect(order.indexOf("others")).toBeLessThan(order.indexOf("shoes"));
    expect(order.indexOf("women")).toBeLessThan(order.indexOf("kurtis"));
  });

  it("creates sub-categories at any level up to the depth limit", async () => {
    expect((await post({ name: "Watches", slug: "watches", audience: "others", image: { url: IMG } })).status).toBe(201);
    const sneakers = await json(await post({ name: "Sneakers", slug: "sneakers", audience: "others", parent: "shoes", image: { url: IMG } }));
    expect(sneakers.data).toMatchObject({ parent: "shoes", depth: 2 });
    expect((await post({ name: "Running", slug: "running", audience: "others", parent: "sneakers", image: { url: IMG } })).status).toBe(201);
    const tooDeep = await post({ name: "Trail", slug: "trail", audience: "others", parent: "running", image: { url: IMG } });
    expect(tooDeep.status).toBe(400);
    expect((await json(tooDeep)).message).toMatch(/at most 3 levels/);
  });

  it("validates slugs and parent relationships", async () => {
    const dup = await post({ name: "Shoes again", slug: "shoes", audience: "others", image: { url: IMG } });
    expect(dup.status).toBe(409);
    expect((await post({ name: "Women", slug: "women", audience: "others", image: null })).status).toBe(409);
    expect((await post({ name: "Bad", slug: "bad-parent", audience: "women", parent: "shoes", image: null })).status).toBe(400);
    expect((await post({ name: "Bad", slug: "no-parent", audience: "others", parent: "missing", image: null })).status).toBe(400);
    expect((await post({ name: "Bad", slug: "Bad Slug!", audience: "others", image: null })).status).toBe(400);
  });

  it("moves a category within its main category but never into its own branch", async () => {
    await post({ name: "Sneakers", slug: "sneakers", audience: "others", parent: "shoes", image: { url: IMG } });
    const cycle = await patch("shoes", { parent: "sneakers" });
    expect(cycle.status).toBe(400);
    expect((await json(cycle)).message).toMatch(/under itself/);
    expect((await patch("shoes", { parent: "shoes" })).status).toBe(400);
    expect((await patch("sneakers", { parent: "kurtis" })).status).toBe(400); // another main category
    const moved = await json(await patch("sneakers", { parent: "electronics" }));
    expect(moved.data).toMatchObject({ parent: "electronics", depth: 2 });
    const top = await json(await patch("sneakers", { parent: null }));
    expect(top.data).toMatchObject({ parent: null, depth: 1 });
  });

  it("keeps main categories fixed in name and place, and Women always active", async () => {
    expect((await patch("others", { parent: "shoes" })).status).toBe(400);
    expect((await patch("others", { name: "Misc" })).status).toBe(400);
    expect((await patch("women", { isActive: false })).status).toBe(400);
    const res = await json(await patch("others", { description: "Everything else", seo: { title: "More", description: "More things" } }));
    expect(res.data).toMatchObject({ description: "Everything else", seo: { title: "More", description: "More things" } });
  });

  it("reorders among siblings only", async () => {
    const moved = await json(await moveCat(req("/api/v1/admin/categories/electronics/move", { method: "POST", body: { direction: -1 } }), p({ id: "electronics" })));
    const others = moved.data.filter((c: { audience: string; isMain: boolean }) => c.audience === "others" && !c.isMain).map((c: { slug: string }) => c.slug);
    expect(others).toEqual(["electronics", "shoes"]);
  });

  it("only owners and managers can change categories", async () => {
    expect((await listCats(req("/api/v1/admin/categories", { as: "staff" }), p())).status).toBe(200);
    expect((await post({ name: "Bags", slug: "bags", audience: "others", image: null }, "staff")).status).toBe(403);
    expect((await patch("shoes", { isActive: false }, "staff")).status).toBe(403);
    expect((await listCats(req("/api/v1/admin/categories", { as: "none" }), p())).status).toBe(401);
    expect((await post({ name: "Bags", slug: "bags", audience: "others", image: null }, "manager")).status).toBe(201);
  });
});

describe("admin categories: deleting safely", () => {
  it("refuses main categories and categories with sub-categories", async () => {
    expect((await del("others")).status).toBe(409);
    await post({ name: "Sneakers", slug: "sneakers", audience: "others", parent: "shoes", image: { url: IMG } });
    const res = await del("shoes");
    expect(res.status).toBe(409);
    expect((await json(res)).message).toMatch(/sub-categor/);
  });

  it("refuses while products use it, unless they are moved to another active category", async () => {
    await post({ name: "Sandals", slug: "sandals", audience: "others", image: { url: IMG } });
    const { body } = await createProduct(shoe({ category: "sandals", attributes: { brand: "Bata" } }));
    expect(body.success).toBe(true);
    expect((await del("sandals")).status).toBe(409);
    expect((await del("sandals", "kurtis")).status).toBe(400); // another main category
    await patch("electronics", { isActive: false });
    expect((await del("sandals", "electronics")).status).toBe(400); // inactive
    const ok = await json(await del("sandals", "shoes"));
    expect(ok.data).toMatchObject({ deleted: "sandals", reassigned: 1 });
    const moved = await Product.findOne({ slug: "street-runner-sneaker" }).lean();
    expect(String(moved!.category)).toBe(String((await Category.findOne({ slug: "shoes" }).lean())!._id));
    // Variants and stock come along untouched.
    expect(moved!.variants.map((v) => [v.size, v.stock])).toEqual([["UK 7", 4], ["UK 8", 0]]);
  });
});

describe("admin categories: attributes", () => {
  it("returns own, inherited and effective attributes", async () => {
    const { data } = await json(await getAttrs(req("/api/v1/admin/categories/shoes/attributes"), p({ id: "shoes" })));
    expect(data.inherited.map((a: { key: string }) => a.key)).toEqual(["brand"]);
    // Shoes redefines Brand as required; the effective list has it once.
    expect(data.effective.filter((a: { key: string }) => a.key === "brand")).toHaveLength(1);
    expect(data.effective.find((a: { key: string }) => a.key === "brand").required).toBe(true);
    expect(data.variantConfig.sizeOptions).toContain("UK 7");
  });

  it("saves valid definitions and rejects invalid ones", async () => {
    const put = (attributes: unknown[]) => putAttrs(req("/api/v1/admin/categories/watches/attributes", { method: "PUT", body: { attributes } }), p({ id: "watches" }));
    await post({ name: "Watches", slug: "watches", audience: "others", image: { url: IMG } });
    const good = await json(
      await put([
        { key: "strap", label: "Strap", type: "select", options: ["Leather", "Metal"], filterable: true, displayOrder: 10 },
        { key: "water_resistant", label: "Water resistant", type: "boolean", displayOrder: 20 },
        { key: "launched", label: "Launched", type: "date", displayOrder: 30 },
      ]),
    );
    // Inherited Brand (display order 5) leads, then the category's own in their order.
    expect(good.data.effective.map((a: { key: string }) => a.key)).toEqual(["brand", "strap", "water_resistant", "launched"]);
    expect((await put([{ key: "strap", label: "Strap", type: "select", options: [] }])).status).toBe(400);
    expect((await put([{ key: "a", label: "A", type: "text" }, { key: "a", label: "B", type: "text" }])).status).toBe(400);
    expect((await put([{ key: "Bad Key", label: "A", type: "text" }])).status).toBe(400);
    expect((await put([{ key: "size", label: "Size", type: "select", options: ["S, M"] }])).status).toBe(400);
    expect((await putAttrs(req("/api/v1/admin/categories/watches/attributes", { method: "PUT", body: { attributes: [] }, as: "staff" }), p({ id: "watches" }))).status).toBe(403);
  });
});

/* ---------- Products with category attributes ---------- */

describe("products: category attributes", () => {
  it("creates a shoe with size-specific stock and normalised attributes", async () => {
    const { status, body } = await createProduct(shoe({ attributes: { brand: " Nike ", material: "MESH", sole_type: "Rubber", unknown_key: "x" } }));
    expect(status).toBe(201);
    expect(body.data.attributes).toEqual({ brand: "Nike", material: "Mesh", sole_type: "Rubber" });
    expect(body.data.variants.map((v: { size: string; stock: number }) => [v.size, v.stock])).toEqual([["UK 7", 4], ["UK 8", 0]]);
    expect(body.data.sizeLabel).toBe("Shoe size");
  });

  it("requires required attributes to publish, not to save a draft", async () => {
    const missing = await createProduct(shoe({ attributes: { material: "Mesh" } }));
    expect(missing.status).toBe(400);
    expect(missing.body.error!.issues).toEqual([{ path: "attributes.brand", message: "Brand is required." }]);
    expect((await createProduct(shoe({ status: "draft", attributes: { material: "Mesh" } }))).status).toBe(201);
  });

  it("rejects values of the wrong type or outside the choices", async () => {
    expect((await createProduct(shoe({ attributes: { brand: "Nike", material: "Plastic" } }))).status).toBe(400);
    expect((await createProduct(gadget({ attributes: { ...gadget().attributes, warranty_months: "soon" } }))).status).toBe(400);
    expect((await createProduct(gadget({ attributes: { ...gadget().attributes, warranty_months: 500 } }))).status).toBe(400);
    expect((await createProduct(gadget({ attributes: { ...gadget().attributes, connectivity: ["Telepathy"] } }))).status).toBe(400);
  });

  it("creates an electronics product with model variants and shows its specs", async () => {
    const { status, body } = await createProduct(gadget());
    expect(status).toBe(201);
    expect(body.data.attributes).toMatchObject({ warranty_months: 12, connectivity: ["Bluetooth", "USB-C"] });
    const { product } = await getProductDetail("wave-wireless-headphones");
    expect(product.sizeLabel).toBe("Model / configuration");
    expect(product.specs).toEqual(
      expect.arrayContaining([
        { key: "brand", label: "Brand", value: "Sony", searchable: true },
        { key: "warranty_months", label: "Warranty period", value: "12 months" },
        { key: "connectivity", label: "Connectivity", value: "Bluetooth, USB-C" },
      ]),
    );
    // Empty attributes aren't shown.
    expect(product.specs!.some((s) => s.key === "technical_specs")).toBe(false);
  });

  it("checks values against the new category when a product moves, and keeps shared details", async () => {
    const { body } = await createProduct(shoe());
    const id = body.data.id;
    const bad = await putProd(req(`/api/v1/admin/products/${id}`, { method: "PUT", body: shoe({ category: "electronics", attributes: { brand: "Nike" } }) }), p({ id }));
    expect(bad.status).toBe(400); // electronics needs a model number
    const ok = await json(
      await putProd(req(`/api/v1/admin/products/${id}`, { method: "PUT", body: shoe({ category: "electronics", attributes: { brand: "Nike", model_number: "X1", sole_type: "Rubber" } }) }), p({ id })),
    );
    expect(ok.data.categoryId).toBe("electronics");
    expect(ok.data.attributes).toEqual({ brand: "Nike", model_number: "X1" });
    expect(ok.data.name).toBe("Street Runner Sneaker");
  });

  it("can't place a product in an inactive category, but one already there can still be edited", async () => {
    const { body } = await createProduct(shoe());
    await patch("shoes", { isActive: false });
    expect((await createProduct(shoe({ slug: "second-shoe", sku: "MM-SH-2" }))).status).toBe(400);
    const id = body.data.id;
    const edit = await putProd(req(`/api/v1/admin/products/${id}`, { method: "PUT", body: shoe({ name: "Street Runner Sneaker v2" }) }), p({ id }));
    expect(edit.status).toBe(200);
    await patch("others", { isActive: false });
    // A category whose main category is off counts as inactive too.
    expect((await createProduct(gadget())).status).toBe(400);
  });

  it("keeps existing products working without any attributes", async () => {
    const old = await legacyProduct();
    // Older stored attribute values (plain text maps) still read fine.
    await Product.updateOne({ _id: old._id }, { $set: { "attributes.legacy_note": "kept" } });
    const { data } = await json(await getProd(req("/api/v1/admin/products/p001"), p({ id: "p001" })));
    expect(data).toMatchObject({ id: "p001", categoryId: "kurtis", fabric: "Cotton" });
    // An update from an older admin tab (no attributes field) keeps saved values.
    const body = {
      name: "Old Cotton Kurti",
      slug: "old-cotton-kurti",
      sku: "MM-OLD-1",
      audience: "women",
      category: "kurtis",
      images: [{ url: IMG }],
      pricePaise: 99900,
      mrpPaise: 129900,
      variants: [{ size: "M", color: null }],
      status: "active",
    };
    expect((await putProd(req("/api/v1/admin/products/p001", { method: "PUT", body }), p({ id: "p001" }))).status).toBe(200);
    const saved = await Product.findById(old._id).lean();
    expect((saved!.attributes as unknown as Record<string, unknown>).legacy_note).toBe("kept");
    expect(saved!.variants[0]).toMatchObject({ sku: "MM-OLD-1-M", stock: 5 });
    const { product } = await getProductDetail("p001");
    expect(product.specs).toBeUndefined();
    expect(product.sizeLabel).toBeUndefined();
  });

  it("lists a category's products with those of its sub-categories in the admin", async () => {
    await post({ name: "Sneakers", slug: "sneakers", audience: "others", parent: "shoes", image: { url: IMG } });
    await createProduct(shoe({ category: "sneakers" }));
    const res = await json(await listAdminProducts(req("/api/v1/admin/products?category=shoes"), p()));
    expect(res.data.map((x: { slug: string }) => x.slug)).toEqual(["street-runner-sneaker"]);
  });
});

/* ---------- Storefront ---------- */

describe("storefront: categories", () => {
  it("lists Others' sub-categories in the snapshot, menus and public API", async () => {
    await post({ name: "Sneakers", slug: "sneakers", audience: "others", parent: "shoes", image: { url: IMG } });
    // Others only shows populated branches (see category-visibility.test.ts).
    await createProduct(shoe({ category: "sneakers" }));
    const snap = await loadCatalogSnapshot();
    expect(snap.categories.find((c) => (c.id as string) === "shoes")).toMatchObject({ audience: "others", parent: null, depth: 1 });
    expect(snap.categories.find((c) => (c.id as string) === "sneakers")).toMatchObject({ parent: "shoes", depth: 2 });
    // Main-category documents are never listed as sub-categories; hidden ones stay out as before.
    expect(snap.categories.some((c) => c.id === ("others" as never) || c.id === "dresses")).toBe(false);
    const api = await json(await publicCategories(req("/api/v1/categories?audience=others&parent=shoes", { as: "none" }), p()));
    expect(api.data.map((c: { id: string }) => c.id)).toEqual(["sneakers"]);
  });

  it("hides an inactive category, its branch and its products everywhere, and restores them", async () => {
    await post({ name: "Sneakers", slug: "sneakers", audience: "others", parent: "shoes", image: { url: IMG } });
    await createProduct(shoe({ category: "sneakers" }));
    await createProduct(gadget());
    const visible = async () => (await listProducts(q({ audience: "others" }))).items.map((x) => x.slug).sort();
    expect(await visible()).toEqual(["street-runner-sneaker", "wave-wireless-headphones"]);

    await patch("shoes", { isActive: false });
    expect(await visible()).toEqual(["wave-wireless-headphones"]);
    expect((await listProducts(q({ category: "sneakers" }))).items).toHaveLength(0);
    const snap = await loadCatalogSnapshot();
    expect(snap.categories.map((c) => c.id)).not.toContain("sneakers");
    expect(snap.products.map((x) => x.slug)).not.toContain("street-runner-sneaker");
    await expect(getProductDetail("street-runner-sneaker")).rejects.toMatchObject({ status: 404 });
    // The product itself is untouched.
    expect((await Product.findOne({ slug: "street-runner-sneaker" }).lean())!.status).toBe("active");

    await patch("shoes", { isActive: true });
    expect(await visible()).toEqual(["street-runner-sneaker", "wave-wireless-headphones"]);
  });

  it("switching off a main category hides the whole collection", async () => {
    await createProduct(gadget());
    await patch("others", { isActive: false });
    const snap = await loadCatalogSnapshot();
    expect(snap.inactiveAudiences).toEqual(["others"]);
    expect(snap.categories.some((c) => c.audience === "others")).toBe(false);
    expect((await listProducts(q({}))).items.some((x) => x.audienceCategory === "others")).toBe(false);
  });

  it("stops selling products of an inactive category in the bag, wishlist and checkout", async () => {
    const { body } = await createProduct(shoe());
    const id = body.data.id;
    const shopper = guest("g-1");
    await addCartItem(shopper, { productId: id, size: "UK 7", color: "Red", quantity: 1 });
    await addToWishlist(shopper, id);
    await patch("shoes", { isActive: false });
    await expect(addCartItem(shopper, { productId: id, size: "UK 7", color: "Red", quantity: 1 })).rejects.toMatchObject({ status: 404 });
    expect((await getWishlist(shopper)).items).toHaveLength(0);
    const quote = await quoteCheckout(shopper, { source: { type: "buy-now", item: { productId: id, size: "UK 7", color: "Red", quantity: 1 } }, couponCode: null });
    expect(quote.canPlaceOrder).toBe(false);
    expect(quote.issues[0].code).toBe("unavailable");
    const bag = await quoteCheckout(shopper, { source: { type: "cart" }, couponCode: null });
    expect(bag.canPlaceOrder).toBe(false);
    // Reactivated: on sale again.
    await patch("shoes", { isActive: true });
    const again = await quoteCheckout(shopper, { source: { type: "buy-now", item: { productId: id, size: "UK 7", color: "Red", quantity: 1 } }, couponCode: null });
    expect(again.canPlaceOrder).toBe(true);
  });
});

describe("storefront: listing filters", () => {
  beforeEach(async () => {
    await post({ name: "Sneakers", slug: "sneakers", audience: "others", parent: "shoes", image: { url: IMG } });
    await createProduct(shoe());
    await createProduct(shoe({ name: "Canvas Low", slug: "canvas-low", sku: "MM-SH-CAN", category: "sneakers", attributes: { brand: "Puma", material: "Canvas" } }));
    await createProduct(gadget());
  });

  it("lists a category's products with its sub-categories'", async () => {
    expect((await listProducts(q({ category: "shoes" }))).items.map((x) => x.slug).sort()).toEqual(["canvas-low", "street-runner-sneaker"]);
    expect((await listProducts(q({ category: "sneakers" }))).items.map((x) => x.slug)).toEqual(["canvas-low"]);
  });

  it("filters by category attributes and offers them as facets", async () => {
    const res = await json(await publicProducts(req("/api/v1/products?category=shoes&attr_brand=Puma&facets=true", { as: "none" }), p()));
    expect(res.data.map((x: { slug: string }) => x.slug)).toEqual(["canvas-low"]);
    const facets = res.meta.filters.available.attributes;
    const brand = facets.find((f: { key: string }) => f.key === "brand");
    // Options come from the category, not narrowed by the attribute filter itself.
    expect(brand.options.map((o: { value: string }) => o.value).sort()).toEqual(["Nike", "Puma"]);
    expect(facets.find((f: { key: string }) => f.key === "material").options.map((o: { value: string }) => o.value)).toEqual(["Canvas", "Mesh"]);
    // Electronics attributes aren't offered on the Shoes page.
    expect(facets.some((f: { key: string }) => f.key === "connectivity")).toBe(false);
  });

  it("filters numbers and multiple-choice values, and Others offers both ranges' filters", async () => {
    expect((await listProducts(q({ attr_warranty_months: "12" }))).items.map((x) => x.slug)).toEqual(["wave-wireless-headphones"]);
    expect((await listProducts(q({ attr_connectivity: "Bluetooth" }))).items.map((x) => x.slug)).toEqual(["wave-wireless-headphones"]);
    const { facets } = await listProducts(q({ audience: "others", facets: "true" }));
    expect(facets!.attributes!.map((f) => f.key)).toEqual(expect.arrayContaining(["brand", "material", "warranty_months", "connectivity"]));
    expect(facets!.attributes!.find((f) => f.key === "warranty_months")!.options[0]).toMatchObject({ value: "12", label: "12 months" });
  });

  it("filters by shoe size using only sizes in stock", async () => {
    expect((await listProducts(q({ sizes: "UK 7" }))).items.map((x) => x.slug).sort()).toEqual(["canvas-low", "street-runner-sneaker"]);
    expect((await listProducts(q({ sizes: "UK 8" }))).items).toHaveLength(0); // no stock in UK 8
    const { facets } = await listProducts(q({ category: "shoes", facets: "true" }));
    expect(facets!.sizes).toEqual(["UK 7"]);
  });

  it("searches searchable attributes and paginates", async () => {
    expect((await listProducts(q({ search: "puma" }))).items.map((x) => x.slug)).toEqual(["canvas-low"]);
    // Model numbers are searchable: "wh-100" matches "WH-100" word by word.
    expect((await listProducts(q({ search: "wh-100" }))).items.map((x) => x.slug)).toEqual(["wave-wireless-headphones"]);
    expect((await listProducts(q({ search: "xyz-100" }))).items).toHaveLength(0);
    expect((await listProducts(q({ search: "sony" }))).items.map((x) => x.slug)).toEqual(["wave-wireless-headphones"]);
    const page = await listProducts(productListQuery.parse({ audience: "others", limit: "2", page: "2" }));
    expect(page.meta).toMatchObject({ total: 3, page: 2 });
    expect(page.items).toHaveLength(1);
  });

  it("rejects malformed attribute filters", () => {
    expect(productListQuery.safeParse({ "attr_Bad-Key": "x" }).success).toBe(false);
    expect(productListQuery.safeParse({ "attr_$where": "x" }).success).toBe(false);
    const parsed = productListQuery.parse({ attr_brand: "Nike,Puma" });
    expect(parsed.attrs).toEqual({ brand: ["Nike", "Puma"] });
  });
});
