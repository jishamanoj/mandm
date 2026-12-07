import Image from "next/image";
import Link from "next/link";
import { cn } from "@/lib/utils";

/**
 * Brand logo — the M&M COLLECTIONS gold "K" laurel emblem (transparent background).
 * Sources are pre-sized from the original artwork (public/brand/logo-original.png)
 * at ~3× display size, so they stay crisp on high-density screens. They are served
 * as-is (unoptimized) to avoid any re-compression.
 */

type Size = "header" | "footer";

const SIZES: Record<Size, { src: string; className: string }> = {
  header: { src: "/brand/logo-192.webp", className: "h-12 w-12 lg:h-[60px] lg:w-[60px]" },
  footer: { src: "/brand/logo-320.webp", className: "h-24 w-24" },
};

interface LogoProps {
  className?: string;
  size?: Size;
  /** Show the "M&M COLLECTIONS" wordmark beside the emblem (header). */
  withWordmark?: boolean;
  /** On the dark maroon surfaces (footer, admin sidebar): a deep disc with a fine gold ring and soft glow. */
  onDark?: boolean;
  priority?: boolean;
  /** Where the logo links to (the admin panel links to its dashboard). */
  href?: string;
}

export function Logo({ className, size = "header", withWordmark = false, onDark = false, priority = false, href = "/" }: LogoProps) {
  const s = SIZES[size];
  return (
    <Link href={href} aria-label="M&M COLLECTIONS — home" className={cn("group inline-flex items-center gap-2.5", className)}>
      <span className={cn("relative block shrink-0 rounded-full", onDark && "bg-royal-light p-1.5 shadow-[0_0_0_4px_rgb(201_165_76/0.08),0_6px_24px_rgb(0_0_0/0.45)] ring-1 ring-gold/60")}>
        <Image
          src={s.src}
          alt="M&M COLLECTIONS logo"
          width={size === "header" ? 192 : 320}
          height={size === "header" ? 192 : 320}
          unoptimized
          priority={priority}
          className={cn(s.className, "object-contain transition-transform duration-300 group-hover:scale-[1.03]")}
        />
      </span>
      {withWordmark && (
        <span className="flex flex-col leading-none max-[359px]:hidden">
          <span className="font-display text-[22px] font-bold tracking-[0.03em] text-accent lg:text-[26px]">
            M<span className="text-gold-dark">&amp;</span>M
          </span>
          <span className="mt-0.5 text-[8px] font-bold tracking-[0.34em] text-ink lg:text-[9px]">COLLECTIONS</span>
        </span>
      )}
    </Link>
  );
}
