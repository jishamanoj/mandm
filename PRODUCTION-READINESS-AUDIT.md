# M&M Collections — production readiness audit

**Date:** 2 December 2026 · **Branch:** `mm-01` at commit `0a4b736` · **Scope:** the whole Next.js application (storefront, `/api/v1`, admin at `/mm-hub`, services, models, scripts, configuration).

> **Confidential.** This report and `SECURITY-AUDIT.md` describe unfixed weaknesses. Keep the repository private.

**Companion documents**
- `API-INVENTORY.md`: every endpoint with its auth, validation, limits, database work and risks.
- `SECURITY-AUDIT.md`: all security findings with reproduction steps and fixes.
- `PERFORMANCE-AND-SCALABILITY.md`: load-test method, every measurement, capacity, scaling, queues, database, caching.
- `PRODUCTION-DEPLOYMENT-CHECKLIST.md`: what to configure and verify on the production host.
- `RECOMMENDED-IMPLEMENTATION-ROADMAP.md`: P0–P3 tasks with files, effort and verification.

**How the audit was done**
- **Code:** every route handler, service, model, auth/security module, integration client, cron route, store and configuration file was read or traced. UI components were reviewed where they touch data, auth, payments or performance; they were not reviewed line by line for styling or accessibility.
- **Tests:** the existing suite was run: **31 files, 743 tests, all passed** (41 s, against its own in-memory database).
- **Build:** a production build **passed** (shared first-load JS 103 KB).
- **Load and behaviour tests** ran only against an **isolated** production build on `localhost`, backed by a throwaway in-memory MongoDB replica set. Every external credential was blanked; the server confirmed Razorpay, Cloudinary, Resend and Upstash as "not configured". No real payment, refund, email, upload or customer record was created or read, and your Atlas database and `.env.local` values were never used.
- **Changes:** nothing in the application was changed. The only repository changes are these six Markdown files. The build temporarily rewrote `next-env.d.ts`, which was restored. Build output went to the git-ignored `.next-verify` folder.

**Evidence labels.** **Verified:** observed by running it. **Partially verified:** code read, and some of the behaviour exercised. **Not verified:** could not be tested here (needs live services or the real host). **Failed:** tested and found broken. **[Code]:** confirmed by reading code only.

---

## A. Executive summary

**Is it production-ready? No, not yet.** It is close for low traffic, and the hardest parts are in good shape.

**What is strong**
- **Payment integrity.** Every route into "paid" goes through one replay-safe transaction, which:
  - checks the amount, currency, method and the Razorpay order against stored data;
  - re-fetches the payment from Razorpay;
  - de-duplicates webhooks;
  - makes refunds idempotent and locked per payment.
- **Earlier bugs fixed.** The payment bugs B-01, B-02 and B-04 from the 28 November audit are fixed in the code, as is the admin-lockout weakness (S-01).
- **Inventory reliability.** Under 5–200 concurrent buyers, 5,580 orders were placed with **no overselling**, and the reservation ledger stayed exactly consistent (677 reserved units = 677 units in pending orders).
- **Sessions.** Refresh-token rotation with reuse detection, revocation that takes effect immediately, uniform error envelopes, Zod validation everywhere, and no data leaks found in API responses or caches.

**What blocks launch**
1. **Category pages are broken.** Every `/categories/<slug>` page returns **HTTP 500** in the production build (FUNC-01), which takes out a whole navigation path. **Failed**
2. **Logins can stall the whole store.** One server process handles about **3 logins per second**. Login uses `bcryptjs` on Node's main thread, so 25 simultaneous logins made an unrelated product request ~350× slower (p95 12 ms → 4.3 s). **Verified**
3. **The whole catalogue ships with every page.** The home page is 750 KB of HTML at 85 products. At **700 products, `/shop` became 2.9 MB and its throughput fell from 31 to 5 pages/s**. Growing the catalogue directly degrades the site, and at **~1,050 products the catalogue cache stops working entirely** (product pages fell from ~116 to 4 pages/s at 1,100 products). **Verified**
4. **Abuse protection depends on configuration that isn't in place yet.**
   - Without Upstash, rate limits are per process.
   - Off Vercel, a spoofed `X-Forwarded-For` header bypasses them (reproduced).
   - Anyone can lock a customer out and learn whether an email is registered (reproduced).
   - Guests can hold stock for 30 minutes with no limit on unpaid orders.
5. **Operations are not set up.**
   - The unpaid-order expiry cron runs **once a day** for a 30-minute hold.
   - The webhook secret, cron secret, sender email and Upstash are unset locally.
   - There is no monitoring, alerting or CI.
   - Backups and restore are unverified.
6. **Misleading content is still live.** Hard-coded testimonials, "12,000+ customers / 4.7★" figures, a newsletter and a contact form that report success but send nothing, a sample-data admin dashboard, and a "Demo mode" label.

**Traffic capacity, plainly.** One Node process on a fast laptop core sustained about:
- **30 dynamic listing pages/s**;
- **150–220 cached pages/s**;
- **400+ catalogue API calls/s**;
- **70–95 orders/s**;
- **3 logins/s**.

Above about 25–50 closed-loop users, latencies on dynamic pages exceeded 1 s. At 500, `/search` timed out completely. **Nothing here shows the site can serve 500 or 1,000 concurrent users.** With Vercel's CDN and auto-scaling, the static parts would scale much further, but the measured per-process limits still apply to each instance.

**Recommendation.** Fix the P0 items in `RECOMMENDED-IMPLEMENTATION-ROADMAP.md`, which is roughly one week of focused work. Then do the P1 items and a full Test-mode payment rehearsal on the production host, and launch on **Vercel Pro + Atlas M10 + Upstash**. Do P2-1/P2-2 (catalogue payload and listing caching) before any marketing push or before the catalogue grows past a few hundred products.

---

## B. Critical and High issues

| ID | Severity | Issue | Status | Where | Fix (summary) |
|---|---|---|---|---|---|
| FUNC-01 | **Critical** (functional) | Every `/categories/[slug]` page returns HTTP 500 (`DYNAMIC_SERVER_USAGE`): the page reads `searchParams` and also exports `generateStaticParams`; the build produced no prerendered paths and runtime rendering fails. 868/868 requests failed. Confirm on the live site with `curl -I https://<domain>/categories/<slug>` | **Failed** | `src/app/(store)/categories/[slug]/page.tsx` | Make the route dynamic (as `/women` is) or keep filters client-side |
| PERF-05 | High | bcryptjs cost 12 blocks the event loop: ~3.3 logins/s per process; concurrent logins stall all other requests on that process | **Verified** | `src/server/auth/password.ts` | Native/threaded bcrypt (`@node-rs/bcrypt`) or argon2; keep cost |
| PERF-01 | High | Full catalogue embedded in every storefront page (750 KB home, 433 KB privacy policy at 85 products; `/shop` 2.9 MB at 700 products, 6× slower) | **Verified** | `components/layout/StoreChrome.tsx`, `components/catalog/CatalogProvider.tsx` + 14 consumers | Pass only navigation data; fetch products on demand |
| PERF-04 | High | Catalogue snapshot cache grows ~1.95 KB per product (1.36 MB at 700). **At ~1,050 products the snapshot exceeds Next.js's 2 MB cache-item limit and stops being cached; at 1,100 products product pages fell from ~116 to 4 pages/s** (performance report §2.5) | **Verified** | `server/services/catalog.service.ts` | Same as PERF-01; never cache the full catalogue as one entry |
| SEC-01 | High | Customer rate limits per-instance without Upstash; per-IP limits bypassed with a spoofed `X-Forwarded-For` off Vercel | **Verified** | `server/security/rate-limit.ts`, `server/http/request-info.ts` | Upstash everywhere + trusted IP source |
| SEC-02 | High | Unlimited guest unpaid orders can hold stock for 30 min each (bots can make products appear sold out) | Partially verified (orders at 50–95/s with no account) | `checkout.service.ts` | Cap unpaid orders per IP/email; frequent expiry |
| REL-01 | High | Unpaid-order expiry cron runs **daily** (`30 20 * * *`); stock otherwise freed 5 orders at a time inside shoppers' checkout requests | [Code] | `vercel.json`, `checkout.service.ts` | Run every 1–5 min (Vercel Pro or external scheduler) |
| OPS-01 | High | No monitoring, error tracking, alerting or cron heartbeat; no CI | [Code] (absence) | repo / hosting | Sentry + Better Stack/UptimeRobot + CI workflow |
| OPS-02 | High | Production prerequisites unset (locally): `RAZORPAY_WEBHOOK_SECRET`, `CRON_SECRET`, `EMAIL_FROM`, Upstash. Production values **not verified** | Not verified | host env | Set and verify (checklist §3) |
| OPS-03 | High | Backups and restore not verified; `db:setup` drops unknown indexes and must be run deliberately because `autoIndex` is off in production | Not verified | Atlas, `scripts/db-setup.ts` | Enable PITR (M10), test a restore, run index setup after backup |
| CONTENT-01 | High (legal/trust) | Hard-coded testimonials and figures; newsletter/contact report false success; admin dashboard, notifications and activity show sample data; "Demo mode" label | [Code] | `components/home/*`, `ContactForm.tsx`, `DashboardView.tsx`, `admin-store.ts`, `AdminSidebar.tsx` | Remove or make real |

## C. Other issues

**Medium**

| ID | Issue | Evidence |
|---|---|---|
| SEC-03 | Customer lockout after 5 wrong passwords: anyone can lock an account (correct password then refused with 423), and 423 vs 401 reveals registered emails | Verified |
| SEC-04 | Product JSON-LD not escaped (`</script>` in product text → script on the product page; needs `products:write`) | [Code] |
| SEC-05 | No CSP, frame, nosniff, referrer or permissions headers; `X-Powered-By` exposed | Verified |
| SEC-06 | Admin accounts are password-only (no 2FA) despite refund and price powers | [Code] |
| SEC-07 | `npm audit`: 2 production advisories (postcss via next; fix needs Next 16) and 10 dev advisories (3 critical in Vitest tooling); no `engines` pin | Verified |
| SEC-08 | Upstash outage silently falls back to per-process limits for customer routes | [Code] |
| PERF-02 | Expiry sweep with sequential Razorpay calls (6 s timeout each) runs inside checkout requests, repeated by concurrent shoppers | [Code]; Razorpay latency not measured |
| PERF-03 | Listing pages fully dynamic: ~30–39 renders/s per process; memory reached 1.2–1.7 GB under load | Verified |
| PERF-06 | Admin customers list ~750 ms at 3,051 users (joins every user before paginating); payments and orders lists aggregate whole collections; inventory loads all products | Verified (customers), [Code] (others) |
| FUNC-02 | Admin settings (store info, SEO, offers, featured products, section visibility) saved but ignored by the storefront; `checkout.reservationMinutes` setting ignored (always 30) | [Code] |
| FUNC-03 | No order-confirmation or shipping emails; no staff/role management API or UI | [Code] |
| FUNC-04 | Payment exceptions can't be marked resolved; a second capture on the same Razorpay attempt isn't stored as its own record (old B-03, B-06) | [Code] |
| REL-02 | A signed-in customer is silently treated as a guest when the session check fails for **any** reason other than an expired token — including a 503 `DATABASE_UNAVAILABLE`. `resolveShopper` catches every `AppError` except `TOKEN_EXPIRED`. Seen during the audit: a database timeout was followed by checkout rejecting a saved address with "Please log in to use a saved address" while the customer was signed in. Cart and wishlist can also briefly show an empty guest bag | Observed (by the owner, after a DB timeout) + [Code] `src/server/auth/shopper.ts` |
| FUNC-05 | `WELCOME10`/`FIRSTORDER` have no first-order rule; guest per-user limits are per email (old B-16) | [Code] |

**Low:** SEC-10 to SEC-18 and SEC-18b (open-redirect pattern after login, upload size not capped by the signature, admin password change unthrottled, refund sync needs only read permission, bulk route parses before auth, guest order links never expire, welcome link uses the request origin, email change unverified, admin-limiter log flood without a trusted IP header); PERF-07 (in-memory sorts, unindexed facets); PERF-08 (inline emails); share/JSON-LD image URL built by appending `&w=1200`, which breaks for Cloudinary URLs (old B-09); no `global-error.tsx`; route-level `loading.tsx` only on `/shop`.

**Informational:** SEC-19 to SEC-23 (local secrets status, data retention, CSRF model, error page, binding Node to localhost on a VPS). The 2 retired `/api/payments/razorpay/*` routes return 410 and can be deleted. The admin bundle ships mock datasets (`data/admin/*`).

---

## D. API audit

All 103 route files are inventoried in **`API-INVENTORY.md`** with method, endpoint, authentication, authorisation, validation, rate limit, database operations, external calls, cache policy and risks.

**Shared conventions**
- Every `/api/v1` route uses the same wrapper: a JSON envelope, `X-Request-Id`, `no-store` by default, and safe mapping of database errors.
- Zod validates every body, query and parameter, with per-route body caps of 0.25–256 KB.
- Pagination is limited to 100 rows.
- Origin checks and `SameSite=Strict` cookies protect against CSRF.
- Ownership is enforced on every order, address, session and cart.
- Outbound calls have timeouts.
- There are no automatic retries of non-idempotent operations. Idempotency keys exist where needed (orders, refunds, payment attempts, webhooks).

**Gaps:** public catalogue reads have no rate limit (they rely on the CDN, which a VPS lacks); the admin upload and change-password routes have none either; correlation IDs are not passed to external services; there is no inbound request timeout apart from the host limit.

---

## E. Security

See **`SECURITY-AUDIT.md`**. Summary: **0 Critical, 2 High, 7 Medium, 10 Low, 5 Informational.** Strong areas, judged against the OWASP categories: access control, cryptography, NoSQL injection, payment and webhook verification, review verification, and price and stock manipulation. Weak areas: limiter configuration and IP trust, customer lockout, missing headers/CSP, one XSS path via JSON-LD, admin 2FA, and dependency updates.

---

## F. Traffic capacity

Full method, tables and limitations are in **`PERFORMANCE-AND-SCALABILITY.md` §1–3**. Headline per-process ceilings measured on the isolated laptop build:

| Workload | Ceiling (one process) | P95 at 25 VUs | Behaviour beyond |
|---|---:|---:|---|
| Home (static) | ~175/s | 170 ms | Queues; 3.8 s at 500 VUs; 0 errors |
| Product page | ~130–220/s | 294 ms | 3.7 s at 500 VUs |
| `/shop`, audience pages | **~30/s** | 865 ms | p95 10 s at 200 VUs |
| `/search` | ~39/s | 699 ms | **100 % timeouts at 500 VUs** |
| `/categories/[slug]` | — | — | **500 on every request** |
| Listing / product APIs | 300–460/s | 69–90 ms | Linear queueing, 0 errors to 500 VUs |
| Checkout quote | ~270/s | 129 ms | 0 errors to 200 VUs |
| Order placement | **~95/s at 10 VUs** → 50/s at 200 | 300 ms | p95 6.5 s at 200; 0 oversells |
| Webhook | ~240/s | 125 ms | 0 errors to 200 VUs |
| Login | **~3.3/s** | 8.1 s | Stalls the process; 100 at once → all time out |

**First bottleneck:** password hashing. **Second:** dynamic rendering of catalogue-heavy pages. **Third:** product-document contention during order bursts. The database was not the bottleneck at this catalogue size, except for faceted search and the admin customer list.

**Limitations:** the load generator, app and database shared one laptop; the database was in memory and local; there was no CDN; external services were disabled; the admin flows above 5 VUs, review uploads, payments and refunds were not load-tested. Re-run the provided scripts (described in the performance report) against a staging deployment before relying on any number.

---

## G. Load balancing

The application **can run as multiple instances without sticky sessions.**
- Sessions, carts and wishlists are in MongoDB.
- Webhook events are claimed atomically.
- Stock and order changes use conditional updates inside transactions.
- Duplicate cron runs are harmless.

What must change first:
1. Configure Upstash for shared rate limits.
2. Take client IPs from a trusted source.
3. If self-hosting more than one instance, add a shared Next.js cache handler. Otherwise an admin edit refreshes only one instance's cached catalogue.
4. Run cron from one scheduler.

On Vercel, items 3 and 4 are handled by the platform. Architectures for one, two and many instances are in the performance report §4.

## H. Queue management

A full queue system (BullMQ) is **not needed now** and doesn't suit serverless. What is needed:
1. **Frequent cron:** expiry every 1–5 minutes.
2. **A small durable outbox for emails:** order confirmation, status, welcome. Use either a MongoDB job collection processed by the cron, or Upstash QStash.

Never queue or auto-retry payment creation, capture, refunds or order creation. Job types, payloads, retry/backoff, idempotency keys and dead-letter handling are specified in the performance report §5.

## I. Database

Connection handling is sound: one cached pool per process, fail-fast, and failed connections are not cached. Main issues:
- **Production indexes.** They exist only after a deliberate `db:setup` run, and that run drops indexes it doesn't know about.
- **Listing queries.** Facets, prefix regexes and size/colour `$expr` scan the collection. Sorts lead with an unindexed `inStock`. Categories are re-read on every API call.
- **Admin lists.** They join or aggregate entire collections on every call.
- **Hot-document contention.** Popular products slow down under order bursts.
- **Connection count.** On Vercel, keep the pool at 3–5 per instance to stay under shared-tier connection caps.

**Atlas recommendation: M10 dedicated for launch**, for point-in-time restore and no operation-rate throttle. Free and shared tiers are fine for development only. Index proposals and the reasoning behind the tier choice are in the performance report §6.

## J. Caching

- **No private data can be cached publicly.** Every personal or admin endpoint sends `no-store`, and the four public catalogue endpoints don't read cookies.
- **Stale prices can't be charged.** Checkout re-prices from MongoDB and refuses a changed total.
- **Stock badges can lag about 5–6 minutes.** Payments don't invalidate the catalogue cache.
- **Admin catalogue edits do invalidate it** (`revalidateTag`).
- **Main problem:** the catalogue snapshot is cached once and then embedded in every page (PERF-01). Its size grows with the catalogue.
- **Browser storage:** guest order access tokens are kept in `localStorage`, so they are exposed to any XSS.

See performance report §7.

## K. Error handling and failure recovery

Behaviour was traced for each failure scenario: MongoDB down or timing out, Upstash down, Razorpay down or slow, a delayed webhook, Cloudinary or Resend failures, external 429/500 responses, network loss mid-checkout, duplicate submissions, transaction conflicts, a cron run failing halfway, a restart mid-request, and concurrent updates.

- **Good:** fast 503s; idempotent replays; conditional updates; per-order transactions in cron; no stack traces or secrets in responses (the 500s from FUNC-01 showed only Next's generic error page).
- **Gaps:** no `maxTimeMS` on admin aggregates; email has no retry or outbox; the Upstash fallback is silent; nobody is alerted when cron or webhooks fail; no `global-error.tsx`.
- **Errors reported as success:** the newsletter and contact form.

Full table in the performance report appendix.

## L. Monitoring

- **Available today:** structured, redacted JSON logs with request IDs; `/api/v1/health` (database ping only); the dashboards of each provider.
- **Missing:** error tracking, alerting, per-route latency and error rates, cron heartbeats, business alerts (payment mismatch, failed refunds, deferred webhooks).

**Recommended for a small shop:**
- Sentry for errors, with PII scrubbing;
- Better Stack for uptime, heartbeats and log alerts (or UptimeRobot for uptime only);
- Vercel Observability, Atlas and Upstash dashboards.

The specific log events to alert on are listed in the deployment checklist §8.

## M. Hosting recommendation

**Vercel Pro + MongoDB Atlas M10 + Upstash Redis + Cloudinary + Resend, keeping the single Next.js application.** The code is already written for Vercel:
- its CDN cache headers;
- its client-IP headers;
- `after()`;
- the cron definitions.

Vercel Pro also gives auto-scaling for traffic spikes, instant rollback, and cron more often than daily. **Vercel Hobby is not suitable for a commercial shop** (its terms allow non-commercial use only, and cron runs at most daily).

A single VPS (Hostinger or DigitalOcean, 2 vCPU / 4 GB, Nginx/Caddy, PM2 with 2 workers, Cloudflare in front) is a valid lower-cost alternative. It needs a trusted IP header, system cron, and a shared cache handler before you add a second instance. It is a single point of failure, and you take on patching and monitoring. Multiple self-managed instances are not justified at current traffic; fixing PERF-01, PERF-03 and PERF-05 first raises per-instance capacity several-fold.

Portability notes, backup, rollback and the cost comparison are in the performance report §8.

## N. Implementation roadmap

Full table with problem, solution, files, complexity, dependencies and verification: **`RECOMMENDED-IMPLEMENTATION-ROADMAP.md`**.

| Priority | Items |
|---|---|
| **P0** (before real payments) | Fix category 500s (P0-1); Upstash + trusted IP (P0-2); expiry every 1–5 min and remove the in-request sweep (P0-3); cap unpaid orders (P0-4); remove customer lockout (P0-5); escape JSON-LD (P0-6); set webhook, cron and email secrets and register the webhook (P0-7) |
| **P1** (before launch) | Remove fake content and Demo mode; real dashboard; security headers/CSP; order emails; monitoring and CI; admin 2FA; staff accounts; connect or hide admin settings; careful production index setup; dependency updates; Low security fixes; full Test-mode rehearsal |
| **P2** (performance and scaling) | Stop embedding the catalogue; cache the listing pages; index-friendly search and filters; paginate admin lists properly; native bcrypt; asynchronous emails; shared cache handler if multi-instance; job outbox; pool and Atlas sizing; stock-out revalidation |
| **P3** (growth and AI) | Vector/natural-language search, assistant, cost controls, recommendations, data export and deletion, GST invoices, courier integration |

---

## Production readiness scorecard

Scores reflect evidence, not code quality alone. Passing tests didn't raise a score unless the behaviour was also exercised or clearly correct in code.

| Area | Score | Evidence | Status |
|---|---|---|---|
| Architecture | **6/10** | One cohesive Next.js app with a clean layering (route → guard → validation → service → model), integration-specific environment validation, and no unnecessary services. Held back by the catalogue-in-layout design and the in-request expiry sweep | Verified (build, code) |
| API reliability | **7/10** | Uniform envelopes, validation, idempotency, timeouts; 0 5xx on every working endpoint under load. Minus: category 500s, no public rate limits without a CDN, no inbound timeouts | Verified |
| Database performance | **5/10** | Fine at 85 products (2–4 ops/request, sub-ms queries). Facets, regex search and admin lists scale with collection size (customers 750 ms at 3k users); `inStock` sorts are unindexed; production indexes depend on a manual step | Partially verified |
| Frontend performance | **3/10** | 103 KB shared JS is fine, but 0.4–0.75 MB of HTML on every page, 2.9 MB `/shop` at 700 products, dynamic listings at ~30 renders/s. Core Web Vitals not measured | Verified (sizes, throughput); CWV not verified |
| Security | **6/10** | Strong core (auth, access control, injection, payments). High findings in limiter configuration and stock-hold abuse; no headers or CSP; one XSS path; no admin 2FA | Verified / [Code] |
| Authentication | **7/10** | Rotation with reuse detection, immediate revocation, uniform reset flow, the admin limiter fixed. Minus: customer lockout DoS and enumeration (reproduced), no 2FA, bcrypt throughput | Verified |
| Payment integrity | **8/10** | Single idempotent completion path, signature and re-fetch verification, webhook de-duplication, refund locks and keys; earlier bugs fixed; strong tests. Not exercised against real Razorpay here; minor gaps B-03/B-06 | Partially verified (code + 743 tests; no live gateway) |
| Inventory reliability | **8/10** | 5,580 concurrent orders, 0 oversells, ledger exactly consistent. Minus: daily expiry, stock-hold abuse | Verified |
| Error handling | **6/10** | Safe failures and recovery paths; no leaks. Minus: silent fallbacks, no email outbox, no alerting, fake success on two forms | Partially verified |
| Traffic scalability | **3/10** | Measured per-process ceilings are low for dynamic pages and logins; a login burst stalls the process; payload grows with the catalogue | Verified |
| Load-balancing readiness | **6/10** | Stateless sessions, atomic claims, conditional updates, safe duplicate crons. Needs Upstash, trusted IP and (self-hosted) a shared cache handler | [Code] |
| Queue readiness | **3/10** | No job system or outbox; daily cron; emails inline or `after()`; good idempotency foundations to build on | [Code] |
| Monitoring | **2/10** | Good structured logs and a health check; no error tracking, alerts, APM or heartbeats | Verified (absence) |
| Backup and recovery | **2/10** | No backup or restore evidence; tier unknown; destructive index script; app-level rollback depends on host | Not verified |
| Deployment readiness | **4/10** | Build passes and environment validation is excellent, but cron is daily, key secrets are unset locally, there is no CI, no `engines` pin, category pages fail, and production configuration is unverified | Partially verified |
| AI readiness | **5/10** | Server-only secrets, env groups, streaming-capable route handlers, reusable guards. Needs per-user budgets (Upstash), a job system for embeddings, and vector search | [Code] |

**Status overview:**
- **Verified:** build, test suite, load behaviour of storefront/API/checkout/orders/webhook/login, oversell protection, the category 500s, payload sizes, limiter spoofing, customer lockout and enumeration, security headers.
- **Partially verified:** payments, refunds and error recovery (code and unit tests, no live gateway); database scaling (seed volume and a synthetic 700–1,100-product catalogue).
- **Not verified:** live Razorpay, Cloudinary, Resend and Upstash; the Vercel or VPS deployment; Atlas tier, backups and network rules; Core Web Vitals; accessibility; real-browser behaviour (no browser test was run in this audit).
- **Failed:** `/categories/[slug]`.

---

*Audit complete. No application code, data, environment or hosting was changed. Waiting for your approval before any fix is made.*
