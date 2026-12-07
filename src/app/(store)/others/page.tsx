import { AudienceCollection, audienceMetadata } from "@/components/products/AudienceCollection";
import type { SearchParams } from "@/server/services/listing-page";

export const metadata = audienceMetadata("others");

type Props = { searchParams: Promise<SearchParams> };

/** Others: Shoes, Electronics and any sub-category added later in the admin. */
export default async function OthersCollectionPage({ searchParams }: Props) {
  return <AudienceCollection audience="others" searchParams={await searchParams} />;
}
