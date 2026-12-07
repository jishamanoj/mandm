# M&M Collections — performance and scalability

Audit date: 2 December 2026 · Branch `mm-01` at `0a4b736` · Audit only: no application code changed.

## 1. What was tested, and what these numbers mean

**Environment (isolated, nothing real touched)**

| Item | Value |
|---|---|
| Machine | Windows 11 laptop, Intel i5-11400H (6 cores / 12 threads), 15.6 GB RAM |
| App | `next build` + `next start` (production mode), **one Node.js 24 process**, port 3200, `NODE_ENV=production` |
| Database | Throwaway `mongodb-memory-server` single-node replica set (MongoDB 8.2, in-memory, same machine), indexes built with `db:setup`, seeded with `db:seed`: 85 products, 794 variants, 1,575 units, 32 categories; plus 3,051 test customers |
| External services | Razorpay, Cloudinary, Resend, Upstash credentials **blanked**; the server's own start-up log confirmed all four "not configured". A test-only webhook secret was set so signed webhooks could be exercised. No payment, refund, email or upload left the machine |
| Load generator | Custom Node script on the **same machine**: closed-loop virtual users (each sends the next request as soon as the previous one returns — no think time), 15 s per step for read paths, 12 s for write paths, 15 s client timeout |
| Client identity | Each virtual user sent its own `X-Forwarded-For` value (and, for checkout/login, a fresh one per iteration) so per-IP limits didn't hide capacity. That this works at all is security finding SEC-01 |
| Metrics | Latency percentiles and status codes per endpoint (client side); Node and mongod CPU/RAM sampled every second via `Get-Process`; MongoDB `serverStatus` op counters and connection count; MongoDB profiler for operations ≥ 25 ms |

**Limits of these measurements — read before using them**

- One laptop process is not production. A Vercel function or a VPS vCPU is usually slower per core than this laptop; Vercel also runs many instances in parallel and serves static pages from its CDN, which this test did not have.
- The database was in memory on the same machine (no network latency, no Atlas throttling). Real Atlas round-trips add ~1–5 ms each within a region, and shared Atlas tiers cap operations per second.
- The load generator shared the CPU with the server and database, so ceilings are conservative for CPU-heavy pages.
- External-service latency (Razorpay, Cloudinary, Resend, Upstash) was **not measured**; those code paths were short-circuited by "not configured". In production each Upstash rate-limit check adds a network round-trip (~5–30 ms) to most API calls.
- "VUs" are concurrent closed-loop clients, not website visitors. A real visitor pauses for seconds between clicks; as a rough rule, 1 VU of closed-loop load ≈ 10–30 real concurrent shoppers on cached pages.
- Not tested: review submission and image upload signing/confirmation (need Cloudinary), real payment verify/capture and refunds (need Razorpay), email sending, the admin dashboard beyond 5 VUs (the admin sign-in limiter correctly refused repeated sign-ins from one test account), production on Vercel or a VPS.

## 2. Results

`RPS` = completed requests per second. Times in milliseconds. `Err %` counts 5xx and timeouts. `CPU %` is per one core (Node uses extra threads for gzip and garbage collection, so it can exceed 100). `DB ops/req` from MongoDB counters. Every row is a real run; nothing is extrapolated.

### 2.1 Storefront pages

| Page | VUs | RPS | Avg | P50 | P90 | P95 | P99 | Err % | Node CPU % | Node RAM MB | DB ops/req | HTML per response |
|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|
| `/` home (static, 1-min ISR) | 5 | 140 | 36 | 34 | 44 | 47 | 54 | 0 | 242 | 259 | 0 | 751 KB |
| | 10 | 161 | 62 | 61 | 75 | 80 | 96 | 0 | 268 | 291 | 0 | |
| | 25 | 174 | 143 | 142 | 161 | 170 | 199 | 0 | 272 | 335 | 0 | |
| | 50 | 171 | 290 | 292 | 324 | 343 | 393 | 0 | 264 | 345 | 0 | |
| | 100 | 178 | 557 | 542 | 651 | 682 | 821 | 0 | 273 | 429 | 0 | |
| | 200 | 175 | 1,133 | 1,138 | 1,328 | 1,340 | 1,529 | 0 | 248 | 531 | 0 | |
| | 500 | 164 | 2,957 | 2,921 | 3,554 | 3,796 | 3,990 | 0 | 235 | 856 | 0 | |
| `/product/[slug]` (rendered once, then cached) | 5 | 85 | 59 | — | — | 142 | 261 | 0 | 153 | 694 | 0 | ~507 KB |
| | 25 | 127 | 197 | — | — | 294 | 310 | 0 | 190 | 693 | 0 | |
| | 100 | 132 | 725 | — | — | 1,579 | 1,825 | 0 | 198 | 727 | 0 | |
| | 500 | 218 | 2,195 | — | — | 3,673 | 3,889 | 0 | 255 | 826 | 0 | |
| `/shop` (dynamic) | 5 | 31 | 162 | 160 | 170 | 182 | 255 | 0 | 129 | 852 | 4 | 550 KB |
| | 10 | 32 | 317 | 316 | 332 | 346 | 495 | 0 | 129 | 851 | 4 | |
| | 25 | 31 | 812 | 816 | 842 | 865 | 1,181 | 0 | 141 | 798 | 4 | |
| | 50 | 31 | 1,612 | 1,593 | 1,696 | 1,702 | 1,709 | 0 | 144 | 862 | 4 | |
| | 100 | 30 | 3,306 | 3,289 | 3,453 | 3,459 | 3,467 | 0 | 144 | 1,032 | 4 | |
| | 200 | 30 | 6,566 | 6,567 | 7,006 | **10,005** | 11,015 | 0 | 150 | 1,224 | 4 | |
| `/women?category=` (dynamic audience listing) | 5 | 29 | 170 | — | — | 206 | 265 | 0 | 141 | 570 | 4 | |
| | 25 | 29 | 864 | — | — | 1,045 | 1,266 | 0 | 155 | 604 | 4 | |
| | 100 | 29 | 3,452 | — | — | 5,483 | 6,010 | 0 | 158 | 662 | 4 | |
| `/search?q=` (dynamic, searches the embedded catalogue) | 5 | 39 | 128 | — | — | 158 | 206 | 0 | 126 | 1,316 | 0 | |
| | 25 | 39 | 637 | — | — | 699 | 1,047 | 0 | 131 | 1,292 | 0 | |
| | 100 | 37 | 2,666 | — | — | 2,841 | 4,005 | 0 | 144 | 1,334 | 0 | |
| | 200 | 28 | 7,098 | — | — | 7,347 | 7,790 | 0 | 147 | 1,497 | 0 | |
| | 500 | 33 | 15,074 | — | — | 15,111 | 15,115 | **100** (all timed out) | 135 | 1,693 | 0 | |
| `/categories/[slug]` | 5 | 58 | 87 | 86 | 94 | 97 | 122 | **100** (HTTP 500 on every request) | 110 | 906 | 0 | 2 KB error page |

### 2.2 Public catalogue APIs (no CDN in this test)

| Endpoint | VUs | RPS | Avg | P95 | P99 | Err % | Node CPU % | mongod CPU % | DB ops/req |
|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|
| `GET /api/v1/products` sort + page | 5 | 430 | 12 | 15 | 20 | 0 | 117 | 89 | 3 |
| | 50 | 424 | 118 | 132 | 148 | 0 | 113 | 80 | 3 |
| | 500 | 428 | 1,142 | 1,199 | 1,492 | 0 | 128 | 81 | 3 |
| … size + price + `search` + facets | 5 | 304 | 16 | 23 | 37 | 0 | 109 | 169 | 4 |
| | 50 | 314 | 158 | 184 | 201 | 0 | 112 | 170 | 4 |
| | 500 | 314 | 1,549 | 1,653 | 1,947 | 0 | 126 | 165 | 4 |
| … `q=` text search | 5 | 458 | 11 | 14 | 18 | 0 | 113 | 107 | 3 |
| | 500 | 434 | 1,126 | 1,276 | 1,486 | 0 | 123 | 95 | 3 |
| `GET /api/v1/products/[ref]` | 5 | 428 | 12 | 15 | 17 | 0 | 109 | 39 | 2 |
| | 500 | 413 | 1,180 | 1,244 | 1,538 | 0 | 128 | 38 | 2 |

The faceted search is the only read where MongoDB used more CPU than Node (≈1.7 cores): its facet aggregate and prefix regexes scan the whole collection. At 85 products that costs 4–30 ms; it grows linearly with the catalogue.

### 2.3 Cart, checkout, orders, webhooks

| Flow / endpoint | VUs | RPS | Avg | P95 | P99 | 4xx | 5xx | Node CPU % | DB ops/req |
|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|
| `POST /checkout/validate` (buy-now, fresh guest each time) | 5 | 267 | 19 | 27 | 32 | 0 | 0 | 106 | 2 |
| | 25 | 277 | 90 | 129 | 151 | 0 | 0 | 103 | 2 |
| | 100 | 264 | 377 | 482 | 522 | 0 | 0 | 105 | 2 |
| | 200 | 217 | 913 | 982 | 1,374 | 0 | 0 | 105 | 2 |
| **Order placement** `POST /checkout/orders` (validate → order → status, fresh guest each time) | 5 | **81** | 36 | 53 | 65 | 2 | 0 | 106 | ≈3 per request in the flow |
| | 10 | **95** | 54 | 73 | 91 | 1 | 0 | 104 | |
| | 25 | 72 | 201 | 300 | 374 | 14 | 0 | 104 | |
| | 50 | 56 | 555 | 888 | 1,306 | 13 | 0 | 106 | |
| | 100 | 57 | 1,122 | 2,227 | 3,282 | 27 | 0 | 102 | |
| | 200 | 50 | 2,657 | **6,503** | 10,259 | 37 | 0 | 107 | |
| `POST /cart/items` + `GET /cart` (pairs/s) | 5 | 91 | 37 / 17 | 66 / 28 | 78 / 34 | 389¹ | 0 | 103 | 2.4 |
| | 25 | 102 | 157 / 86 | 243 / 125 | | 417¹ | 0 | 106 | |
| | 100 | 94 | 666 / 387 | 1,057 / 517 | | 402¹ | 0 | 108 | |
| | 500 | 109 | 3,104 / 1,270 | 5,074 / 2,443 | | 492¹ | 0 | 108 | |
| `POST /payments/razorpay/webhook` (signed `payment.failed`, unknown order) | 5 | 153 | 32 | 50 | 65 | 0 | 0 | 77 | 4 |
| | 25 | 256 | 97 | 125 | 135 | 0 | 0 | 104 | |
| | 200 | 240 | 820 | 898 | 1,157 | 0 | 0 | 95 | |

¹ 409 "only N left / quantity limit" when the same guest kept adding units — the business rule working, not a failure.
Order 4xx are 409 `CART_CHANGED`: two buyers raced for the last units and the loser was told to retry. **5,580 orders were placed across these runs; afterwards no variant had negative availability, and reserved units exactly equalled the units held by pending orders (677 = 677).** Order throughput falls as concurrency rises because buyers of the same product contend on the same product document (all variants live in one document) and the transactions retry.

### 2.4 Authentication and admin

| Endpoint | VUs | RPS | Avg | P95 | P99 | Errors | Node CPU % |
|---|---:|---:|---:|---:|---:|---|---:|
| `POST /api/v1/auth/login` (valid credentials, fresh IP each time) | 2 | **3.2** | 623 | 694 | 898 | 0 | 98 |
| | 5 | **3.3** | 1,516 | 1,829 | 1,926 | 0 | 98 |
| | 10 | **3.4** | 2,938 | 4,450 | 4,466 | 0 | 99 |
| | 25 | **3.5** | 6,960 | 8,126 | 8,126 | 0 | 101 |
| | 100 (one login each, earlier run) | — | — | 15,017 | — | **100 % timed out** | — |
| Unrelated `GET /api/v1/products/[ref]`, 2 VUs, **alone** | 2 | 281 | — | 12 | — | 0 | |
| … **while 25 logins are in progress** | 2 | **0.9** | 3,312 (p50) | **4,293** | — | 0 | |
| Admin lists (5 VUs, one admin): products / orders / payments / inventory | 5 | 3–4 each | 23–31 | 37–55 | | 0 | |
| `GET /api/v1/admin/customers` (3,051 users) | 5 | 2.7 | **748** | 853 | 905 | 0 | (mongod 202 %) |

Login throughput is flat at ~3.3 per second whatever the concurrency: each login runs a bcrypt cost-12 comparison in **pure JavaScript (`bcryptjs`) on Node's single main thread** (~300 ms of CPU). While it runs, nothing else in that process makes progress — so 25 people signing in at once made an unrelated product request ~350× slower. Registration, password change and admin login have the same cost. The admin customers list spent ~725 ms per call inside MongoDB (profiler), because it joins every user to their orders before paginating.

### 2.5 Catalogue growth (synthetic products in the throwaway database)

Existing products were cloned with unique slugs/SKUs to grow the catalogue, then the cached snapshot was allowed to refresh on its normal 5-minute timer.

| Products | Cached snapshot entry | `/shop` HTML (raw / gzip) | `/shop` at 10 VUs | `/search` at 10 VUs |
|---:|---:|---:|---|---|
| 85 (seed) | 174 KB | 550 KB / 80 KB | 32 pages/s, p95 346 ms | 39 pages/s, p95 302 ms |
| 700 | **1.36 MB** (≈1.95 KB per product) | **2.94 MB / 125 KB** | **5.3 pages/s, p50 1.88 s, p95 1.95 s** | **5.0 pages/s, p95 2.38 s** (3.3 MB pages) |
| 1,100 | **2.14 MB → refused**: Next logged `Failed to set Next.js data cache … items over 2MB can not be cached (2137282 bytes)` 107 times in ~30 s, i.e. on every render | 2.94 MB / — | **4.4 pages/s, p50 2.24 s, p95 2.48 s** | — · product page at 10 VUs: **4.0 pages/s, p50 2.59 s, p95 3.37 s** (was 116 pages/s at 85 products) |

Static pages (home, policy pages) were still serving their earlier render during this test; once they regenerate they carry the same embedded catalogue and grow the same way.

## 3. Capacity, bottlenecks and safe operating range

**First bottleneck: password hashing (bcryptjs on the main thread).** About 3 logins/s per process; a burst of ~10–25 concurrent logins degrades the whole storefront on that process for seconds. On Vercel, each concurrent login may land on its own instance, which softens this; on one VPS process it is the first thing to fail.

**Second: dynamically rendered listing pages.** `/shop`, the audience pages, `/new-arrivals`, `/best-sellers`, `/search` top out at ~30–39 pages/s per process, with p95 > 1 s from 50 VUs. The cost is server rendering of a ~550 KB page that includes the whole catalogue, not the database (4 indexed queries).

**Third: order placement under contention** peaks at ~95 orders/s at 10 concurrent buyers and declines to ~50/s at 200 (p95 6.5 s), still with zero oversells. That is far above a small shop's real order rate.

**Static/cached pages** (home, product, policies) top out at ~130–220 responses/s per process, limited by pushing 0.4–0.75 MB of HTML per response. On Vercel these are served from the CDN, so origin capacity matters less — but each visitor still downloads 60–90 KB gzipped of catalogue they mostly don't need.

**APIs** (listing, detail, checkout quote, webhook) sustain 240–460 req/s per process with zero errors to 500 VUs; latency grows linearly with queueing.

**Safe operating range for one Node process like this one** (p95 under ~1 s, no errors), using the measured data:

| Traffic shape | Safe up to | Limited by |
|---|---|---|
| Browsing dynamic listing pages | ~25–30 pages/s (≈10 closed-loop VUs) | render + catalogue payload |
| Browsing cached pages / product APIs | ~150 pages/s, ~400 API req/s | HTML size / CPU |
| Checkout + order placement | ~70–90 orders/s at ≤25 concurrent buyers | product-document contention |
| Logins / registrations | **~3/s, and ≤ 2–3 at the same moment** before other traffic suffers | bcryptjs |

Translated very roughly into real shoppers (who pause between clicks), one process comfortably serves a few hundred simultaneous browsing shoppers **as long as logins stay sparse**. These figures do **not** show that the site supports 500 or 1,000 concurrent users: at 500 VUs every page type queued for seconds, and `/search` timed out completely. Claims above the tested range need a test on the real host.

### 3.1 Key performance findings

| ID | Severity | Finding | Evidence |
|---|---|---|---|
| PERF-01 | High | Store layout embeds the **entire catalogue** (all products with variants, images, descriptions) in every storefront page, including policy pages: 751 KB home, 550 KB shop, 507 KB product, 433 KB privacy policy (62–86 KB gzipped) at 85 products; grows ~4–5 KB per product | [Measured] sizes; `components/layout/StoreChrome.tsx`, `CatalogProvider.tsx` |
| PERF-04 | **High** | The cached catalogue snapshot grows ~1.95 KB per product and exceeds Next.js's 2 MB data-cache item limit at about **1,050 products**. From then on it is never cached: every storefront render re-reads the whole catalogue from MongoDB and serialises it into the page. At 1,100 products product pages fell from ~116 to 4 pages/s and `/shop` to 4.4 pages/s at 10 VUs. This is a cliff, not a gradual slowdown | [Measured] §2.5; server log |
| PERF-05 | High | bcryptjs cost 12 blocks the event loop: ~3.3 logins/s per process; concurrent logins stall unrelated traffic | [Measured] §2.4 |
| PERF-03 | Medium | Listing pages (`/shop`, audiences, new arrivals, best sellers, search) are fully dynamic: ~30–39 renders/s per process, server memory grew to 1.2–1.7 GB under load | [Measured] |
| PERF-02 | Medium | Every checkout quote and order placement first runs the unpaid-order expiry sweep (up to 5 orders, each possibly needing Razorpay round-trips of up to 6 s, sequential, no deadline). Concurrent shoppers repeat the same sweep. Not measured (Razorpay disabled) | [Code] `checkout.service.ts` `releaseExpiredHolds` |
| PERF-06 | Medium | Admin customers (~750 ms at 3k users) and payments lists join every row before paginating; orders list re-aggregates the whole collection per call; inventory loads every product | [Measured] customers; others [Code] |
| PERF-07 | Low | Product listing sorts lead with `inStock`, which no index covers → in-memory sorts; facets and regex search scan the collection | [Code] + profiler (facet commands 33–40 ms) |
| PERF-08 | Low | Emails awaited inline in register/password change (up to 10 s added if Resend is slow) | [Code] |
| FUNC-01 | **Critical (functional)** | `/categories/[slug]` returns HTTP 500 on every request in the production build | [Measured] 868/868 requests 500; server log `DYNAMIC_SERVER_USAGE`; route has no prerendered paths in `prerender-manifest.json` |

## 4. Load balancing and horizontal scaling

### 4.1 State inventory

| Item | Where | Shared across instances? | Effect with 2+ instances |
|---|---|---|---|
| Sessions (customer + admin) | MongoDB `sessions`, checked on every request | **Yes** | No sticky sessions needed |
| Access/refresh tokens | Stateless JWT + MongoDB rotation | Yes | Fine |
| Guest cart/wishlist identity | HttpOnly cookie + MongoDB | Yes | Fine |
| Customer-facing rate limits | Upstash if configured, **else process memory** | Only with Upstash | Without Upstash each instance has its own budget; counters reset on restart (SEC-01) |
| Admin sign-in limiter | Upstash; memory only in dev / opt-in local | Yes in production | Refuses sign-in (503) without Upstash — correct |
| Env validation cache, Mongo connection | `globalThis` per process | n/a | Fine (each instance has its own pool) |
| Next.js Data Cache (`unstable_cache` catalogue/homepage snapshot) and Full Route Cache (ISR pages) | Vercel: shared, platform-managed. Self-hosted: **each instance's local disk/memory** | Vercel yes / self-host **no** | Self-hosted: `revalidateTag("catalog")` after an admin edit refreshes only the instance that served the edit; others show old prices/names until their 5-minute timer. Needs a shared `cacheHandler` |
| Uploaded files | Cloudinary | Yes | No local storage anywhere |
| Background work | `after()` (password reset email) runs in the same process after the response | Per process | Lost if that process dies before it finishes |
| Cron | Vercel Cron calls one URL once; self-host: whatever scheduler you configure | — | Jobs are safe to run concurrently (conditional updates, see below) |

### 4.2 Answers

| Question | Answer | Evidence |
|---|---|---|
| Can the app run on two or more instances? | **Yes**, once Upstash is configured, and (if self-hosted) a shared Next cache handler is added | [Code] |
| Can a load balancer distribute requests? | Yes; round-robin is fine | [Code] |
| Sessions shared safely? | Yes, MongoDB-backed, revocation checked per request | [Code] |
| Rate limits shared? | Only with Upstash (and with a trusted IP source) | [Code] + [Measured] spoofing |
| Can duplicate cron jobs run? | They can, and it is safe: expiry only touches `pending_payment` + `stockReleased:false` orders via conditional updates inside transactions; refund sweep is idempotent; media cleanup re-checks references. Duplicates only waste Razorpay calls | [Code] |
| Can the same webhook be processed simultaneously? | No double effect: the event is claimed through a unique `(provider, eventId)` insert; a stuck "processing" claim is retaken only after 5 minutes; all payment completion goes through one idempotent transaction | [Code] |
| Two customers buying the final unit? | Safe: reservation is an optimistic `$elemMatch` on the exact `stock`/`reserved` values inside a transaction; the loser gets 409 `CART_CHANGED`. Measured: no oversell under 50 concurrent buyers (see §2) | [Code] + [Measured] |
| Two instances updating the same order? | Safe: every status move is `updateOne({_id, status: from})` and fails with 409 if another writer got there first; payment completion requires `razorpayPaymentId: null` | [Code] |
| Instance-specific functionality? | Only the self-hosted caches and `after()` work | [Code] |
| Sticky sessions required? | **No** | [Code] |

### 4.3 Recommended architectures

| Stage | Architecture | When it becomes necessary |
|---|---|---|
| **A. One instance** (today) | Vercel Pro (serverless, auto-scaling, CDN) **or** one VPS: Nginx/Caddy → one `next start` process (PM2), Cloudflare in front for static assets. Atlas, Upstash, Cloudinary, Resend, Razorpay as managed services | Launch. On a VPS, one Node process handles roughly the per-process numbers in §2 |
| **B. Two instances** | VPS: two Node processes (PM2 cluster or two small VMs) behind the proxy/load balancer; **requires** Upstash and a shared Redis `cacheHandler`; cron from one external scheduler. Vercel: nothing to do (it already runs many instances) — but cap `MONGODB_MAX_POOL_SIZE` | When one process's CPU stays above ~60 % at normal peak, or for zero-downtime deploys on a VPS |
| **C. N instances behind a load balancer** | Managed LB (DigitalOcean/AWS) → N stateless containers; shared Redis cache handler; Atlas dedicated tier sized for N × pool connections; CDN for HTML of static/ISR pages | Sustained traffic beyond what 2 processes handle, or marketing spikes. On Vercel this is automatic |

Do not split into microservices: no component has a scaling profile different enough to justify it. The heavy parts (page rendering, bcrypt) scale with more instances of the same app.

## 5. Background jobs and queues

### 5.1 Current asynchronous work

| Work | How it runs today | Problem |
|---|---|---|
| Unpaid-order expiry + stock release | Daily cron; plus a 5-order sweep inside every checkout quote and order placement | Daily is far too slow for 30-minute holds; the in-request sweep adds Razorpay latency to shoppers and is repeated by concurrent requests (PERF-02) |
| Deferred refund webhooks | Re-tried on redelivery, on payment completion, and by the cron sweep | Fine once cron runs frequently |
| Password-reset email | `after()` | Fine; lost only if the process dies |
| Welcome / password-changed emails | Awaited inline | Adds up to 10 s to the response |
| After-sales emails | Inline, never fail the action | Fine |
| Order confirmation / shipping emails | **Do not exist** | — |
| Cloudinary cleanup (orphan uploads, replaced images) | Daily cron; inline cleanup after product delete | Fine; hourly would be better |
| Refund creation | Synchronous admin request with lock + idempotency key | Correct; must **not** be blindly retried by a queue |

### 5.2 Is a queue necessary?

**Not yet a full queue system.** What is needed now is (1) frequent cron (every 1–5 min) and (2) a small durable "outbox" for emails. BullMQ needs a long-lived worker process and a Redis connection using the native protocol; it does not fit Vercel serverless, and Upstash's REST API is not what BullMQ uses (Upstash's TCP endpoint can work with BullMQ on a VPS, but command-based billing makes BullMQ's polling expensive). Recommended:

- **On Vercel:** a MongoDB-backed job collection processed by an every-minute cron route, or **Upstash QStash** (HTTP push with retries, delays, dead-letter queue) calling an idempotent route.
- **On a VPS:** the same MongoDB job collection processed by a small loop in a separate PM2 process, or BullMQ on a self-hosted Redis.

### 5.3 Proposed jobs (MongoDB `jobs` collection or QStash)

| Job type | Payload | Retry policy | Max attempts | Idempotency / duplicate protection | Notes |
|---|---|---|---|---|---|
| `email.order_confirmation` | `{ orderId }` | exponential 1 min → 2 → 4 … cap 1 h | 8 | unique key `order:<id>:confirmation`; Resend `Idempotency-Key` same value | Enqueued **inside** the `completePayment` transaction (outbox), sent after commit |
| `email.order_status` | `{ orderId, status }` | as above | 8 | `order:<id>:status:<status>` | |
| `email.welcome`, `email.password_changed` | `{ userId }` | as above | 5 | `user:<id>:<event>:<yyyymmdd>` | Removes inline latency |
| `order.expire_sweep` | none (cron tick) | next tick | ∞ | conditional updates already make it idempotent | Keep as cron, not as queued jobs |
| `media.cleanup` | none / `{ publicId }` | 15 min backoff | 5 | delete is idempotent ("not found" = success) | |
| `refund.reconcile` | `{ paymentId, refundId }` | 10 min → 1 h | 10 | read-only sync from Razorpay | **Never** a job that *creates* a refund; creation stays an admin action |

Common rules: status (`queued → running → done | failed | dead`), `lockedUntil` lease so a crashed worker's job is retaken, `attempts`, `lastError` (sanitised), `runAfter` for backoff; dead jobs surface in admin and alert; worker concurrency 1–5 per type; on shutdown stop claiming and let the lease expire. Monitor queue depth and oldest-job age.

### 5.4 Payment rules

Never queue or auto-retry: Razorpay order creation for a store order (already guarded by a lock and attempt reuse), payment capture outside `captureIfAuthorized`, refund creation, or order creation. Webhooks and jobs interact safely today because every state change is a conditional update (paid only if `razorpayPaymentId` is null; release only if `pending_payment` and not released), so concurrent webhook + cron + browser verify converge on one outcome — this is covered by existing tests (`payment-replay`, `payment-integrity`, `cron-expiry`).


## 6. MongoDB

### 6.1 Connection handling

| Check | Finding |
|---|---|
| Pooling / reuse | One cached Mongoose connection per process (`globalThis`), `maxPoolSize` from env (default 10), `minPoolSize 0`, idle sockets closed after 60 s. Good for both serverless and VPS |
| Leaks | None found; route handlers never disconnect; scripts disconnect |
| Failure behaviour | `bufferCommands:false` + 8 s server-selection timeout → fast 503 `DATABASE_UNAVAILABLE`; a failed connect is not cached, the next request retries |
| Connection limits | Each Vercel instance holds up to `MONGODB_MAX_POOL_SIZE` connections. 100 warm instances × 10 = 1,000 connections, above the 500 cap of Atlas's free/shared tiers. Use 3–5 on Vercel |
| Indexes in production | `autoIndex` is **off** in production; indexes exist only after `npm run db:setup`, which also **drops** indexes not defined in the schemas |
| Measured | Max 15–16 connections from one process during the whole test (pool 10 + monitoring) |

### 6.2 Query patterns (measured ops per request at 85 products)

| Request | MongoDB operations | Index use |
|---|---|---|
| `GET /api/v1/products` (sort/page) | 3: `categories.find` (all, uncached), `products.find` sort/skip/limit, `countDocuments` | `{status, visible, audience, category, pricePaise}` etc. Sort keys lead with `inStock` which is **not** in any index → in-memory sort of all matches (fine at 85, costly at 10k) |
| …with `search`, `sizes/colors`, `facets` | +1 `$facet` aggregate over every active product, `$unwind` of variants | Prefix regexes on several fields and `$expr` over `variants` cannot use indexes → collection scan |
| `q=` text search | `$text` | `product_text` index ✓ |
| Product page / API detail | `products.findOne` by slug/legacyId/_id + categories + cached snapshot | Unique indexes ✓ |
| Store layout (every page) | Cached snapshot; on miss: all categories + all active products | Full collection read |
| Cart / wishlist | owner lookup + product reads | Unique partial indexes ✓ |
| Checkout validate | expiry sweep query + products by `_id` | `pending_reservation_expiry` partial index ✓ |
| Place order | transaction: products, coupon, per-variant `updateOne` with `$elemMatch`, ledger insert, order insert, cart update | `variants.sku` unique ✓; **hot-document contention** on a popular product (all variants live in one document) |
| Admin customers | `users.aggregate` with a `$lookup` into `orders` **for every matching user** before `$skip/$limit` | `orders.{user, createdAt}` used per user, but cost is O(users) per page view |
| Admin payments | `$lookup` order for **every** payment before pagination; plus a full-collection status aggregate | O(payments) |
| Admin orders | find + count + **two full-collection aggregates** per call | O(orders) |
| Admin inventory | **all** non-archived products loaded, flattened, paginated in memory | O(products × variants) |

No N+1 loops were found in request paths (lookups are batched with `$in`). Transactions are short and only touch the documents being changed.

### 6.3 Index recommendations (additive; build in a maintenance window, never via an unreviewed `db:setup` on production)

| Index | Improves | Query |
|---|---|---|
| `products {status:1, visible:1, audience:1, inStock:-1, soldCount:-1}` (and similar for `publishedAt`, `pricePaise`) | Default "featured/newest/price" listing sorts that lead with `inStock` | `listProducts` sort keys |
| `products {status:1, visible:1, "variants.size":1}` / `"variants.color.name"` — or better a denormalised `availableOptions: ["S|Red", …]` multikey field kept in step with stock | Size/colour filters | `availableVariant` `$expr` |
| `orders {status:1, stockReleased:1, reservationExpiresAt:1}` partial on `pending_payment` (replace the current single-field partial) | Expiry sweep with its sort | `expireStaleOrders` |
| `orders {user:1, paymentStatus:1, createdAt:-1}` | Customer stats lookup and "My orders" | admin customers `$lookup`, `listCustomerOrders` |
| `payments {order:1, razorpayPaymentId:1}` | after-sales refund summaries, review eligibility | `refundsFor`, `heldPayment` |
| `return_requests {order:1, itemId:1}` already exists ✓; consider `{user:1, createdAt:-1}` | Customer return history | after-sales |

Unnecessary indexes: `orders {createdAt:-1}` overlaps `{status, createdAt}` / `{paymentStatus, createdAt}` only for unfiltered sorts — keep. `payments {createdAt:-1}` similar. No clearly redundant index found.

### 6.4 Atlas tier

The current tier is not visible to this audit. Measured database work per request (from MongoDB `serverStatus` counters during the tests, see §2): ~3 operations per listing API call, ~4 per `/shop` render, ~0 for cached static pages, and roughly 15–25 per order placement (transaction). Using those:

| Atlas tier (check current limits on Atlas's site) | Practical ceiling for this app | Verdict |
|---|---|---|
| M0 Free (operation-rate capped, ~100 ops/s; 500 connections; no backups) | ~30 uncached listing requests/s, or ~5 orders/s | Development only. No backups → not for production |
| Flex (shared, capped ops/s, 500 connections, daily snapshots) | A few hundred light ops/s | Acceptable for a soft launch if cached pages dominate; watch throttling |
| **M10 dedicated** (2 vCPU, 2 GB RAM, continuous backup available) | Thousands of indexed ops/s; the app's own CPU is the earlier limit | **Recommended for launch** with real payments (point-in-time restore, Performance Advisor, no op-rate throttle) |
| M20+ | — | When the working set (products + recent orders + sessions + carts) exceeds ~1 GB, or admin aggregates become slow |

These are estimates from measured per-request operation counts multiplied by traffic; they are not measurements on Atlas.

## 7. Caching and CDN

| Layer | What is cached | Correctness |
|---|---|---|
| Next Data Cache | `getCatalogSnapshot` (all visible categories + active products, 300 s, tag `catalog`), homepage data (tag `homepage`) | Admin catalogue writes call `revalidateTag`. Payments/stock changes do not, so `inStock` badges can lag ≤ 5 min (+CDN). **Item limit 2 MB** — see PERF-04 |
| Full Route Cache | Static/ISR pages: `/` (revalidate 1 min), `/about`, `/categories`, policies, `/cart`, `/wishlist`, `/login` etc. (5 min); `/product/[slug]` rendered on demand then cached | Product pages carry stock badges from the snapshot; the purchase box re-reads live stock in the browser (`use-live-product`) |
| Dynamic pages | `/shop`, `/women`, `/men`, `/kids`, `/home-living`, `/new-arrivals`, `/best-sellers`, `/search`, `/checkout`, `/track-order`, `/order-success`, `/mm-hub/customers/[id]`, `/mm-hub/orders/[id]` | Rendered per request (PERF-03) |
| Broken | `/categories/[slug]` | 500 on every request (FUNC-01) |
| HTTP / CDN | Public API: products list `s-maxage=30, swr=30`; product detail and categories `s-maxage=60, swr=300`; everything else `no-store` (set by `withApi`) | Private data can't be cached publicly: every customer/admin/order/payment/cart response is `no-store`, and none of the public routes read cookies. **No leak path found** [Code] |
| Router Cache (browser) | Next 15 defaults (dynamic pages not reused; static 5 min) | Fine |
| Browser storage | `localStorage`: coupon code, guest order references **with their access tokens** (`mm-orders`); `sessionStorage`: audience, buy-now item | Guest order tokens in `localStorage` are readable by any XSS (ties to SEC-04/05) |
| Redis/Upstash | Rate-limit counters only | No data caching |
| Mongo | No query cache | — |

Stale prices: the checkout always re-prices from MongoDB and refuses a changed total (409 `PRICE_CHANGED`), so a stale page can never charge a stale price. Stale stock: shown up to ~6 minutes; checkout refuses.

Recommended policies: product listing API `s-maxage=30–60, swr=60`; product detail `s-maxage=60, swr=300` (as now); images via Cloudinary/`next/image` loader with `immutable` long cache; stock/availability via a small uncached endpoint per product (as `use-live-product` does); customer-specific endpoints `private, no-store` (as now).

## 8. Hosting and deployment

### Current deployment configuration found

- `vercel.json`: two daily crons. No `next.config.ts` output mode (`standalone` not set), no `engines`, no Dockerfile, no CI, no PM2/Nginx config. `next.config.ts` uses a custom image loader (no Next image optimisation server needed — good for any host).
- Runtime: Node.js runtime on every API route; middleware on the Edge runtime (admin page guard only). `after()` used once. No WebSockets, no filesystem writes at runtime, no native modules (bcryptjs is pure JS).
- Production build **passes** [Measured]; 103 KB shared first-load JS.

### Portability

| Feature | Vercel-specific? | Portable equivalent |
|---|---|---|
| Cron (`vercel.json`) | Yes | System cron / external scheduler calling the same URL with the bearer secret |
| Client IP from `x-vercel-forwarded-for` (admin limiter) | Yes, with a VPS path via `TRUSTED_CLIENT_IP_HEADER` | Already handled |
| Request ID from `x-vercel-id` | Yes, falls back to UUID | Already handled |
| Shared Data/Route cache | Platform-managed on Vercel | Self-host: one process = local disk (fine); several = Redis `cacheHandler` |
| CDN for static/ISR HTML and `s-maxage` API responses | Built into Vercel | Cloudflare in front of a VPS (must respect `no-store`) |
| Everything else (MongoDB, Upstash REST, Cloudinary, Razorpay, Resend) | No | Same |

### Options compared

| | **Vercel Pro** | **Single VPS** (Hostinger / DigitalOcean, 2 vCPU 4 GB) | **Multiple instances** (2+ VMs/containers + LB) |
|---|---|---|---|
| Fit with this codebase | Native; zero changes | Small changes: trusted IP header, cron, Nginx, PM2 | Needs Redis cache handler, external cron, LB, shared limiter |
| Capacity for SSR pages | Scales out automatically per request | One Node process ≈ the per-process numbers in §F (≈30 `/shop` renders/s, ≈170 home/s on a fast laptop core; expect less on a VPS vCPU). Running 2 PM2 workers on 2 vCPU roughly doubles it | Linear with instances |
| CDN | Included | Add Cloudflare (free) | Add Cloudflare/LB caching |
| Cron every few minutes | Pro: yes | yes | yes (one scheduler) |
| Zero-downtime deploys / rollback | Built-in, instant rollback | Needs PM2 reload + two workers; manual rollback | Rolling deploys |
| Ops burden | Lowest | OS patching, TLS, monitoring, backups of config | Highest |
| Cost (indicative) | ~$20/month per member + usage | ~$12–25/month | $40+/month + LB |
| Risks | Usage-based billing on spikes (set spend limits); function cold starts; Hobby plan **not allowed for commercial use** and limited to daily cron | Single point of failure; you own security patching; no autoscaling for a sale spike | Complexity |

**Recommendation:** **Vercel Pro + Atlas M10 + Upstash (pay-as-you-go) + Cloudinary + Resend**, keeping the single Next.js app. It matches how the code is already written (CDN headers, Vercel IP headers, `after()`, cron), needs no new infrastructure code, absorbs spikes by scaling out, and gives instant rollback. Set `MONGODB_MAX_POOL_SIZE` to 3–5 and a Vercel spend limit.

Choose a **single VPS** only if fixed monthly cost matters more than elasticity; then put Cloudflare in front, run two PM2 workers behind Nginx with `TRUSTED_CLIENT_IP_HEADER=x-real-ip`, schedule cron with system cron, and plan for the multi-instance changes (shared cache handler) before adding a second server.

Move to **multiple self-managed instances** only when a single 2–4 vCPU VPS stays above ~60 % CPU at normal peak after the P2 performance fixes — at current measured costs that is far beyond present traffic, and fixing PERF-01/PERF-03 raises per-instance capacity several-fold first.

### Backup, restore, rollback

- Database: Atlas continuous backup / point-in-time restore (M10+); test a restore before launch. Flex has daily snapshots only; M0 has none.
- Media: Cloudinary keeps assets; enable its backup feature or periodic export if images are irreplaceable.
- Config: environment variables documented in `.env.example`; keep a secure copy in a password manager.
- App rollback: Vercel instant rollback; VPS keep previous build and `pm2 reload`.
- Data migrations: additive only; any destructive script (including `db:setup`'s index drops) after a fresh backup.

## Appendix A — Failure scenarios

All entries are **[Code]** (traced in the code) unless marked; no fault injection against external services was run.

| Failure | Behaviour | Verdict |
|---|---|---|
| MongoDB unavailable / connect timeout | 8 s server selection, then 503 `DATABASE_UNAVAILABLE`; next request retries the connection; health endpoint reports `down` | Good |
| Query timeout | 45 s socket timeout; no per-query `maxTimeMS` — a slow admin aggregate can hold a request up to the platform limit | Add `maxTimeMS` to admin aggregates |
| Redis/Upstash unavailable | General limiter → memory fallback (logged warning). Admin login → 503 (fail closed) | Silent weakening of customer limits (SEC-08) |
| Razorpay unavailable / 5xx / 429 | `gateway()` maps to 502/503 with a safe message; create/verify/retry fail cleanly; expiry keeps holds while Razorpay is unreachable (up to 24 h) so paid orders aren't released | Good. But the expiry sweep inside checkout may add up to 6 s per overdue order to a shopper's request |
| Razorpay webhook delayed | Browser verify + `status?refresh=1` reconciliation + expiry reconciliation all reach "paid" independently | Good |
| Cloudinary upload fails | 502 to the admin/customer; signed-but-unused assets cleaned daily | Good |
| Resend fails | `sendEmail` never throws; logged `email.send_failed`; reset cooldown lifted so the customer can retry. **No retry/outbox** — the email is simply lost | Needs outbox (§H) |
| External 429/500 | Treated as failures (no automatic retry) | Correct for payments |
| Request timeouts / network interruption mid-checkout | Order creation idempotent by key; payment start reuses the open attempt; verify is repeatable | Good |
| Duplicate submissions | Idempotency keys (orders, refunds), payment-attempt lock, deterministic return IDs, unique review per user+product, webhook event claims | Good |
| Transaction failure | Driver retries transient conflicts; business conflicts → 409 with a retry message; nothing half-written | Good |
| Cron fails halfway | Each order is its own transaction; the next run resumes; failures logged per order | Good — but nobody is alerted |
| Server restart mid-request | Transactions roll back; `after()` work (reset email) is lost; payment completion is re-reached by webhook/reconcile | Acceptable |
| Concurrent updates to one resource | Conditional updates/optimistic matches everywhere → 409 to the loser | Good [Measured for stock] |
| React errors | `app/(store)/error.tsx`, `app/mm-hub/(panel)/error.tsx`, not-found pages; **no `global-error.tsx`** | Minor |
| Loading / empty states | Present in main data views; route-level `loading.tsx` only for `/shop` | Minor |
| Errors reported as success | **Newsletter and contact form** report success without sending anything; welcome email failures are invisible to the user (acceptable) | Fix (SEC-09) |
| Stack traces / secrets exposed | None: generic 500 body; production logs omit stacks; secrets redacted | Good [Measured: 500 responses on `/categories/[slug]` showed Next's generic error page only] |
| Logging/alerting | Structured JSON logs only; **no alerting, no error tracker** | Gap |

## Appendix B — Monitoring

**Available today:** structured JSON logs (`level`, `event`, request ID, redacted metadata); `/api/v1/health` (DB ping); Vercel's built-in request logs/analytics if on Vercel; Razorpay and Resend dashboards; Atlas metrics.

**Not available:** error tracking, alerting, APM/latency percentiles per route, cron heartbeats, queue backlog (no queue), business alerts (payment mismatch, failed refunds).

| Signal | Source to use |
|---|---|
| API response times, 4xx/5xx rates, traffic spikes | Vercel Observability (Pro) or OpenTelemetry → Better Stack/Grafana; on VPS, Nginx logs + Better Stack |
| Server CPU/RAM | Host metrics (Vercel functions dashboard / VPS agent) |
| DB connections, slow queries | Atlas metrics + Performance Advisor + profiler alerts |
| Redis usage | Upstash console (daily command count, latency) |
| Payment failures, webhook failures, refunds | Alerts on log events `payment.completion` (mismatch/duplicate/late_unfulfillable), `webhook.signature_invalid`, `razorpay.request_failed`, `refund.deferred_apply_failed`; daily check of `webhook_events.status in (failed, deferred)` |
| Cron execution | Heartbeat ping at the end of each cron run (Better Stack / healthchecks.io) + `cron.expire_orders` log |
| Cloudinary / email errors | `api.error` with Cloudinary cause; `email.send_failed`; Resend webhooks for bounces |
| Login failures | `admin.login_failed`/`admin.login_throttled` audit rows; customer login 401/423/429 counts from logs |

**Recommended stack for a small shop:** Sentry (free/Team tier) for errors with PII scrubbing · Better Stack (uptime + heartbeats + log alerts) or UptimeRobot for uptime only · Vercel/Atlas/Upstash native dashboards · add OpenTelemetry later only if you need cross-service traces.

## Appendix C — AI readiness

| Need | Current state | Gap |
|---|---|---|
| Server-side AI calls | Route handlers already run server-only code with secrets validated per integration (`getEnv` groups) — a new `ai` group fits naturally | None structural |
| API key security | Secrets server-only, `NEXT_PUBLIC_` secret detection at start-up | Good |
| Rate limits / token budgets | Generic limiter exists; per-user budgets need Upstash (SEC-01) | Add budget helper |
| Cost control | None | Daily spend alert, max tokens, kill switch env |
| Timeouts / streaming | Route handlers can stream (`ReadableStream`); Vercel function duration must allow it (Pro) | Configure `maxDuration` for AI routes |
| Caching | Catalogue snapshot cache exists; no response cache | Cache identical catalogue Q&A in Redis |
| Background processing | No job system | Embedding generation needs P2-8 |
| Data for NL search | Text index exists; no embeddings | Atlas Vector Search + embedding job |
| Abuse prevention | Auth guards and ownership checks reusable; prompt-injection risk if tools can act | Read-only tools, per-user scope, no payment/refund tools |

**Recommendation:** keep AI inside this Next.js app as route handlers under `/api/v1/ai/*`, calling the model provider's SDK server-side with streaming; use Atlas Vector Search (same database, no new service) for retrieval; run embedding/recommendation work as background jobs; enforce per-user token budgets in Upstash. No separate backend is needed unless AI traffic grows to need its own scaling profile.

## Appendix D — Re-running these tests

The scripts used are not part of the repository (audit-only). To repeat the measurements against a **staging** deployment or another isolated build:

1. Start a throwaway MongoDB replica set (`mongodb-memory-server`'s `MongoMemoryReplSet`, already a dev dependency) or a dedicated staging Atlas database — **never production**.
2. Export every integration variable explicitly, blanking Razorpay, Cloudinary, Resend and Upstash (Next never overrides a variable that is already set, so `.env.local` is then ignored), set a test `RAZORPAY_WEBHOOK_SECRET`, `CRON_SECRET`, `ADMIN_LOGIN_ALLOW_MEMORY_RATE_LIMIT=true` and `NEXT_DIST_DIR=.next-verify`.
3. `npm run db:setup`, `npm run db:seed`, create a test owner with `ADMIN_INITIAL_PASSWORD=… npm run admin:create-owner -- --username lt-owner --name "Load Test"`.
4. `NODE_ENV=production npm run build && npm run start -- -p 3200 -H 127.0.0.1`; confirm the start-up log lists every external integration as not configured.
5. Drive closed-loop virtual users at 5/10/25/50/100/200/500 per scenario for 12–15 s each, sending a distinct `X-Forwarded-For` per user (and a fresh one per iteration for login/checkout), recording latency percentiles and status codes; sample the server's CPU/RAM and MongoDB `serverStatus`/profiler during each step; reset `variants.reserved` and delete `pending_payment` orders between order steps.
6. Restore `next-env.d.ts` afterwards (the build rewrites it).

On Vercel staging, use a hosted load tool (k6 Cloud, Artillery) with realistic think time and keep Razorpay in Test Mode with webhooks pointed at staging.
