import { notFound, permanentRedirect } from "next/navigation";
import { isAudience } from "@/data/audiences";
import { getCatalog } from "@/server/services/catalog.service";

type Props = { params: Promise<{ audience: string; slug: string }> };

/**
 * /others/shoes, /women/kurtis… — friendly paths for any sub-category. Each category has one
 * canonical page, /categories/[slug], so these redirect there permanently (no duplicate URLs).
 * Static routes (/account/orders, /product/…) always take precedence over this one.
 */
export default async function MainCategorySubPath({ params }: Props) {
  const { audience, slug } = await params;
  if (!isAudience(audience)) notFound();
  const category = (await getCatalog()).getCategory(slug);
  if (!category || category.audience !== audience) notFound();
  permanentRedirect(`/categories/${category.slug}`);
}
