"use client";

import Link from "next/link";
import { AnimatePresence, motion } from "framer-motion";
import { Minus, Plus } from "lucide-react";
import { Fragment, useState, type ReactNode } from "react";
import type { Product } from "@/types";
import { useCatalog } from "@/components/catalog/CatalogProvider";
import { cn } from "@/lib/utils";
import { DELIVERY_DISCLAIMER, DELIVERY_ZONES, UNDERGARMENT_RETURN_POLICY, formatDeliveryZone, isUndergarment } from "@/lib/policies";

export function ProductDetailsAccordion({ product }: { product: Product }) {
  const { getCategory } = useCatalog();
  const undergarment = isUndergarment(product);
  const sizeLabel = product.sizeLabel || "Size";
  // Category-specific details (brand, warranty, sole type…) follow the basics; empty rows are left out.
  const info = (
    [
      ["Category", getCategory(product.categoryId)?.name ?? ""],
      ...(product.specs ?? []).map((s) => [s.label, s.value] as const),
      [product.sizes.length > 1 ? `Available ${sizeLabel.toLowerCase()}s` : sizeLabel, product.sizes.join(", ")],
      ["Colours", product.colors.map((c) => c.name).join(", ")],
      ["SKU", product.sku],
    ] as const
  ).filter(([, value]) => value);
  const hasFabricCare = Boolean(product.fabric || product.care.length);
  const items: { id: string; title: string; content: ReactNode }[] = [
    {
      id: "description",
      title: "Product description",
      content: <p>{product.description}</p>,
    },
    {
      id: "info",
      title: "Product information",
      content: (
        <dl className="grid grid-cols-[140px_1fr] gap-x-4 gap-y-2">
          {info.map(([label, value]) => (
            <Fragment key={label}>
              <dt className="font-medium text-ink">{label}</dt>
              <dd className="break-words whitespace-pre-line">{value}</dd>
            </Fragment>
          ))}
        </dl>
      ),
    },
    ...(!hasFabricCare ? [] : [{
      id: "fabric",
      title: product.fabric ? "Fabric & care" : "Care",
      content: (
        <>
          {product.fabric && (
            <p>
              <strong className="text-ink">Fabric:</strong> {product.fabric}
            </p>
          )}
          {product.care.length > 0 && (
            <ul className={cn("list-disc space-y-1 pl-5", product.fabric && "mt-3")}>
              {product.care.map((c) => (
                <li key={c}>{c}</li>
              ))}
            </ul>
          )}
        </>
      ),
    }]),
    {
      id: "shipping",
      title: "Shipping information",
      content: (
        <ul className="list-disc space-y-1 pl-5">
          <li>Shipping charges applicable.</li>
          <li>Orders are dispatched within 24–48 hours from our Alappuzha store.</li>
          {DELIVERY_ZONES.map((zone) => (
            <li key={zone.region}>
              {zone.region}: {formatDeliveryZone(zone)}.
            </li>
          ))}
          <li>{DELIVERY_DISCLAIMER}</li>
          <li>
            Read our full{" "}
            <Link href="/shipping-policy" className="text-accent underline">
              shipping policy
            </Link>
            .
          </li>
        </ul>
      ),
    },
    {
      id: "returns",
      title: "Returns & exchanges",
      content: (
        <ul className="list-disc space-y-1 pl-5">
          {undergarment ? (
            <li>
              <strong className="text-ink">Non-returnable:</strong> {UNDERGARMENT_RETURN_POLICY}
            </li>
          ) : (
            <>
              <li>Easy returns or size exchanges within 7 days of delivery.</li>
              <li>Items must be unworn, unwashed and have original tags attached.</li>
              <li>Undergarments are non-returnable and non-exchangeable for hygiene and safety reasons.</li>
              <li>Nightwear and sale items marked “final sale” can&apos;t be returned for hygiene reasons.</li>
            </>
          )}
          <li>
            See the{" "}
            <Link href="/return-policy" className="text-accent underline">
              return &amp; refund policy
            </Link>
            .
          </li>
        </ul>
      ),
    },
  ];

  const [open, setOpen] = useState<string | null>("description");

  return (
    <div className="divide-y divide-line border-y border-line">
      {items.map((item) => {
        const isOpen = open === item.id;
        return (
          <div key={item.id}>
            <h3>
              <button
                type="button"
                className="flex w-full items-center justify-between py-4 text-left text-[15px] font-semibold"
                aria-expanded={isOpen}
                aria-controls={`acc-${item.id}`}
                onClick={() => setOpen(isOpen ? null : item.id)}
              >
                {item.title}
                {isOpen ? <Minus size={17} /> : <Plus size={17} />}
              </button>
            </h3>
            <AnimatePresence initial={false}>
              {isOpen && (
                <motion.div
                  id={`acc-${item.id}`}
                  initial={{ height: 0, opacity: 0 }}
                  animate={{ height: "auto", opacity: 1 }}
                  exit={{ height: 0, opacity: 0 }}
                  transition={{ duration: 0.22 }}
                  className="overflow-hidden"
                >
                  <div className="pb-5 text-[14.5px] leading-7 text-muted">{item.content}</div>
                </motion.div>
              )}
            </AnimatePresence>
          </div>
        );
      })}
    </div>
  );
}
