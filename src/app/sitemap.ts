import type { MetadataRoute } from "next";
import { getCatalog } from "@/server/services/catalog.service";
import { AUDIENCES } from "@/data/audiences";
import { SITE } from "@/lib/utils";

export default async function sitemap(): Promise<MetadataRoute.Sitemap> {
  const { categories, products, isAudienceActive } = await getCatalog();
  const now = new Date();
  const staticRoutes = [
    "",
    // Main categories switched off in the admin are left out.
    ...AUDIENCES.filter((a) => isAudienceActive(a.id)).map((a) => a.href),
    "/shop",
    "/categories",
    "/new-arrivals",
    "/best-sellers",
    "/about",
    "/contact",
    "/track-order",
    "/shipping-policy",
    "/return-policy",
    "/privacy-policy",
    "/terms",
  ];
  return [
    ...staticRoutes.map((r) => ({ url: `${SITE.url}${r}`, lastModified: now, priority: r === "" ? 1 : 0.7 })),
    // Only active, listed categories reach the snapshot, so inactive ones never appear here.
    ...categories.map((c) => ({ url: `${SITE.url}/categories/${c.slug}`, lastModified: now, priority: 0.8 })),
    ...products.map((p) => ({ url: `${SITE.url}/product/${p.slug}`, lastModified: now, priority: 0.6 })),
  ];
}
