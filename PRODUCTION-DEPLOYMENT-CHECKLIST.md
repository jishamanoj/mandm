# M&M Collections — production deployment checklist

Audit date: 2 December 2026. Use this list before the first Live-mode launch and before each major release. Item IDs (SEC-…, PERF-…, REL-…) refer to `SECURITY-AUDIT.md`, `PERFORMANCE-AND-SCALABILITY.md` and `PRODUCTION-READINESS-AUDIT.md`.

Tick an item only when it has been **checked in the production environment**, not just locally.

## 1. Blockers from this audit (must be done first)

- [ ] **SEC-01** Upstash configured in Production and Preview; client IP taken only from a trusted header; spoofed `X-Forwarded-For` no longer bypasses limits.
- [ ] **SEC-02 / REL-01** Unpaid-order expiry runs every 1–5 minutes (not daily), and concurrent unpaid orders per IP / email are capped.
- [ ] **SEC-03** Customer login no longer locks accounts or returns 423 for known emails.
- [ ] **SEC-04** JSON-LD escaped; **SEC-05** security headers added (CSP in report-only first).
- [ ] **SEC-09** Hard-coded testimonials, "12,000+ / 4.7" figures, fake newsletter/contact success and the "Demo mode" label removed or made real.
- [ ] **PERF-01** Storefront no longer embeds the full catalogue in every page (or a decision recorded to accept it until the catalogue exceeds an agreed size).
- [ ] Admin dashboard shows real data or the sample panels are hidden.
- [ ] Decide on admin 2FA (**SEC-06**) before giving anyone besides the owner refund rights.

## 2. Hosting decision

- [ ] Hosting chosen (recommendation: **Vercel Pro** for this codebase; see main report §M). If Vercel: the **Hobby plan is for non-commercial use** and allows only daily cron jobs — use Pro for a shop.
- [ ] If self-hosting on a VPS instead, complete section 9 as well.

## 3. Environment variables (Production, and separately Preview)

Set in the host's settings, never in the repository. Names only; see `.env.example` for format.

| Variable | Required | Check |
|---|---|---|
| `NEXT_PUBLIC_APP_URL` | Yes | Exact public origin, `https://…`, no trailing slash. Reset and order emails use it |
| `MONGODB_URI`, `MONGODB_DB_NAME` | Yes | Production database name differs from development |
| `MONGODB_MAX_POOL_SIZE` | Recommended | Vercel: 3–5 (many instances). One VPS process: 10–20. Keep *instances × pool* under the Atlas connection limit |
| `JWT_ACCESS_SECRET`, `JWT_REFRESH_SECRET` | Yes | New random values, ≥48 chars, different from each other and from development. Rotating `JWT_ACCESS_SECRET` invalidates guest order links (SEC-15) |
| `CLOUDINARY_*` | Yes | Separate production cloud or folder |
| `RAZORPAY_KEY_ID`, `RAZORPAY_KEY_SECRET` | Yes | `rzp_live_…` only after the Test-mode rehearsal |
| `RAZORPAY_ALLOW_LIVE=true` | For Live | Only together with live keys |
| `RAZORPAY_WEBHOOK_SECRET` | **Yes** | Currently empty locally; without it the webhook answers 503 and payments rely on browser callbacks and reconciliation only |
| `UPSTASH_REDIS_REST_URL`, `UPSTASH_REDIS_REST_TOKEN` | **Yes** | Without them admin sign-in is refused in production and customer limits are per instance |
| `RESEND_API_KEY`, `EMAIL_FROM` | **Yes** | `EMAIL_FROM` on a domain verified in Resend (SPF, DKIM, DMARC). Currently empty locally → no reset emails |
| `CRON_SECRET` | **Yes** | ≥16 chars; currently empty locally → both cron routes return 503 |
| `TRUSTED_CLIENT_IP_HEADER` | VPS only | The header your reverse proxy sets, e.g. `x-real-ip` |
| `ADMIN_LOGIN_ALLOW_MEMORY_RATE_LIMIT` | Never in production | Must be unset |

- [ ] After deploy, the start-up log line `env.integrations_not_configured` is **absent**, and `env.public_secret` is absent.
- [ ] No secret uses a `NEXT_PUBLIC_` prefix.

## 4. Database (MongoDB Atlas)

- [ ] Tier chosen from the sizing in `PERFORMANCE-AND-SCALABILITY.md` §6. Free/shared tiers have operation-rate and connection caps that this app can reach quickly; confirm the current limits on Atlas's pricing page before launch.
- [ ] Transactions available (replica set — every Atlas tier is one).
- [ ] Dedicated database user with `readWrite` on the production database only.
- [ ] Network access restricted (Vercel: Atlas's Vercel integration or the documented egress ranges; VPS: the server's IP only).
- [ ] **Backups**: continuous backup / point-in-time restore enabled (paid tiers). A restore has been **tested** into a scratch cluster.
- [ ] Indexes: run `npm run db:setup` **once against production, after a backup and after reading what it will drop** — it calls `syncIndexes()`, which **drops indexes not in the schemas**. `autoIndex` is off in production, so without this step the app runs without its indexes.
- [ ] Do **not** run `npm run db:seed` against production unless every imported record (coupons `WELCOME10`/`FIRSTORDER`, banners, offers, sample stock) has been reviewed.
- [ ] Atlas alerts on: connections > 80 % of limit, replication lag, disk > 80 %, slow query count.

## 5. Razorpay

- [ ] Full **Test-mode rehearsal** on the production deployment: pay (UPI, card, netbanking), fail then retry, close Checkout then pay late, webhook delivery, order expiry, partial and full refund, duplicate capture handling.
- [ ] Webhook created for `https://<domain>/api/v1/payments/razorpay/webhook` with events `payment.captured`, `payment.authorized`, `payment.failed`, `order.paid`, `refund.created`, `refund.processed`, `refund.failed`; secret matches `RAZORPAY_WEBHOOK_SECRET`; Razorpay dashboard shows 2xx deliveries.
- [ ] Auto-capture setting decided (the code captures authorised payments itself, either way works).
- [ ] Live keys, live webhook and its secret configured **only after** the rehearsal; `RAZORPAY_ALLOW_LIVE=true`.
- [ ] A first real low-value order placed, paid, shipped and refunded end-to-end.

## 6. Scheduled jobs

- [ ] `/api/v1/cron/expire-orders` runs every **1–5 min** (Vercel Pro cron, or an external scheduler such as cron-job.org / GitHub Actions / system cron with the `Authorization: Bearer $CRON_SECRET` header). Currently scheduled **daily** in `vercel.json`.
- [ ] `/api/v1/cron/cleanup-media` runs at least daily (hourly preferred, SEC-11).
- [ ] Each job's success is monitored (heartbeat check, see §8). A job silently failing for a day must alert someone.

## 7. Domain, TLS, CDN

- [ ] Domain and `www` redirect configured; `NEXT_PUBLIC_APP_URL` matches. `SITE.url` in `src/lib/utils.ts` (canonicals, sitemap) equals the real domain.
- [ ] HTTPS only, HSTS enabled (Vercel adds it on its domains; a VPS proxy must add it).
- [ ] Confirm the CDN caches the public catalogue API (`s-maxage`) and **does not cache** any response with `Cache-Control: no-store` (all personal APIs send it).
- [ ] Cloudinary images load from `res.cloudinary.com`; `images.unsplash.com` no longer needed once all product photos are on Cloudinary.

## 8. Monitoring and alerting (minimum viable)

- [ ] Uptime check on `/api/v1/health` every 1 min, plus one on `/` and one on `/shop`.
- [ ] Error tracking (Sentry or equivalent) for server and browser, with personal data scrubbing.
- [ ] Log drain / search (Vercel log drain, Better Stack, Axiom…) with saved alerts on: `api.unhandled`, `db.connect_failed`, `razorpay.request_failed`, `webhook.signature_invalid` bursts, `payment.completion` with result `mismatch`/`duplicate`/`late_unfulfillable`, `refund.deferred_apply_failed`, `email.send_failed`, `ratelimit.upstash_failed`, `admin_login.limiter_unavailable`, `order.expire_failed`, `cron.refund_sweep_failed`.
- [ ] Cron heartbeat (e.g. Better Stack heartbeat or healthchecks.io ping at the end of each successful run).
- [ ] Weekly check: orders with an open `exception` (admin list), webhooks in `failed`/`deferred`, refunds `pending` for > 7 days.

## 9. Extra steps if self-hosting on a VPS

- [ ] Node pinned (`engines` in `package.json` and on the server); run with PM2 or systemd; `npm run build` on CI or the server, `next start` bound to `127.0.0.1`.
- [ ] Nginx/Caddy in front: TLS, HSTS, gzip/brotli, `proxy_set_header X-Real-IP $remote_addr`, and `TRUSTED_CLIENT_IP_HEADER=x-real-ip`. Strip any incoming `X-Forwarded-For` from clients or never read it (SEC-01).
- [ ] Static assets (`/_next/static`) served with long cache headers by the proxy or a CDN (Cloudflare) in front.
- [ ] Multiple processes/instances: configure a **shared Next.js cache handler** (e.g. Redis) — otherwise `revalidateTag("catalog")` refreshes only the instance that handled the admin edit (see performance report §4).
- [ ] Cron via system cron/`curl` with the bearer secret.
- [ ] Graceful shutdown: PM2 `kill_timeout` ≥ 30 s so in-flight checkouts and `after()` emails finish.
- [ ] OS updates, firewall (only 80/443 and SSH by key), fail2ban.

## 10. Release and rollback

- [ ] CI runs `npm run typecheck`, `npm run lint`, `npm test`, `npm run build` on every pull request (no CI config exists in the repository today).
- [ ] Preview deployment tested before promoting to production.
- [ ] Rollback path known: Vercel "Promote previous deployment" / instant rollback; VPS: keep the previous build directory and switch the PM2 process back.
- [ ] Schema changes are additive only; any data migration has a written back-out and a fresh backup.
- [ ] `PRODUCTION-READINESS-AUDIT.md` blockers re-checked after each release candidate.

## 11. Legal and content

- [ ] Privacy policy covers stored IPs/user agents (sessions), order data retention, Razorpay, Cloudinary and Resend as processors.
- [ ] Return, shipping and terms pages match how the admin actually handles returns and refunds.
- [ ] GST invoicing needs confirmed with your accountant (not implemented in the app).
