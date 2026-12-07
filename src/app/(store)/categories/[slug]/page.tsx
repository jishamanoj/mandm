import type { Metadata } from "next";
import { notFound } from "next/navigation";
import { getAudience } from "@/data/audiences";
import { categoryFullName } from "@/lib/catalog-query";
import type { ListingScope } from "@/lib/listing";
import { getCatalog } from "@/server/services/catalog.service";
import { loadListing, type SearchParams } from "@/server/services/listing-page";
import { AudienceHero } from "@/components/products/AudienceHero";
import { ShopView } from "@/components/products/ShopView";

type Props = {
  params: Promise<{ slug: string }>;
  searchParams: Promise<SearchParams>;
};

export async function generateStaticParams() {
  const { categories } = await getCatalog();
  return categories.map((c) => ({ slug: c.slug }));
}

/** Open Graph image: Unsplash photos take size parameters; others (Cloudinary) are used as they are. */
const ogImage = (url: string) => (url.includes("images.unsplash.com") ? `${url}&w=1200&q=75` : url);

export async function generateMetadata({ params }: Props): Promise<Metadata> {
  const { slug } = await params;
  const category = (await getCatalog()).getCategory(slug);
  if (!category) return { title: "Category not found" };
  const info = getAudience(category.audience);
  const image = category.image || info.heroImage;
  return {
    title:
      category.seo?.title ||
      (info.kind === "apparel" ? `${categoryFullName(category)} for ${info.label}` : `${category.name} · ${info.title}`),
    description:
      category.seo?.description ||
      `${category.description} Shop ${categoryFullName(category).toLowerCase()} at M&M COLLECTIONS, delivered across India.`.trim(),
    alternates: { canonical: `/categories/${category.slug}` },
    openGraph: { images: [{ url: ogImage(image), alt: category.name }] },
  };
}

export default async function CategoryPage({ params, searchParams }: Props) {
  const { slug } = await params;
  const { getCategory, getCategoryPath, getProductsByCategory } = await getCatalog();
  const category = getCategory(slug);
  if (!category) notFound();
  const info = getAudience(category.audience);
  const list = getProductsByCategory(category.id);
  // Lists the category's own products and those of every category beneath it.
  const scope: ListingScope = { audience: category.audience, category: category.id, defaultSort: "featured" };
  const initial = await loadListing(`/categories/${category.slug}`, scope, await searchParams);
  const path = getCategoryPath(category.id);

  return (
    <ShopView
      key={category.id}
      title={categoryFullName(category)}
      description={category.description}
      breadcrumbs={[
        { label: info.title, href: info.href },
        ...path.map((c) => ({ label: c.name, href: `/categories/${c.slug}` })),
        { label: category.name },
      ]}
      scope={scope}
      initial={initial}
      hero={
        <AudienceHero
          key="hero"
          info={info}
          productCount={list.length}
          eyebrow={path.at(-1)?.name ?? info.title}
          title={categoryFullName(category)}
          description={category.description}
          image={category.image || info.heroImage}
        />
      }
    />
  );
}
