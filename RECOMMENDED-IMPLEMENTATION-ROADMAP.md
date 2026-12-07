# M&M Collections — recommended implementation roadmap

Audit date: 2 December 2026. Nothing here has been implemented. Each batch should be approved, built on its own branch, and verified with the full test suite plus the check listed.

**Priorities**
- **P0** — security or data-integrity issue, or a broken customer path. Fix before taking real money.
- **P1** — required before a public production launch.
- **P2** — performance and scalability; schedule by traffic growth.
- **P3** — future growth and AI readiness.

**Complexity**: S ≈ under a day · M ≈ 1–3 days · L ≈ a week or more (one developer familiar with the code).

Paths are under `src/` unless shown.

---

## P0 — fix before taking real payments

| ID | Problem | Proposed solution | Affected files / services | Cx | Depends on | How to verify |
|---|---|---|---|---|---|---|
| P0-1 | **Every `/categories/[slug]` page returns HTTP 500** in a production build (`DYNAMIC_SERVER_USAGE`: the page reads `searchParams` but also exports `generateStaticParams`) — FUNC-01 | Make the route dynamic like `/women` and `/shop` (remove `generateStaticParams` or set `export const dynamic = "force-dynamic"`), or move filter state fully client-side and keep the static shell | `app/(store)/categories/[slug]/page.tsx` | S | — | `npm run build && npm start`; `curl -I /categories/<slug>` → 200 for every category, and again after 6 minutes; add a smoke test |
| P0-2 | Customer-facing rate limits are per-instance without Upstash and bypassable via a spoofed `X-Forwarded-For` off Vercel — SEC-01 | Configure Upstash everywhere; reuse `trustedClientIp` from `security/admin-login-limit.ts` in `security/rate-limit.ts`; alert on fallback | `server/security/rate-limit.ts`, `server/http/request-info.ts`, env | S | Upstash account | Spoofed-header login burst returns 429 behind the production proxy |
| P0-3 | Order expiry runs once a day; holds otherwise released only 5 at a time inside shoppers' checkout requests, with sequential Razorpay calls — REL-01 / PERF-02 | Schedule `/api/v1/cron/expire-orders` every 1–5 min (Vercel Pro cron or external scheduler); remove the sweep from `checkout/validate`, or cap it with a 1–2 s deadline and a short Redis lock so only one request sweeps at a time | `vercel.json`, `server/services/checkout.service.ts` (`releaseExpiredHolds`) | S | Hosting plan decision | Abandoned test order releases stock within 5 min; checkout p95 unaffected when Razorpay is slow (fault-inject a 6 s delay) |
| P0-4 | Unpaid orders can be placed in bulk to hold stock — SEC-02 | Cap concurrent unpaid orders per IP and per email/mobile (e.g. 3); consider a shorter hold for guests; optional Turnstile on "Place order" | `checkout.service.ts`, `app/api/v1/checkout/orders/route.ts` | M | P0-2 | Scripted guest orders are refused after the cap |
| P0-5 | Customer lockout DoS and account enumeration (423) — SEC-03 | Remove DB lockout; count failures per identifier and per IP in Upstash; same 401/429 for known and unknown emails | `server/services/customer-auth.service.ts`, login route | S | P0-2 | Six wrong passwords never produce 423; correct password still works from the owner's usual IP |
| P0-6 | Stored XSS path via product JSON-LD — SEC-04 | Escape `<` in the serialised JSON-LD | `app/(store)/product/[slug]/page.tsx` | S | — | Unit/render test with `</script>` in a product name |
| P0-8 | A signed-in customer silently becomes a guest whenever the session check fails with anything but `TOKEN_EXPIRED` (e.g. a database timeout), causing misleading "log in to use a saved address" errors and empty bags — REL-02 | Fall back to guest only for `UNAUTHORIZED`/`FORBIDDEN`; rethrow everything else (503s reach the client as "try again") | `server/auth/shopper.ts` | S | — | Test: session lookup throws 503 → checkout returns 503, never `BAD_REQUEST`; existing cart/wishlist tests pass |
| P0-7 | Webhook, cron and email secrets unset locally; must exist in production | Set `RAZORPAY_WEBHOOK_SECRET`, `CRON_SECRET`, `EMAIL_FROM` (verified domain), Upstash; register the Razorpay webhook | Host env, Razorpay and Resend dashboards | S | Domain | Start-up log has no `env.integrations_not_configured`; Razorpay shows 2xx deliveries; a reset email arrives |

## P1 — required before production launch

| ID | Problem | Proposed solution | Affected files / services | Cx | Depends on | How to verify |
|---|---|---|---|---|---|---|
| P1-1 | Misleading content: hard-coded testimonials and "12,000+ / 4.7" figures, newsletter and contact form that report success but send nothing, "Demo mode" label — SEC-09 | Remove or replace with real data; implement newsletter (store opt-in + Resend audience) and contact (email to the store) or remove them | `components/home/{Hero,Testimonials,Newsletter}.tsx`, `components/layout/ContactForm.tsx`, `components/admin/layout/AdminSidebar.tsx`, `data/reviews.ts` | S–M | P0-7 for email | Visual check; no hard-coded figures remain (grep) |
| P1-2 | Admin dashboard, notifications and activity feed show sample data dated 14 Nov 2026 | Add permission-checked dashboard endpoints (revenue, orders, top products from MongoDB aggregates, cached 1–5 min); remove `data/admin/*` from the admin store | `components/admin/dashboard/DashboardView.tsx`, `store/admin-store.ts`, new `server/services/dashboard.service.ts` + route | M | — | Figures match a manual query on test data |
| P1-3 | Security headers and CSP missing — SEC-05 | `headers()` in `next.config.ts`; CSP report-only, then enforce; `poweredByHeader: false` | `next.config.ts` | S–M | — | `curl -I` shows headers; Razorpay Checkout and Cloudinary uploads still work under CSP |
| P1-4 | Order confirmation / shipped emails don't exist (only account and after-sales emails) | Send after the payment transaction commits, idempotency key per order+event, never blocking payment | `server/services/payment.service.ts` (`completePayment` caller), `admin-order.service.ts`, `integrations/email/templates.ts` | M | P0-7 | One email per order even with webhook + verify both firing |
| P1-5 | Monitoring and alerting absent | Sentry (server + browser), log drain with alerts on the events listed in the checklist §8, uptime + cron heartbeats | config only, small `instrumentation.ts` addition | S–M | Hosting | Forced error appears in Sentry; stopping cron triggers the heartbeat alert |
| P1-6 | Admin password-only — SEC-06 | TOTP 2FA for Owner/Manager; step-up for refunds | admin auth service, login UI, `Admin` model (additive) | M | — | Login requires code; refunds require recent 2FA |
| P1-7 | Staff accounts can't be created (no admin-user API/UI) | Owner-only create/disable/reset/role-assign, last-owner protection, revoke sessions on disable | new service + routes + `mm-hub` page | M | — | Manager can't see refund actions; disabling signs them out immediately |
| P1-8 | Store settings, offers, featured products, section visibility saved in admin but ignored by the storefront | Cached public settings reader (tag-revalidated), or hide the controls | `components/layout/{Footer,AnnouncementBar}.tsx`, `app/layout.tsx`, home page, `lib/utils.ts` | M | — | Changing a setting in admin shows on the storefront within one revalidation |
| P1-9 | Production indexes need an explicit, careful `db:setup` (it drops indexes not in schemas) | Back up; run once against production with a reviewed dry-run listing; record the result | `scripts/db-setup.ts` (consider adding a `--dry-run`) | S | Atlas backup | `db.collection.getIndexes()` matches schemas |
| P1-10 | Dependency advisories — SEC-07 | Update Vitest/ESLint toolchain now; plan Next 16 upgrade; add `engines` | `package.json`, lockfile | S (M for Next 16) | CI | `npm audit --omit=dev` clean or accepted |
| P1-11 | No CI | GitHub Actions: typecheck, lint, test, build on PRs | `.github/workflows/ci.yml` | S | — | Red build blocks merge |
| P1-12 | Low security items SEC-10…SEC-18 | Small targeted fixes as listed in `SECURITY-AUDIT.md` | various | S each | — | As listed |
| P1-13 | Test-mode rehearsal of the full payment lifecycle on the production host | Scripted checklist (deployment checklist §5) | — | S | P0-7 | All steps pass; webhook log clean |

## P2 — performance and scalability

| ID | Problem | Proposed solution | Affected files / services | Cx | Depends on | How to verify |
|---|---|---|---|---|---|---|
| P2-1 | **Whole catalogue embedded in every storefront page** (~0.75 MB HTML at 85 products; grows linearly) — PERF-01 | Layout passes only categories + header data; search overlay/results call `/api/v1/products?q=`; cart, wishlist, recently viewed and quick-add fetch just the products they need (batch endpoint `GET /api/v1/products?ids=`) | `components/layout/StoreChrome.tsx`, `components/catalog/CatalogProvider.tsx` and its 14 users, new ids filter in `server/services/catalog.service.ts` | L | — | Home HTML < 150 KB; load test home/product throughput rises; no regressions in cart/wishlist |
| P2-2 | `/shop`, `/women`, `/men`, `/kids`, `/new-arrivals`, `/best-sellers`, `/search` are fully dynamic and saturate at ~30 req/s locally — PERF-03 | Render the unfiltered first page statically/ISR (cached `listProducts` for the default query via `unstable_cache` keyed by query, 60 s), stream filtered results from the API; cache facets per audience | `server/services/listing-page.ts`, listing pages, `catalog.service.ts` | M | P2-1 helps | Load test `/shop` ≥ 150 req/s locally at p95 < 500 ms |
| P2-3 | Listing queries: uncached `categories.find` on every API call; facet aggregate over all active products per request; regex/`$expr` filters not indexable; deep `skip` | Cache categories (already in snapshot); cache facets per (audience, category) for 60 s; precompute a `searchText` field + Atlas Search (or a text index) instead of prefix regexes; maintain a denormalised `availableOptions` array (`size|colour`) indexed with status/audience for size/colour filters; cap `page` for anonymous traffic | `server/services/catalog.service.ts`, `server/catalog/listing-filter.ts`, `models/product.model.ts` (additive fields + index) | M–L | — | `explain()` shows IXSCAN; API p95 flat as catalogue grows to 5–10k products (synthetic test) |
| P2-4 | Admin customers/payments lists join every row before paginating; orders list recomputes counts and revenue per call; inventory loads every product — PERF-06 | Paginate first, `$lookup` only the page; keep per-user order stats denormalised on `User` (updated in the payment transaction); cache counts for 60 s; paginate inventory in MongoDB over an unwound view or a variant collection | `server/services/admin-{customer,payment,order}.service.ts`, `inventory.service.ts` | M | — | Synthetic 50k users / 100k orders: admin lists < 500 ms |
| P2-5 | bcrypt cost 12 limits logins to ~tens per second per CPU core | Keep cost 12, but move hashing off the hot path where possible: never hash for rate-limited requests; consider `@node-rs/bcrypt` or Argon2 (native, async, multi-threaded) | `server/auth/password.ts` | S | — | Login load test throughput per core improves; hashes remain compatible (bcrypt) |
| P2-6 | Emails sent inline (register welcome, password change) add up to 10 s to responses | Use `after()` (as forgot-password already does) or the job queue (P2-8) | `customer-auth.service.ts` | S | — | Register p95 unaffected when Resend is slow |
| P2-7 | Multi-instance self-hosting would keep per-instance Next caches (stale catalogue after admin edits) | Only if self-hosting with >1 instance: shared `cacheHandler` (Redis) | `next.config.ts` | M | Hosting decision | Edit a price on instance A; instance B shows it within one request |
| P2-8 | No durable background work: emails, refunds-after-cancel, image cleanup run inline or on cron only | Introduce a small MongoDB-backed job collection processed by the every-minute cron (see performance report §5), or Upstash QStash; not BullMQ on serverless | new `models/job.model.ts`, `services/jobs.service.ts`, cron route | M | P0-3 | Kill the process mid-job; the job completes on the next tick exactly once |
| P2-9 | MongoDB pool and tier not sized | Set `MONGODB_MAX_POOL_SIZE` by hosting model; choose Atlas tier per §6 of the performance report; enable Performance Advisor | env, Atlas | S | Hosting | Atlas connection graph < 60 % at peak test |
| P2-10 | Product/category pages revalidate on a 5-minute timer but payment completion doesn't refresh `inStock`; storefront shows stale "in stock" up to ~6 min (CDN + data cache) | Accept (checkout re-validates), or `revalidateTag` on stock-out transitions only | `payment.service.ts`, `stock-reservation.service.ts` | S | — | Sell the last unit; product card shows sold out within a minute |

## P3 — future growth and AI readiness

| ID | Problem | Proposed solution | Affected | Cx | Depends on | How to verify |
|---|---|---|---|---|---|---|
| P3-1 | Natural-language search and discovery | Atlas Vector Search on product embeddings (generated by a background job when a product is saved), hybrid with the text index; one route `POST /api/v1/ai/search` with streaming | new models/services/routes | L | P2-3, P2-8 | Offline relevance set; p95 < 1.5 s |
| P3-2 | AI shopping assistant / support | Route handler streaming responses from a server-side LLM SDK; tools limited to read-only catalogue and the caller's own orders (reuse `requireCustomer` / `orderViewer`); never expose payment/refund actions to the model | new `app/api/v1/ai/*` | L | P3-1, P0-2 | Red-team prompts can't read other customers' orders |
| P3-3 | AI cost and abuse control | Per-user and per-IP token budgets in Upstash, max tokens per request, request timeout, response caching for identical catalogue questions, kill switch env var | `server/security/rate-limit.ts` (new budget helper) | M | P0-2 | Budget exhaustion returns 429; daily cost alert |
| P3-4 | Recommendations | Nightly job computing "bought together" from orders + embeddings similarity, stored on products; no LLM call on the request path | jobs + product field | M | P2-8 | CTR A/B |
| P3-5 | Customer data export/deletion, GST invoices, courier integration | As business needs dictate | — | M–L | Legal advice | — |

---

## Suggested order of work

1. **Week 1 (P0):** P0-1, P0-6, P0-7 (same day), then P0-2 → P0-5 → P0-3 → P0-4.
2. **Week 2–3 (P1):** P1-1, P1-3, P1-5, P1-11 first (small, high value); then P1-2, P1-4, P1-7, P1-8; P1-6 before adding staff; P1-13 rehearsal last.
3. **Before marketing pushes (P2):** P2-1 and P2-2 together (biggest throughput gain), then P2-3; P2-4 once order volume grows.
4. **Later (P3):** after P2-3 and P2-8 exist.

## Decisions needed from you

1. Hosting: Vercel Pro (recommended) or a VPS? This changes P0-3, P2-7 and the checklist.
2. Should guests be able to hold stock for 30 minutes, or should the hold start only when payment starts?
3. Newsletter and contact form: build now or remove?
4. Will Managers/Staff use admin at launch (P1-7 and P1-6 timing)?
5. Accept the full-catalogue embedding until the catalogue passes a size you choose, or do P2-1 before launch? It must be done before the catalogue reaches ~1,000 products, where the catalogue cache stops working (measured).
