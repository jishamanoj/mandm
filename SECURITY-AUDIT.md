# M&M Collections — security audit

Audit date: 2 December 2026 · Branch `mm-01` at `0a4b736` · Audit only: no application code, data, environment or deployment was changed.

> **Confidential.** This file lists unfixed weaknesses. Keep the repository private, and remove or restrict this file before the repository is shared.

## Method and limits

- Every API route and the services, auth, payment, upload and webhook code they use were read. The OWASP Top 10 (2021) categories and the e-commerce checks you listed were applied.
- Safe reproductions were run **only** against an isolated local production build on `localhost:3200`, backed by a throwaway in-memory MongoDB replica set, with Razorpay, Cloudinary, Resend and Upstash credentials blanked so the server reported them "not configured". No real customer data, payment, refund, email or image was touched. Your Atlas database and your `.env.local` values were never used.
- `npm audit` was run; it sends dependency names and versions (no code or secrets) to the npm registry.
- This is **not** a penetration test. Hosting configuration (Vercel project settings, DNS, TLS, Atlas network rules) was not visible and was not checked.

Evidence labels: **[Reproduced]** observed by running it in the isolated environment · **[Code]** confirmed by reading code, not executed.

## Summary

| Severity | Count | IDs |
|---|---:|---|
| Critical | 0 | — |
| High | 2 | SEC-01, SEC-02 |
| Medium | 7 | SEC-03 … SEC-09 |
| Low | 9 | SEC-10 … SEC-18 |
| Informational | 5 | SEC-19 … SEC-23 |

No Critical issue was found. The payment, order-ownership, session and checkout-pricing designs are notably strong (see "Controls verified" at the end). The High items are about **brute-force/abuse protection depending on deployment configuration**, not about broken core logic.

---

## High

### SEC-01 · Customer-facing rate limits are bypassable or per-instance unless Upstash and a trusted proxy are configured [Reproduced]

- **Affected:** `src/server/security/rate-limit.ts` (`hit`, `enforceRateLimit`), `src/server/http/request-info.ts` (`clientIp`); every route using `enforceRateLimit` (customer login/register/forgot/reset, checkout, payments, orders, cart, wishlist, reviews, coupons, webhook).
- **What happens:**
  1. The client is identified by the **first** `X-Forwarded-For` value. On Vercel this is set by Vercel, but on a VPS behind Nginx (`proxy_add_x_forwarded_for`) or when Node is reached directly, the client chooses it.
  2. Without Upstash (as in your `.env.local`), or whenever an Upstash call fails, counters live in **each process's memory**: every Vercel function instance or every PM2 worker has its own budget, and counters reset on restart.
- **Reproduction (isolated build):** 7 failed logins from one `X-Forwarded-For` → `401 ×5, 429 ×2`. The same 7 attempts with the header changed each time → `401 ×7`, never limited. The load tests used this to give each virtual user its own limit.
- **Impact:** password guessing against customer accounts (limited only by the separate 10-per-15-min per-identifier limit), checkout and coupon probing, inventory-hold abuse (placing many unpaid orders that each reserve stock for 30 min), and API scraping are not effectively throttled.
- **Fix:**
  - Configure Upstash in every deployed environment and alert on `ratelimit.upstash_failed` / `ratelimit.memory_fallback`.
  - Derive the client IP the way `admin-login-limit.ts` already does (`trustedClientIp`: Vercel headers on Vercel, otherwise only a configured header from your own proxy, taking the proxy-appended value) and reuse it in `rate-limit.ts`.
  - Decide whether a failing Upstash should fail open (current) or closed for high-value routes (login, checkout/orders).
- **Verify:** repeat the reproduction behind the production proxy; the spoofed run must return 429.

### SEC-02 · Unpaid-order stock holds can be used to make products look sold out [Code]

- **Affected:** `POST /api/v1/checkout/orders`, `src/server/services/checkout.service.ts`, `stock-reservation.service.ts`, `vercel.json`.
- **What happens:** each order reserves stock for 30 minutes without payment. A guest needs no account, and per-IP limits are bypassable (SEC-01). Per-shopper limit is 10 orders / 10 min, but a fresh guest identity is minted by simply dropping the cookie. Quantity per line is capped (`MAX_LINE_QUANTITY`) but not per order or per customer. Holds are released by the checkout-time sweep (5 at a time) and a **once-daily** cron.
- **Impact:** a competitor or bot can keep low-stock variants (often 1–5 units) permanently "out of stock" at near-zero cost, directly blocking sales. Not reproduced as an attack; the load test placed guest orders at 50–95 per second from one laptop process with no account, each holding stock.
- **Fix:** fix SEC-01 first; add a per-IP and per-email/mobile cap on concurrent unpaid orders; shorten the hold for guests or reserve only when payment starts; run expiry every few minutes (REL-01 in the main report); optionally add a bot challenge (Turnstile/hCaptcha) on order placement.
- **Verify:** scripted guest orders from many spoofed IPs are refused after the cap; stock returns within minutes of expiry.

---

## Medium

### SEC-03 · Customer lockout can be triggered by anyone and reveals which emails are registered [Reproduced]

- **Affected:** `POST /api/v1/auth/login`, `src/server/services/customer-auth.service.ts` (`loginCustomer`, `MAX_FAILED_LOGINS = 5`, `LOCKOUT_MINUTES = 15`).
- **Reproduction:** registered `enum-test@example.com`, sent 6 wrong passwords from different spoofed IPs → `401 ×5, 423`. The **correct** password then also returned `423 ACCOUNT_LOCKED`. Unknown emails always return 401, never 423.
- **Impact:** knowing a customer's email is enough to lock them out every 15 minutes (they can recover by password reset until re-locked), and 423 vs 401 confirms an account exists. The admin side was fixed for exactly this (old finding S-01); the customer side was not.
- **Fix:** adopt the admin approach — count attempts per identifier/IP in the limiter, never lock the account record, exempt recently successful IPs/devices, and return 401/429 identically for known and unknown accounts.

### SEC-04 · Stored script injection path through product JSON-LD [Code]

- **Affected:** `src/app/(store)/product/[slug]/page.tsx` line 78: `dangerouslySetInnerHTML={{ __html: JSON.stringify(jsonLd) }}`.
- **What happens:** `JSON.stringify` does not escape `<`. A product name or description containing `</script><script>…` closes the JSON-LD tag and runs script on the public product page.
- **Who can exploit:** an admin with `products:write` (or anyone who compromises such an account). Escalates a staff account into script execution against every shopper, with no CSP to contain it (SEC-05).
- **Fix:** serialise with `JSON.stringify(jsonLd).replace(/</g, "\\u003c")`; add a test with a `</script>` product name.

### SEC-05 · No security headers or Content Security Policy [Reproduced]

- **Affected:** `next.config.ts` (no `headers()`, `poweredByHeader` not disabled).
- **Observed on `/`:** `X-Powered-By: Next.js`; no `Content-Security-Policy`, `X-Frame-Options`/`frame-ancestors`, `X-Content-Type-Options`, `Referrer-Policy`, `Permissions-Policy`. HSTS depends on the host (Vercel adds it on its domains; a VPS must add it).
- **Impact:** any XSS (e.g. SEC-04) has full reach; pages can be framed. Clickjacking of authenticated actions is largely blocked because auth cookies are `SameSite=Strict`, so this is Medium, not High.
- **Fix:** add headers in `next.config.ts`; roll CSP out in `Report-Only` first, allowing `checkout.razorpay.com`/`api.razorpay.com`, `res.cloudinary.com`, `api.cloudinary.com` (uploads), `images.unsplash.com`, and any maps/analytics; set `poweredByHeader: false`.

### SEC-06 · Admin accounts have password-only authentication [Code]

- **Affected:** `src/server/services/admin-auth.service.ts`, admin login UI.
- **Impact:** admins can refund payments, change prices, export customer data and edit products (SEC-04). A phished or reused Owner password is enough. The limiter makes online guessing slow but does nothing against credential reuse.
- **Fix:** TOTP-based 2FA for Owner and Manager roles (at least for `payments:refund`, `settings:write`, `products:write`), with recovery codes. Consider re-authentication for refunds above a threshold.

### SEC-07 · Vulnerable dependencies [Reproduced via `npm audit`]

- **Production dependencies:** 2 advisories — `postcss` (high: XSS via unescaped `</style>` in stringify output; arbitrary file read via attacker-controlled source maps) pulled in through `next@15.5.29` (moderate). npm's suggested fix is `next@16.4.6`, a major upgrade. Exploitability here is low (PostCSS runs at build time on your own CSS), but it should be tracked.
- **Dev dependencies:** 10 more, including critical `vitest <3.2.6` (UI server file read/exec), `tinypool` prototype pollution, `cross-spawn` (Windows batch command injection). Only relevant on developer/CI machines; never run the Vitest UI on a shared network.
- **Also:** no `engines` field in `package.json`, so the Node version used in production is not pinned.
- **Fix:** update Vitest and the ESLint toolchain (non-breaking per npm); plan the Next 15 → 16 upgrade separately with a full regression run; add `"engines": { "node": ">=20.9 <25" }` matching what you deploy.

### SEC-08 · Login, refresh and auth endpoints fall back to per-process limits; general Upstash outage is silent [Code]

Distinct from SEC-01's IP problem: when Upstash is configured but unreachable, `hit()` logs a warning and silently counts in memory. On serverless that effectively disables limits during the outage. Admin login correctly fails closed. **Fix:** alert on the warning; for customer login and order placement choose fail-closed with a short `Retry-After`.

### SEC-09 · Misleading trust signals on the storefront [Code]

Not a vulnerability in the classic sense but a consumer-protection and platform-policy risk you asked to be covered under "e-commerce security":
- `src/components/home/Testimonials.tsx` renders hard-coded testimonials from `src/data/reviews.ts`.
- `src/components/home/Hero.tsx` shows fixed "12,000+" customers and "4.7" rating figures.
- `src/components/home/Newsletter.tsx` says the visitor is subscribed but sends nothing; `src/components/layout/ContactForm.tsx` fakes sending with a `setTimeout`.
- The admin panel is labelled "Demo mode · changes stay in this browser tab" (`AdminSidebar.tsx:94`) while most actions are real.

Product ratings and the JSON-LD `aggregateRating` now come only from verified reviews (`reviewStats`), which fixes the earlier generated-review problem on product pages.
**Fix:** remove or substantiate the figures and testimonials; implement or remove the newsletter and contact form; remove the "Demo mode" label.

---

## Low

| ID | Finding | Affected | Fix |
|---|---|---|---|
| SEC-10 | **Open-redirect pattern after customer login.** `safeNext` accepts any path starting with `/` but not `//`; `/\evil.example` is normalised by browsers to `//evil.example`. Not executed in a browser in this audit [Code] | `src/components/account/AuthForms.tsx:12` | Also reject `\`, and resolve with `new URL(next, location.origin)` requiring the same origin |
| SEC-11 | **Upload signatures don't cap file size**; size/format are checked only at confirm, and unconfirmed files stay publicly reachable on Cloudinary until the daily cleanup [Code] | `media.service.ts`, `review-image.service.ts` | Use an upload preset with `max_file_size`, or keep as is but run cleanup hourly; keep review uploads in a non-public (`authenticated`) type until confirmed |
| SEC-12 | Admin password change has no rate limit [Code] | `admin/auth/change-password` | Add 5 / 5 min per admin |
| SEC-13 | Refund **sync** (writes refund status) needs only `payments:read` [Code] | `admin/payments/[id]/refunds/[refundId]` | Require `payments:refund` |
| SEC-14 | `admin/products/bulk` parses up to 100 KB before authenticating [Code] | route file | Authenticate first, then parse |
| SEC-15 | Guest order access tokens never expire and are derived from `JWT_ACCESS_SECRET` (rotating that secret silently breaks every guest order link) [Code] | `order.service.ts` | Separate `ORDER_LINK_SECRET`; optional expiry with re-send by email |
| SEC-16 | Welcome-email link falls back to the request origin when `NEXT_PUBLIC_APP_URL` is unset (Host header influence on a VPS) [Code] | `customer-auth.service.ts` `appUrl()` | Require `NEXT_PUBLIC_APP_URL` in production, as the reset flow already does |
| SEC-17 | Email change takes effect without verifying the new address [Code] | `updateCustomerProfile` | Send a confirmation link to the new address before switching |
| SEC-18b | Without a trusted client-IP header (VPS without `TRUSTED_CLIENT_IP_HEADER`), every admin sign-in attempt logs `admin_login.client_ip_unknown` and all attempts share one IP bucket, so one attacker can exhaust everyone's sign-in budget and flood the logs (the test server log grew to 47k lines) [Reproduced] | `security/admin-login-limit.ts` | Log the warning once per process; on a VPS set `TRUSTED_CLIENT_IP_HEADER` |
| SEC-18 | A second capture on the **same** Razorpay order attempt isn't stored as its own record (old B-03); payment exceptions can't be marked resolved (old B-06) [Code] | `payment.service.ts`, `order.model.ts` | Store extra captures; add an audited "resolve" action |

## Informational

| ID | Note |
|---|---|
| SEC-19 | `.env.local` holds real Atlas, Cloudinary, Razorpay **test** and Resend credentials. It is git-ignored and was never read for values in this audit (only set/empty status). `RAZORPAY_WEBHOOK_SECRET`, `CRON_SECRET`, `EMAIL_FROM` and Upstash are empty |
| SEC-20 | Sessions store IP and user agent for 7–30 days; admin audit logs and the inventory ledger have no retention limit. Mention this in your privacy policy |
| SEC-21 | CSRF defence relies on the `Origin` header plus `SameSite=Strict` cookies; requests without `Origin` are rejected for state changes. Correct for browsers; non-browser clients are expected to fail |
| SEC-22 | There is no `src/app/global-error.tsx`; an error in the root layout shows Next's default error page (no data exposure, but unbranded) |
| SEC-23 | During the load test, the local `next start` bound to all interfaces (`0.0.0.0:3200`). On a VPS, bind Node to `127.0.0.1` and expose only the reverse proxy |

---

## OWASP Top 10 mapping

| Category | Result |
|---|---|
| A01 Broken access control | **Pass** for IDOR and privilege checks: orders by owner or HMAC token; sessions/addresses scoped to the caller; admin permissions re-read per request. Minor: SEC-13 |
| A02 Cryptographic failures | **Pass**: bcrypt 12; HS256 with ≥32-char secrets; refresh/reset tokens 256-bit, stored as HMACs; guest tokens SHA-256; Razorpay HMACs compared in constant time |
| A03 Injection | **Pass** (NoSQL): typed Zod input, `strictQuery`, escaped regexes, `$literal`. XSS: **SEC-04** |
| A04 Insecure design | SEC-02 (stock-hold abuse), SEC-03 (lockout) |
| A05 Security misconfiguration | SEC-05 (headers), SEC-01/08 (limiter config), missing webhook/cron secrets locally |
| A06 Vulnerable components | SEC-07 |
| A07 Identification & auth failures | SEC-03, SEC-06; otherwise strong (rotation, reuse detection, revocation, timing-safe dummy hash) |
| A08 Software & data integrity | Webhook signature on raw body ✓; no CI pipeline in repo to enforce checks |
| A09 Logging & monitoring | Structured, redacted logs ✓; **no alerting or error tracking** (see main report, Monitoring) |
| A10 SSRF | **Pass**: no user-supplied URLs are fetched server-side. Review-image copy fetches a Cloudinary `secure_url` read back from Cloudinary itself |

## E-commerce checks

| Check | Result | Evidence |
|---|---|---|
| Price manipulation | **Protected.** Prices come only from the variant in MongoDB inside the order transaction; the browser's `expectedTotalPaise` must match or the order is refused | [Code] |
| Coupon abuse | Usage and per-user limits enforced inside the transaction. Guest per-user limits are per email, so new emails bypass them; seeded `WELCOME10`/`FIRSTORDER` have no first-order rule (old B-16, unchanged) | [Code] |
| Stock manipulation / overselling | **Protected** against overselling by optimistic `$elemMatch` updates in transactions. Across the order load tests (5–200 concurrent buyers) 5,580 orders were placed; afterwards no variant had negative availability and reserved units exactly equalled units held by pending orders (677 = 677) | [Reproduced] |
| Payment signature | HMAC verified, then the payment is re-fetched from Razorpay and amount/currency/order/method checked | [Code] |
| Webhook forgery | Signature over raw body, constant-time compare, 128 KB cap | [Code] |
| Duplicate payments | Second capture flagged for refund, never double-sells stock. Gap: SEC-18 | [Code] |
| Duplicate refunds | Per-payment lock + idempotency key sent to Razorpay + recovery by listing refunds after a timeout | [Code] |
| Order ownership bypass | Not possible without the session or HMAC token; uniform 404 | [Code] |
| Checkout race conditions | Idempotency key + unique index; concurrent duplicates return the same order | [Code] |
| Refund authorisation | `payments:refund` required to create; sync only needs `payments:read` (SEC-13) | [Code] |
| Review verification bypass | Purchase, delivery and held payment re-checked from stored records; one review per user+product (unique index) | [Code] |

## Cloudinary checks

| Check | Result |
|---|---|
| Signed uploads | ✓ server-signed, one-hour validity, fixed `public_id` inside `mm-collections/`, `overwrite=false`, allowed formats |
| Upload authorisation | Admin: `uploads:write`. Reviews: signed-in customer who can review that product, with a per-product daily cap |
| File type / size | Format allow-list at signature and confirm; size only at confirm (SEC-11) |
| Public exposure | Product images public by design; unconfirmed uploads public until cleanup (SEC-11) |
| Temporary cleanup | Daily cron deletes unreferenced uploads older than 24 h (only if `CRON_SECRET` is set) |
| Metadata | Review photos are re-encoded with `fl_force_strip` (EXIF/GPS removed). Admin uploads keep their metadata |
| Unauthorised deletion | Only server code deletes, by `publicId` it recorded; no client-supplied delete |

## Controls verified as well implemented

- Refresh-token rotation with family revocation on reuse, and a 10-second two-tab race window.
- Access tokens are audience-separated (customer vs admin) and checked against a live session record, so logout and revocation take effect immediately.
- Admin sign-in limiter: hashed keys, fails closed in production, never locks the account, familiar-IP exemption (fixes old S-01).
- Every path into "paid" goes through one transaction (`completePayment`) that is safe to replay; earlier stock and refund bugs B-01, B-02 and B-04 are fixed in the current code.
- Password-reset responses and timing are uniform (`after()`), tokens are single-use and HMAC-stored, and reset revokes every session.
- Error responses never include stack traces, driver messages or secrets; logs redact secret-like keys.
