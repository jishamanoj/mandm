# M&M Collections — API inventory

Audit date: 2 December 2026 · Branch `mm-01` at `0a4b736` · Audit only, no code changed.

> This document describes security controls and their gaps. Keep it in a private repository.

**How this was built.** Every one of the 103 `route.ts` files under `src/app/api` was enumerated mechanically (method, guard, rate limit, Zod schema, body cap, cache header), then the route bodies and the services they call were read. Behaviour marked **[Measured]** was exercised against an isolated local build (see `PERFORMANCE-AND-SCALABILITY.md`); everything else is **[Code]**.

## 1. Conventions shared by every `/api/v1` route

| Concern | Implementation | Verdict |
|---|---|---|
| Wrapper | Every `/api/v1` handler is wrapped in `withApi` (`src/server/http/handler.ts`) | Verified [Code] |
| Error envelope | `{ success:false, message, error:{ code, issues?, requestId } }`. `AppError` → its status; `ZodError` → 400; Mongo duplicate → 409, `CastError` → 400, network/selection errors → 503; anything else → generic 500. No stack traces or driver messages leave the server | Verified [Code], 4xx/5xx shapes seen in load tests [Measured] |
| Success envelope | `{ success:true, message, data, meta? }`; lists add `meta.pagination` | Verified |
| Correlation ID | `X-Request-Id` on every response (Vercel's `x-vercel-id` suffix, else a UUID) and in every error body and error log line | Verified [Code]. Not propagated to Razorpay/Cloudinary/Resend calls |
| Default caching | `Cache-Control: no-store` unless a handler opts in. Only 4 public catalogue reads opt in | Verified [Code] |
| Body handling | `parseBody`: requires `application/json` (415), checks `Content-Length` and actual byte size (413), JSON parse (400), Zod (400 with field issues). Default cap 100 KB; most routes set 0.25–32 KB; product create/update 256 KB | Verified [Code] |
| Query/params | `parseQuery` / `parseParams` with Zod. `page` ≤ 10,000, `limit` ≤ 100 everywhere `pagination` is used | Verified [Code] |
| CSRF | State-changing customer, guest, admin and auth routes require a same-site `Origin` (`isSameOrigin`). Auth cookies are `SameSite=Strict`; guest cookie `Lax` and scoped to `/api/v1` | Verified [Code] |
| Unknown paths | `/api/v1/[...path]` returns the JSON 404 envelope | Verified |
| Timeouts | Outbound: Razorpay 6–10 s, Cloudinary 15 s, Resend 10 s, Upstash 2 s, all via `AbortSignal.timeout`. Inbound: none set in code; only the host's function limit (`maxDuration` 60 s on the two cron routes, platform default elsewhere) | Partially verified |
| Retries | No automatic retries of non-idempotent calls. The browser client retries **once** only after a `TOKEN_EXPIRED` refresh. Mongo transactions are retried by the driver (code is written to be re-runnable) | Verified [Code] |
| Logging | One JSON line per event; keys matching password/secret/token/cookie/signature/api-key are redacted; query strings are dropped from logged paths; stack traces only outside production | Verified [Code] |

**Rate limiting.** `enforceRateLimit` (`src/server/security/rate-limit.ts`) is a fixed window held in **Upstash** when configured, otherwise **in each server process's memory**; it also falls back to memory if Upstash errors. The client is identified by the **first** `X-Forwarded-For` value. That value is trustworthy on Vercel (Vercel overwrites it) but **client-controlled behind a typical Nginx/VPS proxy**, where every per-IP limit below can be bypassed by sending a different header value — this is how the load test gave each virtual user its own limit [Measured]. Admin sign-in uses a separate, stricter limiter that never trusts a client-chosen header and fails closed without Upstash in production.

## 2. Endpoint inventory

Legend — **Auth**: `—` public · `Guest/Cust` = `resolveShopper` (guest cookie or customer session) · `Viewer` = order owner (customer session or guest `X-Order-Token`) · `Cust` = `requireCustomer` · `Admin(p)` = `requireAdmin` with permission *p* (role re-read from MongoDB on every call) · `Cron` = `Bearer CRON_SECRET` (timing-safe) · `HMAC` = Razorpay webhook signature.
**RL** = rate limit as *requests / window seconds* (`ip` keyed by forwarded IP, `subj` by user/guest/admin). **Body** = max JSON bytes.

### 2.1 Health, catch-all, retired

| Method | Endpoint | Auth | Validation | RL | DB | External | Cache | Notes / risks |
|---|---|---|---|---|---|---|---|---|
| GET | `/api/v1/health` | — | — | none | `ping` | — | no-store | Reports DB up/down only. Does not check Razorpay, Upstash, Resend or Cloudinary |
| ANY | `/api/v1/[...path]` | — | — | none | — | — | no-store | JSON 404 |
| POST | `/api/payments/razorpay/order` | — | — | none | — | — | no-store | **Retired**, returns 410. Safe to delete |
| POST | `/api/payments/razorpay/verify` | — | — | none | — | — | no-store | **Retired**, returns 410. Safe to delete |

### 2.2 Catalogue (public)

| Method | Endpoint | Auth | Validation | RL | DB operations | Cache | Notes / risks |
|---|---|---|---|---|---|---|---|
| GET | `/api/v1/products` | — | `productListQuery` (q 2–100 chars, ≤30 categories/sizes/colours, price ≤ ₹1 crore, limit ≤ 100, page ≤ 10,000) | **none** | `categories.find` (all, uncached) + `products.find` + `countDocuments` + optional `$facet` aggregate over all active products | `public, s-maxage=30, swr=30` | Unanchored-prefix regex `search`, `$text` `q`, and `$expr` size/colour filters can't use indexes well; `skip` pagination up to page 10,000. Without a CDN (VPS) there is no rate limit and no shared cache |
| GET | `/api/v1/products/:ref` | — | slug/legacy/ObjectId regex | **none** | `products.findOne` + `categories.find`; related products from the cached full-catalogue snapshot | `public, s-maxage=60, swr=300` | Stock in the response may be up to ~6 min old at the CDN; checkout re-reads live stock |
| GET | `/api/v1/products/:ref/reviews` | — | params + `page` | 120/60 ip | `reviews.find/count`, product lookup | no-store | Fine |
| GET | `/api/v1/categories` | — | `audience` enum | **none** | cached snapshot | public 60/300 | Fine |
| GET | `/api/v1/categories/:slug` | — | slug | **none** | cached snapshot | public 60/300 | Fine |
| GET | `/api/v1/coupons` | — | — | 120/60 ip | `coupons.find` public ones | no-store | Lists advertised codes only; eligibility decided at checkout |

### 2.3 Customer authentication and account

| Method | Endpoint | Auth | Body | RL | DB / external | Notes / risks |
|---|---|---|---|---|---|---|
| POST | `/api/v1/auth/register` | — (Origin) | `registerBody` 4 KB | 10/600 ip | 2× `users.exists`, bcrypt(12), `users.create`, `sessions.create`; **Resend awaited inline** | Reveals whether an email/mobile is registered (accepted trade-off, rate limited). Welcome email adds up to 10 s to the response if Resend is slow |
| POST | `/api/v1/auth/login` | — (Origin) | 2 KB | 5/60 ip; 10/900 per identifier | `users.findOne`, bcrypt(12), updates, `sessions.create` | **Account lockout after 5 failures for 15 min, returning 423** — anyone who knows a customer's email can lock them out repeatedly, and 423 vs 401 reveals that the account exists (see SEC-05). bcrypt is the CPU bottleneck [Measured] |
| POST | `/api/v1/auth/refresh` | refresh cookie (path `/api/v1/auth`) (Origin) | — | **none** | atomic rotate; reuse → revoke family | Good. Two-tab race handled |
| POST | `/api/v1/auth/logout` | access cookie, even expired (Origin) | — | none | `sessions.updateOne` | Good |
| POST | `/api/v1/auth/logout-all` | Cust | — | none | `sessions.updateMany` | Good |
| GET / PATCH | `/api/v1/auth/me` | Cust | `profilePatchBody` 4 KB | **none** | `users.findById` / save | Email change requires current password and clears pending reset. No email re-verification is sent |
| POST | `/api/v1/auth/change-password` | Cust | 2 KB | 5/300 subj | bcrypt ×2, `sessions.updateMany`; Resend inline | Signs out other devices |
| POST | `/api/v1/auth/forgot-password` | — (Origin) | 1 KB | 5/60 ip; 3/3600 per email | lookup + email run in `after()` (post-response) | Uniform response and timing. Needs `NEXT_PUBLIC_APP_URL` in production or no email is sent |
| POST | `/api/v1/auth/reset-password` | — (Origin) | 2 KB | 10/60 ip | atomic single-use token consume (HMAC-hashed), revoke all sessions | Good. 256-bit token, 30-min expiry |
| GET | `/api/v1/auth/sessions` | Cust | — | none | `sessions.find` | Good |
| DELETE | `/api/v1/auth/sessions/:id` | Cust | ObjectId | none | ownership check then revoke | Good (no IDOR) |
| GET / POST | `/api/v1/account/addresses` | Cust | `addressBody` 4 KB | **none** | `users` array ops | No explicit limit on number of addresses checked here [not verified] |
| PUT / DELETE | `/api/v1/account/addresses/:id` | Cust | ObjectId + body | none | scoped to `userId` | Good |
| POST | `/api/v1/account/addresses/:id/default` | Cust | ObjectId | none | scoped | Good |

### 2.4 Cart and wishlist (guest or customer)

| Method | Endpoint | Auth | Body | RL | Notes |
|---|---|---|---|---|---|
| GET | `/api/v1/cart` | Guest/Cust | — | 180/60 ip | Reads cart + its products (fresh prices/stock) |
| DELETE | `/api/v1/cart` | Guest/Cust (Origin) | — | 150/60 ip; 60/60 subj | |
| POST | `/api/v1/cart/items` | Guest/Cust (Origin) | 2 KB | 150/60 ip; 60/60 subj | Creates the guest cookie on first write |
| PATCH / DELETE | `/api/v1/cart/items/:sku` | Guest/Cust (Origin) | 512 B | same | |
| POST | `/api/v1/cart/merge` | Guest/Cust (Origin) | 16 KB | 30/60 ip; 10/60 subj | Guest → customer merge |
| GET / DELETE | `/api/v1/wishlist` | Guest/Cust | — | as cart | |
| POST | `/api/v1/wishlist/items` | Guest/Cust (Origin) | 512 B | as cart | |
| DELETE | `/api/v1/wishlist/items/:productId` | Guest/Cust (Origin) | — | as cart | |
| POST | `/api/v1/wishlist/merge` | Guest/Cust (Origin) | 16 KB | 30/60 ip; 10/60 subj | |

Guest identity: random 256-bit token in an HttpOnly cookie; only its SHA-256 is stored; 30-day sliding TTL index. No IDOR path found [Code].

### 2.5 Checkout, orders, payments

| Method | Endpoint | Auth | Body | RL | DB / external | Notes / risks |
|---|---|---|---|---|---|---|
| POST | `/api/v1/checkout/validate` | Guest/Cust | 8 KB | 120/60 ip; 60/60 subj | **Runs the expiry sweep first** (`expireUnpaidOrders({limit:5})`, which may call Razorpay per overdue order, sequentially, no deadline), then prices from live variant data | Every quote can be slowed by up to 5 Razorpay round-trips (6 s timeout each). Concurrent quotes repeat the same sweep (see PERF-02) |
| POST | `/api/v1/checkout/orders` | Guest/Cust (Origin) | 8 KB | 30/600 ip; 10/600 subj | idempotency lookup → sweep → one transaction: re-price, reserve stock per variant (optimistic `$elemMatch` on exact stock/reserved), take coupon use, create order + redemption, empty cart | **Idempotent** by scoped `idempotencyKey` (unique index); `expectedTotalPaise` must match (409 `PRICE_CHANGED`). Oversell protected [Code + Measured: 0 negative stock] |
| GET | `/api/v1/orders` | Cust | query | 120/60 ip | `orders.find` by `user` (indexed) + count | Good |
| GET | `/api/v1/orders/:id` | Cust or guest token | params | 60/60 ip | `orders.findOne` by number, then owner/HMAC token check; uniform 404 | Order numbers alone grant nothing [Code] |
| GET | `/api/v1/orders/:id/after-sales` | Cust | params | 120/60 ip | order + payments + returns | |
| POST | `/api/v1/orders/:id/cancel` | Cust | 8 KB | 10/60 ip | same transaction as staff cancel; restock once | Customer-only (guests can't self-cancel) |
| POST | `/api/v1/orders/:id/returns` | Cust | 8 KB | 10/60 ip | transaction; deterministic `_id` blocks duplicates | Delivered + payment held required |
| GET / POST | `/api/v1/orders/:id/reviews` | Cust | 16 KB | 60/60, 10/60 ip | purchase verified from stored order + held payment, one review per user+product (unique) | Verified-purchase rule enforced server-side |
| POST | `/api/v1/orders/:id/reviews/uploads/sign` | Cust | 1 KB | 40/600 subj + per-product daily cap | creates `MediaAsset(signed)`; returns Cloudinary signature | **Signature does not cap file size**; size/format checked only at confirm (see SEC-11) |
| POST | `/api/v1/orders/:id/reviews/uploads/confirm` | Cust | 1 KB | 40/600 subj | Cloudinary read, metadata-stripping copy, delete original | |
| POST | `/api/v1/payments/razorpay/create` | Viewer | 1 KB | 30/60 ip | order lock (`paymentLockUntil`), Razorpay `POST /orders`, `payments.create` | Reuses the open attempt; amount always from the stored order |
| POST | `/api/v1/payments/:orderId/retry` | Viewer | — | 10/60 ip | reconcile with Razorpay first, then new attempt | Refuses while a payment may be in flight |
| POST | `/api/v1/payments/razorpay/verify` | Viewer | 2 KB | 30/60 ip | HMAC check, Razorpay `GET /payments/:id`, capture if authorized, `completePayment` transaction | Browser callback treated as a claim, not proof [Code] |
| GET | `/api/v1/payments/:orderId/status` | Viewer | `refresh` flag | 60/60 ip (12/60 with refresh) | order + attempts; `refresh=1` reconciles with Razorpay | |
| POST | `/api/v1/payments/razorpay/webhook` | HMAC on raw body | 128 KB raw | 600/60 ip | claim event (unique `provider+eventId`), process, mark | Idempotent; failed/deferred events re-processed on redelivery; 5xx makes Razorpay retry. **`RAZORPAY_WEBHOOK_SECRET` is not set in `.env.local`** |

### 2.6 Cron

| Method | Endpoint | Schedule in `vercel.json` | Work | Notes |
|---|---|---|---|---|
| GET | `/api/v1/cron/expire-orders` | `30 20 * * *` (**once a day**, 02:00 IST) | expire ≤100 overdue unpaid orders (30 s budget) + sweep deferred refunds (45 s total) | A 30-minute hold is enforced daily by cron; in practice by the checkout-time sweep. See REL-01 |
| GET | `/api/v1/cron/cleanup-media` | `30 21 * * *` | delete unreferenced uploads older than 24 h | `CRON_SECRET` is empty in `.env.local` → both return 503 locally |

### 2.7 Admin (`/api/v1/admin/*`)

All admin routes call `requireAdmin` first, which checks Origin (non-GET) → JWT (audience `admin`) → session not revoked → admin active → role permissions from MongoDB. 3 DB round-trips per admin request.

| Method | Endpoint | Permission | Body / query | RL | Notes |
|---|---|---|---|---|---|
| POST | `/admin/auth/login` | — | 2 KB | per IP 30, per name+IP 8, per name 40 / 15 min (Upstash; fails closed in prod) | Previous lockout weakness (S-01) **fixed**: nothing is locked in the DB; familiar IPs are exempt from the per-name limit |
| POST | `/admin/auth/refresh`, `/logout` | refresh / access cookie | — | none | Rotation + reuse detection |
| POST | `/admin/auth/logout-all` | any admin | — | none | audited |
| GET | `/admin/auth/me`, `/sessions` | any admin | — | none | |
| DELETE | `/admin/auth/sessions/:id` | any admin (own sessions only) | — | none | audited |
| POST | `/admin/auth/change-password` | any admin | 2 KB | **none** | No rate limit; requires current password and valid session (Low) |
| GET / POST | `/admin/products` | `products:read` / `products:write` | 256 KB | none | `revalidateTag("catalog")` after writes |
| GET / PUT / DELETE | `/admin/products/:id` | read / write / delete | 256 KB | none | |
| POST | `/admin/products/bulk` | write or delete (chosen by `action`) | 100 KB | none | **Body parsed before auth** (Low, unauthenticated 100 KB parse) |
| GET / POST | `/admin/categories` | `categories:read/write` | default | none | |
| PATCH / DELETE | `/admin/categories/:id`; POST `/:id/move` | `categories:write` | default | none | |
| GET | `/admin/inventory` | `inventory:read` | query | none | **Loads every product** then filters/paginates in memory (PERF-06) |
| GET | `/admin/inventory/movements` | `inventory:read` | query | none | Indexed by product/sku/createdAt |
| POST | `/admin/inventory/adjust` | `inventory:write` | default | none | Transaction + ledger |
| PATCH | `/admin/inventory/threshold` | `inventory:write` | default | none | |
| GET | `/admin/orders` | `orders:read` | query | none | Page + count + **two full-collection aggregates (status counts, revenue) on every call** |
| GET | `/admin/orders/:id` | `orders:read` | — | none | |
| PATCH | `/admin/orders/:id/status` | `orders:write` | 4 KB | 120/60 | One-way transitions; unpaid cancel reconciles with Razorpay first |
| POST | `/admin/orders/bulk-status` | `orders:write` | 8 KB | 20/60 | Sequential per order |
| POST | `/admin/orders/:id/notes` | `orders:write` | 8 KB | 120/60 | |
| GET | `/admin/cancellations` | `payments:refund` | query | none | |
| GET | `/admin/returns`; PATCH `/:id`; POST `/:id/notes` | `payments:refund` | 8 KB | 60/60 writes | |
| GET | `/admin/payments` | `payments:read` | query | none | **`$lookup` of every payment's order before pagination** (PERF-06) |
| GET | `/admin/payments/:id` | `payments:read` | — | none | Includes related webhook events |
| POST | `/admin/payments/:id/refunds` | `payments:refund` | 2 KB with idempotency key | 10/60 | Lock per payment + idempotency key sent to Razorpay; recovers a timed-out create by listing refunds |
| POST | `/admin/payments/:id/refunds/:refundId` | **`payments:read`** | — | 30/60 | Sync from Razorpay **writes** refund state with only read permission (Low) |
| GET | `/admin/customers` | `customers:read` | query | none | **Per-user `$lookup` into orders for every matching user before pagination** (PERF-06) |
| GET / PATCH | `/admin/customers/:id` | `customers:read/write` | 8 KB | 60/60 writes | |
| GET / POST | `/admin/coupons`; PATCH/DELETE `/:id`; GET `/:id/usage` | `coupons:read/write` | 32 KB | 60/60 writes | |
| GET / POST | `/admin/offers`; PATCH/DELETE `/:id` | `coupons:read/write` | 8 KB | 60/60 writes | Offers are **not read by the storefront** (announcement bar uses `src/data/offers.ts`) |
| GET | `/admin/homepage` | `homepage:write` | — | none | |
| POST | `/admin/banners`; PATCH/DELETE `/:id`; POST `/:id/move` | `homepage:write` | 8 KB | 60/60 | Banners **are** used by the storefront |
| PUT | `/admin/homepage/featured` | `homepage:write` | 4 KB | 60/60 | Not used by the storefront |
| PATCH | `/admin/homepage/sections` | `homepage:write` | 1 KB | 60/60 | Not used by the storefront |
| GET / PATCH | `/admin/settings` | `settings:read/write` | 16 KB | 30/60 writes | Most store/SEO settings **not read by the storefront** |
| PATCH | `/admin/settings/shipping` | `shipping:write` | 16 KB | 30/60 | |
| GET / DELETE | `/admin/reviews`, `/admin/reviews/:id` | `reviews:moderate` | — | 60/60 delete | |
| POST | `/admin/uploads/sign` | `uploads:write` | 1 KB | **none** | Signed, folder-restricted, no-overwrite, allowed formats; size checked at confirm |
| POST | `/admin/uploads/confirm` | `uploads:write` | 1 KB | **none** | Verifies with Cloudinary; deletes bad files |

There is **no admin API for staff accounts or roles** (`admins:*`, `roles:write`, `audit:read` permissions exist but nothing uses them). Manager/Staff accounts can only be created by editing the database.

## 3. Answers to the Phase 2 checklist

| # | Question | Answer | Evidence |
|---|---|---|---|
| 1 | All routes working? | All 103 compile and build. Storefront, cart, wishlist, checkout, order, payment-status, login, account, admin-login, admin list routes and the webhook returned the expected codes under load. Cloudinary/Razorpay/Resend-dependent paths return 503 when unconfigured, by design | [Measured] for exercised routes; review uploads, real payments and refunds **not verified** |
| 2 | Duplicate / unused APIs | 2 retired 410 routes; `admin/homepage/featured`, `sections`, `offers` and most of `settings` are written but never read by the storefront | [Code] |
| 3 | Pages using mock data | Admin dashboard (`MOCK_NOW` + `data/admin/*` via `admin-store`), admin header notifications/activity, homepage testimonials and "12,000+ / 4.7" figures, announcement bar offers, newsletter and contact form (no backend) | [Code] |
| 4 | Responses mishandled | None found in connected flows. Client treats non-JSON bodies as an error; no auto-retry of POSTs | [Code] |
| 5 | Errors propagated | Yes, uniform envelope + request ID | [Code] |
| 6 | Zod on all payloads | Yes for every body, query and param that is read. Webhook body is HMAC-verified then shape-checked by hand | [Code] |
| 7 | Invalid requests rejected safely | Yes (400/413/415) | [Code] |
| 8 | Unauthorised rejected | Yes; 401 vs 403 distinguished; TOKEN_EXPIRED triggers refresh | [Code] |
| 9 | Customer/admin permissions | Enforced server-side by permission, not role name; audiences separate customer and admin tokens | [Code], unit tests exist |
| 10 | Injection | Mongoose `strictQuery`; inputs typed by Zod (strings can't become operators); regexes built from escaped or `[a-z0-9]` terms; `$literal` inside `$expr`. No injection path found | [Code] |
| 11 | Sensitive fields exposed | `passwordHash` is `select:false`; customer order view is an allow-list; admin customer list uses `SAFE_FIELDS`. None found | [Code] |
| 12 | Pagination limits | ≤100 per page, page ≤10,000. Admin inventory paginates in memory | [Code] |
| 13 | Payload size | Capped per route (see tables) | [Code] |
| 14 | API timeouts | Outbound yes; inbound relies on host limits | [Code] |
| 15 | External failures | Mapped to 502/503 with safe messages; email never throws; Upstash failure → memory fallback (general) or 503 (admin login) | [Code] |

## 4. Bottleneck candidates under concurrency

| Endpoint | Why | Measured? |
|---|---|---|
| Every storefront page | Layout embeds the whole catalogue (~0.75 MB HTML at 85 products) | Yes — see performance report |
| `POST /api/v1/auth/login`, `register`, `change-password`, admin login | bcrypt cost 12 on the request thread | Yes |
| `POST /api/v1/checkout/validate`, `/checkout/orders` | Expiry sweep with sequential Razorpay calls inside the request; per-product write contention on hot variants | Partly (Razorpay unconfigured in the test, so the sweep's gateway cost was **not** measured) |
| `GET /api/v1/products` with `search`/`sizes`/`facets` | Non-indexable filters + full facet aggregate per request; no CDN on a VPS | Yes |
| Admin customers / payments / orders / inventory lists | Whole-collection joins or aggregates per request | Only at seed volume |
