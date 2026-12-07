import { MongoMemoryReplSet } from "mongodb-memory-server";
import { revalidateTag } from "next/cache";
import { NextRequest, type NextResponse } from "next/server";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { POST as login } from "@/app/api/v1/admin/auth/login/route";
import { GET as listCats, POST as createCat } from "@/app/api/v1/admin/categories/route";
import { PATCH as patchCat } from "@/app/api/v1/admin/categories/[id]/route";
import { POST as createProd } from "@/app/api/v1/admin/products/route";
import { DELETE as deleteProd, PUT as putProd } from "@/app/api/v1/admin/products/[id]/route";
import { POST as bulkProds } from "@/app/api/v1/admin/products/bulk/route";
import { GET as publicCategories } from "@/app/api/v1/categories/route";
import { GET as publicCategory } from "@/app/api/v1/categories/[slug]/route";
import sitemap from "@/app/sitemap";
import { createCatalog } from "@/lib/catalog-query";
import { DEFAULT_ROLE_PERMISSIONS } from "@/server/auth/permissions";
import { hashPassword } from "@/server/auth/password";
import { migrateCategoryTree } from "@/server/catalog/category-migration";
import { resetEnvCache } from "@/server/config/env";
import { connectToDatabase, disconnectFromDatabase } from "@/server/db/connect";
import * as models from "@/server/models";
import { Admin, Category, InventoryMovement, Product, Role } from "@/server/models";
import { loadCatalogSnapshot } from "./catalog.service";

vi.mock("next/cache", () => ({ unstable_cache: (fn: unknown) => fn, revalidateTag: vi.fn() }));
// Deleting a product would otherwise ask Cloudinary to remove its images.
vi.mock("@/server/services/media.service", async (orig) => ({ ...(await orig<object>()), cleanupImages: vi.fn(async () => undefined) }));

const ORIGIN = "http://localhost:3000";
const PW = "Correct-horse-42";
const IMG = "https://images.unsplash.com/photo-1542291026-7eec264c27ff?ar=4:5";
let rs: MongoMemoryReplSet;
const jars: Record<string, Record<string, string>> = {};

function req(path: string, init: { method?: string; body?: unknown; as?: string } = {}) {
  const headers: Record<string, string> = { origin: ORIGIN };
  if (init.body !== undefined) headers["content-type"] = "application/json";
  const jar = jars[init.as ?? "owner"];
  if (jar) headers.cookie = Object.entries(jar).map(([k, v]) => `${k}=${v}`).join("; ");
  return new NextRequest(`${ORIGIN}${path}`, { method: init.method ?? "GET", headers, body: init.body === undefined ? undefined : JSON.stringify(init.body) });
}
const p = <T extends Record<string, string>>(params: T = {} as T) => ({ params: Promise.resolve(params) });
const json = async (res: Response) => (await res.json()) as { success: boolean; message: string; data: any }; // eslint-disable-line @typescript-eslint/no-explicit-any

let seq = 0;
const product = (over: Record<string, unknown> = {}) => {
  seq += 1;
  return {
    name: `Others Product ${seq}`,
    slug: `others-product-${seq}`,
    sku: `MM-OT-${seq}`,
    audience: "others",
    category: "shoes",
    images: [{ url: IMG }],
    pricePaise: 249900,
    mrpPaise: 299900,
    variants: [{ size: "UK 7", color: null, initialStock: 3 }],
    status: "active",
    attributes: { brand: "Nike", model_number: "X-1" },
    ...over,
  };
};

async function create(over: Record<string, unknown> = {}) {
  const res = await createProd(req("/api/v1/admin/products", { method: "POST", body: product(over) }), p());
  const body = await json(res);
  expect(res.status, body.message).toBe(201);
  return body.data as { id: string; slug: string };
}
const update = async (id: string, over: Record<string, unknown>) => {
  const current = await Product.findById(id).lean();
  const body = {
    ...product({ name: current!.name, slug: current!.slug, sku: current!.sku }),
    variants: [{ size: "UK 7", color: null }],
    ...over,
  };
  const res = await putProd(req(`/api/v1/admin/products/${id}`, { method: "PUT", body }), p({ id }));
  expect(res.status, (await json(res.clone())).message).toBe(200);
};
const bulk = async (body: Record<string, unknown>) => expect((await bulkProds(req("/api/v1/admin/products/bulk", { method: "POST", body }), p())).status).toBe(200);
const patchCategory = async (id: string, body: Record<string, unknown>) =>
  expect((await patchCat(req(`/api/v1/admin/categories/${id}`, { method: "PATCH", body }), p({ id }))).status).toBe(200);

/** What a shopper gets: the catalogue the storefront renders from, built from a fresh snapshot. */
async function storefront() {
  const catalog = createCatalog(await loadCatalogSnapshot());
  return {
    catalog,
    othersShown: catalog.isAudienceActive("others"),
    othersCategories: catalog.getCategoriesByAudience("others").map((c) => c.slug),
  };
}

beforeAll(async () => {
  rs = await MongoMemoryReplSet.create({ replSet: { count: 1, storageEngine: "wiredTiger" } });
  vi.stubEnv("MONGODB_URI", rs.getUri());
  vi.stubEnv("MONGODB_DB_NAME", "mm-visibility-test");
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
  for (const key of ["owner", "manager"] as const) {
    const role = await Role.findOne({ key });
    await Admin.create({ name: key, email: `${key}@t.in`, passwordHash: await hashPassword(PW), role: role!._id });
    const res = await login(req("/api/v1/admin/auth/login", { method: "POST", body: { identifier: `${key}@t.in`, password: PW }, as: "none" }), p());
    jars[key] = Object.fromEntries((res as NextResponse).cookies.getAll().map((c) => [c.name, c.value]));
  }
}, 240_000);

beforeEach(async () => {
  await Promise.all([Product.deleteMany({}), Category.deleteMany({}), InventoryMovement.deleteMany({})]);
  // The four core collections, each with one empty sub-category, then the migrated tree (Others, Shoes, Electronics).
  await Category.insertMany([
    { slug: "kurtis", audience: "women", name: "Kurtis", sortOrder: 0 },
    { slug: "men-shirts", audience: "men", name: "Shirts", sortOrder: 0 },
    { slug: "kids-tees", audience: "kids", name: "T-Shirts", sortOrder: 0 },
    { slug: "home-bedsheets", audience: "home-living", name: "Bedsheets", sortOrder: 0 },
  ]);
  await migrateCategoryTree();
  vi.mocked(revalidateTag).mockClear();
});

afterAll(async () => {
  await disconnectFromDatabase();
  await rs?.stop();
  vi.unstubAllEnvs();
  resetEnvCache();
});

describe("Others is shown only while it has published products", () => {
  it("1. is hidden with no products, and so are its empty sub-categories", async () => {
    const s = await storefront();
    expect(s.othersShown).toBe(false);
    expect(s.othersCategories).toEqual([]);
  });

  it("2–3. a published Shoes or Electronics product shows Others and only that sub-category", async () => {
    await create({ category: "shoes" });
    let s = await storefront();
    expect(s.othersShown).toBe(true);
    expect(s.othersCategories).toEqual(["shoes"]);

    await Product.deleteMany({});
    await create({ category: "electronics" });
    s = await storefront();
    expect(s.othersShown).toBe(true);
    expect(s.othersCategories).toEqual(["electronics"]);
  });

  it("4–5. draft and archived products don't count", async () => {
    await create({ status: "draft" });
    const archived = await create({ category: "electronics" });
    await bulk({ action: "status", ids: [archived.id], status: "archived" });
    expect((await storefront()).othersShown).toBe(false);
  });

  it("4b. a published but hidden product doesn't count either", async () => {
    const { id } = await create();
    await Product.updateOne({ _id: id }, { $set: { visible: false } });
    expect((await storefront()).othersShown).toBe(false);
  });

  it("6. products in an inactive sub-category don't count; reactivating brings it back", async () => {
    await create({ category: "shoes" });
    await patchCategory("shoes", { isActive: false });
    expect((await storefront()).othersShown).toBe(false);
    await patchCategory("shoes", { isActive: true });
    expect((await storefront()).othersCategories).toEqual(["shoes"]);
  });

  it("6b. a product deep in the tree shows every ancestor, but not empty siblings", async () => {
    await createCat(req("/api/v1/admin/categories", { method: "POST", body: { name: "Sneakers", slug: "sneakers", audience: "others", parent: "shoes", image: { url: IMG } } }), p());
    await createCat(req("/api/v1/admin/categories", { method: "POST", body: { name: "Boots", slug: "boots", audience: "others", parent: "shoes", image: { url: IMG } } }), p());
    await create({ category: "sneakers" });
    const s = await storefront();
    expect(s.othersShown).toBe(true);
    expect(s.othersCategories).toEqual(["shoes", "sneakers"]);
    expect(s.catalog.getCategoryPath("sneakers").map((c) => c.slug)).toEqual(["shoes"]);
  });

  it("7. unpublishing the last product hides Others again", async () => {
    const a = await create();
    const b = await create();
    await bulk({ action: "status", ids: [a.id], status: "draft" });
    expect((await storefront()).othersShown).toBe(true);
    await update(b.id, { status: "draft" });
    expect((await storefront()).othersShown).toBe(false);
  });

  it("7b. deleting the last product hides Others", async () => {
    const { id } = await create();
    expect((await deleteProd(req(`/api/v1/admin/products/${id}`, { method: "DELETE" }), p({ id }))).status).toBe(200);
    expect((await storefront()).othersShown).toBe(false);
  });

  it("8. moving the last product out of Others hides it, and moving between sub-categories follows the product", async () => {
    const { id } = await create({ category: "shoes" });
    await update(id, { category: "electronics" });
    expect((await storefront()).othersCategories).toEqual(["electronics"]);
    await update(id, { audience: "women", category: "kurtis", attributes: {} });
    const s = await storefront();
    expect(s.othersShown).toBe(false);
    expect(s.othersCategories).toEqual([]);
  });

  it("9. publishing a product again restores it", async () => {
    const { id } = await create({ status: "draft" });
    expect((await storefront()).othersShown).toBe(false);
    await bulk({ action: "status", ids: [id], status: "active" });
    expect((await storefront()).othersShown).toBe(true);
  });

  it("10. empty sub-categories stay hidden next to populated ones", async () => {
    await create({ category: "shoes" });
    await createCat(req("/api/v1/admin/categories", { method: "POST", body: { name: "Watches", slug: "watches", audience: "others", image: { url: IMG } } }), p());
    expect((await storefront()).othersCategories).toEqual(["shoes"]);
  });

  it("an out-of-stock published product still keeps Others visible", async () => {
    await create({ variants: [{ size: "UK 7", color: null, initialStock: 0 }] });
    expect((await storefront()).othersCategories).toEqual(["shoes"]);
  });
});

describe("the four core collections", () => {
  it("11. Women, Men, Kids and Home & Living stay visible with their empty sub-categories", async () => {
    const { catalog } = await storefront();
    for (const a of ["women", "men", "kids", "home-living"] as const) expect(catalog.isAudienceActive(a)).toBe(true);
    expect(catalog.categories.map((c) => c.slug).sort()).toEqual(["home-bedsheets", "kids-tees", "kurtis", "men-shirts"]);
  });

  it("11b. switching one off still hides it, as before", async () => {
    await patchCategory("men", { isActive: false });
    const { catalog } = await storefront();
    expect(catalog.isAudienceActive("men")).toBe(false);
    expect(catalog.isAudienceActive("kids")).toBe(true);
  });
});

describe("admin", () => {
  it("12. still lists and manages Others while it is hidden, with counts and the reason", async () => {
    await create({ status: "draft" });
    const list = (await json(await listCats(req("/api/v1/admin/categories"), p()))).data as Record<string, unknown>[];
    const others = list.find((c) => c.id === "others")!;
    expect(others).toMatchObject({
      isMain: true,
      isActive: true,
      totalProductCount: 1,
      publishedProductCount: 0,
      draftProductCount: 1,
      publicProductCount: 0,
      publicVisible: false,
      hiddenReason: "no-products",
    });
    expect(list.find((c) => c.id === "electronics")).toMatchObject({ publicVisible: false, hiddenReason: "no-products" });
    expect(list.find((c) => c.id === "kurtis")).toMatchObject({ publicVisible: true, hiddenReason: null });
    // Settings can still be changed while hidden, by managers too.
    const res = await patchCat(req("/api/v1/admin/categories/shoes", { method: "PATCH", body: { description: "Trainers and more", }, as: "manager" }), p({ id: "shoes" }));
    expect(res.status).toBe(200);

    await create();
    const after = (await json(await listCats(req("/api/v1/admin/categories"), p()))).data as Record<string, unknown>[];
    expect(after.find((c) => c.id === "others")).toMatchObject({ publishedProductCount: 1, publicProductCount: 1, publicVisible: true, hiddenReason: null });
    expect(after.find((c) => c.id === "shoes")).toMatchObject({ publicVisible: true, totalProductCount: 2, draftProductCount: 1 });
  });

  it("13. every change that affects visibility refreshes the storefront cache", async () => {
    const tagged = () => vi.mocked(revalidateTag).mock.calls.filter(([tag]) => tag === "catalog").length;
    const { id } = await create();
    expect(tagged()).toBe(1);
    await bulk({ action: "status", ids: [id], status: "draft" });
    expect(tagged()).toBe(2);
    await update(id, { category: "electronics", status: "active" });
    expect(tagged()).toBe(3);
    await patchCategory("electronics", { isActive: false });
    expect(tagged()).toBe(4);
    await deleteProd(req(`/api/v1/admin/products/${id}`, { method: "DELETE" }), p({ id }));
    expect(tagged()).toBe(5);
  });
});

describe("public APIs, pages and sitemap", () => {
  it("14. follow the same rule", async () => {
    const slugs = async (qs: string) => ((await json(await publicCategories(req(`/api/v1/categories${qs}`, { as: "none" }), p()))).data as { slug: string }[]).map((c) => c.slug);
    const site = async () => (await sitemap()).map((e) => new URL(e.url).pathname);

    expect(await slugs("?audience=others")).toEqual([]);
    expect(await slugs("")).not.toContain("shoes");
    expect((await publicCategory(req("/api/v1/categories/shoes", { as: "none" }), p({ slug: "shoes" }))).status).toBe(404);
    expect(await site()).not.toContain("/others");
    expect(await site()).not.toContain("/categories/shoes");
    expect(await site()).toContain("/men");

    await create({ category: "shoes" });
    expect(await slugs("?audience=others")).toEqual(["shoes"]);
    expect((await publicCategory(req("/api/v1/categories/shoes", { as: "none" }), p({ slug: "shoes" }))).status).toBe(200);
    expect((await publicCategory(req("/api/v1/categories/electronics", { as: "none" }), p({ slug: "electronics" }))).status).toBe(404);
    const urls = await site();
    expect(urls).toEqual(expect.arrayContaining(["/others", "/categories/shoes"]));
    expect(urls).not.toContain("/categories/electronics");
  });
});
