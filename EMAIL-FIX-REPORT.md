# M&M COLLECTIONS — Email Fix Report

Date: 2 Dec 2026 · Branch: `mm-01` · Not committed, not deployed.

See `EMAIL-SYSTEM-AUDIT.md` for the findings this report addresses.

---

## 1. Fixes implemented

### 1.1 Resend client: `src/server/integrations/email/resend.ts`
- **One safe retry.** A `429` is retried once, honouring `Retry-After` (capped at 2 s). A `5xx` or network timeout is retried once **only when the message has an idempotency key**: the same key is resent, so Resend drops a duplicate if the first attempt did get through. `4xx` rejections (bad key, unverified domain, invalid address) are never retried.
- **Delivery IDs logged.** Every success logs `email.sent` with the Resend email ID, the kind of email (e.g. `order_confirmation`), the attempt number and a **masked** recipient (`a***@example.in`). Failures log `email.send_failed` with the HTTP status and Resend's error name and message. The API key, full addresses and message bodies are never logged.
- **Multiple recipients** (for staff alerts), an empty-recipient guard, and an optional `Reply-To` (`EMAIL_REPLY_TO`).
- **Missing configuration is logged as an error in production** (it was a warning), so it shows up in Vercel logs.
- Still **never throws**: an email can't fail the action that triggered it.

### 1.2 Configuration: `src/server/config/env.ts`, `.env.example`
- `EMAIL_FROM` must now be `Name <addr@domain.tld>` or `addr@domain.tld`. A bad value is reported at server start (`env.integrations_not_configured`) instead of being rejected by Resend later.
- `RESEND_API_KEY` must look like a Resend key (`re_…`).
- New optional `EMAIL_REPLY_TO`.
- `.env.example` now explains that **both** variables are required, and how the `resend.dev` test sender behaves.

### 1.3 New emails: `src/server/services/notification.service.ts` (new)
| Email | Fired from | Recipient | Idempotency key | Fires exactly once because… |
|---|---|---|---|---|
| **Order confirmation and payment receipt** (items, sizes/colours, quantities, INR subtotal/discount/shipping/total, address, link, support contact) | `completePayment()` when the outcome is `paid` or `late_paid` | Email typed at checkout (works for guests) | `order-confirmation-<orderId>` | Only the one completion whose conditional update marks the order paid returns that outcome. Verify, webhook and reconcile replays return `already_paid`. |
| **Staff: new paid order** | same, plus `late_unfulfillable` (flagged "Action needed") | `notifications.alertEmails`, else the store contact email | `admin-new-order-<orderId>` | same; obeys the **New orders** switch |
| **Staff: payment failed** | `recordPaymentFailure()` when it first records a Razorpay payment ID | same | `admin-payment-failed-<paymentId>` | The DB update skips a failure already recorded; obeys the **Failed payments** switch |
| **Refund initiated** | `recordRefund()` when a refund is first recorded as `pending` | Checkout email | `refund-<refundId>-initiated` | Only on the write that changed the refund (admin, webhook or sync, whichever comes first) |
| **Refund completed** | `recordRefund()` when a refund first becomes `processed` | Checkout email | `refund-<refundId>-completed` | same; a redelivered `refund.processed` is a no-op |
| **Order cancelled by staff** (paid orders only; the internal staff note is **never** included) | `updateOrderStatus()` after the status move and audit | Checkout email | `cancel-<orderId>` (shared with customer cancellation) | One-way status move; shared key |

An order paid after its stock ran out (`late_unfulfillable`) is **not** confirmed to the customer. Staff get an "action needed" alert to refund or arrange stock.

All of these run **after the database transaction commits**, through `deferEmail()`. Inside a request, `deferEmail()` uses Next.js `after()`, so a slow email never delays checkout, payment verification, the Razorpay webhook or an admin action. Outside a request it runs inline. It never throws.

### 1.4 Existing flows hardened
- `customer-auth.service.ts`: the welcome email is sent after the response, and its link uses only `NEXT_PUBLIC_APP_URL` (no request-host fallback). The reset email now has an idempotency key derived from the token **hash** (never the token). Password-changed emails include the store support contact.
- `after-sales.service.ts`: the cancellation and return emails keep their content and keys. They now include the support contact, use the shared URL helper, are tagged by kind in logs, and are sent after the response.
- `templates.ts`: added `<meta viewport>`/charset/title, a support-contact footer, `formatInr()` (₹1,00,000 / ₹1,299.50), India-time dates, and order, staff and payment-failed templates. The existing visual design is unchanged: same colours, layout, button and wordmark.

---

## 2. Files changed

| File | Change |
|---|---|
| `src/server/integrations/email/resend.ts` | Retry, logging with ID and masked recipient, multiple recipients, Reply-To |
| `src/server/integrations/email/templates.ts` | New templates, contact footer, INR/date formatting, viewport meta |
| `src/server/services/notification.service.ts` | **New**: order, payment, refund, cancellation and staff emails, `deferEmail`, `publicAppUrl` |
| `src/server/services/payment.service.ts` | Calls `notifyOrderPaid` after commit; calls `notifyPaymentFailed` on the first recorded failure |
| `src/server/services/refund.service.ts` | `recordRefund` → `writeRefund` (unchanged logic) and a post-commit refund email |
| `src/server/services/admin-order.service.ts` | Staff cancellation email |
| `src/server/services/customer-auth.service.ts` | Welcome after the response with a safe URL; reset idempotency key; contact in password-changed |
| `src/server/services/after-sales.service.ts` | Shared helpers, contact footer, kinds |
| `src/server/config/env.ts`, `.env.example` | Stricter validation, `EMAIL_REPLY_TO`, docs |
| `src/server/integrations/email/email.test.ts` | **New**: 19 unit tests |
| `src/server/services/after-sales.test.ts` | +5 end-to-end email flow tests |
| `src/server/services/customer-auth.test.ts` | +3 account email tests; the reset-failure test now expects the safe retry |
| `src/server/services/payments.test.ts` | Runs `after()` work after the response, as production does (removes a timing flake the new post-response work exposed) |

Payment, order, refund, stock, coupon and authentication logic is unchanged. The only edits in those services are the post-commit email calls and capturing the order ID for them.

---

## 3. Tests performed

| Check | Result |
|---|---|
| `npm run typecheck` | ✅ no errors |
| `npm run lint` | ✅ no warnings or errors |
| `npm test`: full suite | ✅ **770 / 770 passed** in 32 files (baseline before changes: 743 / 743 in 31 files) |
| `npm run build`: production build | ✅ succeeded |
| Client-bundle secret scan | ✅ the Resend key value and the Resend endpoint appear in 0 of 204 client files |

New and updated tests, by area:

- **Email service unit tests** (`email.test.ts`): configuration rules; not-configured sends nothing; loud in production; correct payload and headers; delivery ID logged; masked recipient; key never logged; multiple recipients and Reply-To; empty recipient; 429 retry with Retry-After; 5xx and network retry only with a key, reusing the same key; no retry on 401/403/422; gives up after one retry without throwing.
- **Template rendering**: INR formatting (₹0, ₹1,299, ₹1,299.50, ₹1,00,000, ₹0.05); IST date; order confirmation content (number, items, sizes and colours, quantities, subtotal, discount and coupon, "Shipping Charges Applicable", total, address, link, contact); shipping amount when charged; escaping of `<script>`, `<img>` and `<b>` in every template; no placeholder or `undefined`/`null`/`NaN` text in any template; staff-alert content; reset link preserved exactly.
- **Registration**: one welcome email, sent after the response, linking to the configured store URL; registration succeeds with Resend down.
- **Forgot / reset password**: the existing 20+ tests still pass, plus a Resend 500 is retried once with the same `password-reset-…` key, and the token and API key never appear in logs.
- **Password changed**: email sent after a change.
- **Order confirmation, end to end**: real checkout → Razorpay `payment.captured` ×2 + `order.paid` → **exactly one** confirmation and **one** staff alert, with the right content and stable keys.
- **Cancellation**: staff cancellation → one email, internal note not included. Customer cancellation, even with five simultaneous requests → one email.
- **Refunds**: admin refund → "initiated" once; `refund.created` + `refund.processed` ×2 → "complete" once.
- **Returns**: request and status-change emails (existing tests and a new contact-footer test).
- **Duplicate prevention**: every case above, plus failed-payment alerts sent once per Razorpay payment ID.
- **Failure handling**: Resend down during `payment.captured` → webhook 200, order paid, stock sold, each email tried twice with one key, failure logged, no secrets or raw addresses in logs.
- **Settings**: the New orders and Failed payments switches are respected; guest orders link to Track Order at the checkout email; late-unfulfillable alerts staff only.

---

## 4. What was **not** verified

- **Real delivery to an inbox was not tested.** No test recipient is configured, `EMAIL_FROM` is empty, and the Resend account has no verified domain. All sending was against a fake Resend. A Resend `200`/ID only means Resend accepted the email, not that it reached an inbox.
- **Production environment variables** (Vercel) couldn't be inspected: no Vercel project is linked here. It's unknown whether `RESEND_API_KEY`, `EMAIL_FROM` and `NEXT_PUBLIC_APP_URL` are set there.
- Resend read-only checks (local key): the key is valid, there are **0 domains** and **0 emails ever sent**.

## 5. Remaining limitations and open items

1. **Configuration is still required** before any email is delivered: see `EMAIL-PRODUCTION-CHECKLIST.md`.
2. **Low-stock and daily-summary alerts** are offered in Settings but not implemented. They need inventory hooks and a new daily cron. Recommendation: implement them, or hide those two switches until they exist.
3. **The contact form and newsletter don't send or store anything** (client-only success messages). Customer messages are currently lost. This needs a decision on where messages go and on spam protection; the newsletter also needs a list provider and consent handling.
4. **Staff alert recipients** come from the store contact email (Admin → Settings). The `alertEmails` list exists in the database but has no admin UI.
5. **No bounce/complaint handling**: Resend webhooks aren't consumed. Bounces are visible only in the Resend dashboard.
6. **No persistent "outbox"**: failed sends are logged (Vercel logs) but not stored for automatic re-send. One automatic retry plus idempotency keys covers transient errors. A queue wasn't added: the audit didn't show a need for one at this volume.
7. Shipping and delivery status emails (Shipped / Out for delivery / Delivered) weren't requested and aren't implemented.
