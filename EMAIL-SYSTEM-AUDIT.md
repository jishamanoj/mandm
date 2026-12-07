# M&M COLLECTIONS — Email System Audit

Date: 2 Dec 2026 · Branch: `mm-01` · Scope: every email the app sends or claims to send.

Evidence used: source code, the existing and new automated tests, the local environment files (checked for presence and format only; no values were printed), and two **read-only** Resend API calls made with the local key (list domains, list sent emails). No email was sent, and no orders, payments or database records were created against real services.

---

## 1. Summary

**Before this work, no email of any kind was being delivered.** There were two independent reasons:

1. **Configuration (blocks everything):** `.env.local` has `RESEND_API_KEY` but `EMAIL_FROM` is empty. `sendEmail()` checks that both are set and otherwise returns `not_configured` without calling Resend. The Resend account also has **no domain added**, and its email log shows **0 emails ever sent**.
2. **Missing code:** the most important commerce emails were never written. There was no order confirmation or payment receipt, no refund email, no email when staff cancel an order, and no staff alert for new orders or failed payments, even though Admin → Settings offers switches for those alerts.

The flows that *were* implemented (welcome, password reset, password changed, customer cancellation, return request and return status) are wired correctly, never fail the action that triggers them, and only send after the database change. They just never reached Resend because of reason 1.

---

## 2. Architecture

| Piece | Location | Notes |
|---|---|---|
| Resend client | `src/server/integrations/email/resend.ts` | Direct `fetch` to `https://api.resend.com/emails`. The `resend` npm package isn't used. Server-only (`import "server-only"`). |
| Templates | `src/server/integrations/email/templates.ts` | Inline-styled HTML with a plain-text version. Values are HTML-escaped. |
| Config | `src/server/config/env.ts` → group `email` | `RESEND_API_KEY` and `EMAIL_FROM` are validated on first use. Never `NEXT_PUBLIC_`. |
| Link base URL | `NEXT_PUBLIC_APP_URL` | Reset links require it in production (the code refuses to build a reset link from the request host). |
| Staff alert settings | `store_settings.notifications` | `newOrder`, `paymentFailed`, `lowStock`, `dailySummary`, `alertEmails`. The UI says alerts are "Sent to" the store contact email. |

---

## 3. Inventory (state before fixes)

| # | Email event | Trigger location | Recipient | Template | Service | Connected? | Functional? |
|---|---|---|---|---|---|---|---|
| 1 | Welcome / registration | `registerCustomer()` ← `POST /api/v1/auth/register` | Account email | `welcomeEmail` | `customer-auth.service.ts` | Yes | **No:** config. Also, the "Start shopping" link fell back to the **request's host** when `NEXT_PUBLIC_APP_URL` was unset. The send was awaited inside the request. |
| 2 | Forgot password | `requestPasswordReset()` via `after()` ← `POST /api/v1/auth/forgot-password` | Account email (only if the account exists and isn't blocked) | `passwordResetEmail` | same | Yes | **No:** config. Logic is sound: hashed single-use token, 30-minute expiry, 60-second atomic cooldown, the cooldown is lifted on a failed send, and the response looks the same whether or not the account exists. There was no idempotency key, so a timed-out send couldn't be retried safely. |
| 3 | Password reset completed | `resetPassword()` ← `POST /api/v1/auth/reset-password` | Account email | `passwordChangedEmail` | same | Yes | **No:** config |
| 4 | Password changed (signed in) | `changeCustomerPassword()` ← `POST /api/v1/auth/change-password` | Account email | `passwordChangedEmail` | same | Yes | **No:** config. Said "contact us" but gave no contact details. |
| 5 | **Order confirmation** | — | — | — | — | **No: not implemented** | **No** |
| 6 | **Payment success** | — | — | — | — | **No: not implemented** | **No** |
| 7 | Order cancelled by customer | `cancelByCustomer()` ← `POST /api/v1/orders/[id]/cancel` | Account email | `orderUpdateEmail` | `after-sales.service.ts` | Yes, after the transaction, key `cancel-<orderId>` | **No:** config |
| 8 | **Order cancelled by staff** | `updateOrderStatus()` ← `PATCH /api/v1/admin/orders/[id]/status` | — | — | — | **No: not implemented** | **No** |
| 9 | **Refund initiated** | `createRefund()` / refund webhook / sync | — | — | `refund.service.ts` | **No: not implemented** | **No** |
| 10 | **Refund completed** | `refund.processed` webhook / sync | — | — | `refund.service.ts` | **No: not implemented** | **No** |
| 11 | Return request received | `createReturnRequest()` ← `POST /api/v1/orders/[id]/returns` | Account email | `orderUpdateEmail` | `after-sales.service.ts` | Yes, after the transaction | **No:** config |
| 12 | Return approved / rejected / processing / completed | `adminUpdateReturn()` ← `PATCH /api/v1/admin/returns/[id]` | Account email | `orderUpdateEmail` | `after-sales.service.ts` | Yes, one key per status | **No:** config |
| 13 | **Admin: new paid order** | — (the switch exists, and the UI says "An email … for every paid order") | — | — | — | **No: not implemented** | **No** |
| 14 | **Admin: failed payment** | — (the switch exists) | — | — | — | **No: not implemented** | **No** |
| 15 | Admin: low stock | — (the switch exists) | — | — | — | **No: not implemented** | **No** (not fixed, see §6) |
| 16 | Admin: daily summary | — (the switch exists) | — | — | — | **No: not implemented** | **No** (not fixed, see §6) |
| 17 | Contact form | `ContactForm.tsx`: client only, shows "sent" after a 700 ms timer | Nobody | — | — | **No** | **No: messages are lost** (not fixed, see §6) |
| 18 | Newsletter sign-up | `Newsletter.tsx`: client only, shows success | Nobody | — | — | **No** | **No: sign-ups are lost** (not fixed, see §6) |
| 19 | Email address verification | — (`emailVerifiedAt` field exists) | — | — | — | Not implemented | Not functional |
| 20 | Admin account emails (password change, new sign-in) | — | — | — | — | Not implemented | Not needed for go-live |

---

## 4. Resend configuration audit

| Check | Result |
|---|---|
| `RESEND_API_KEY` (local) | **Set**, `re_` format. **Valid**: a read-only `GET /domains` returned HTTP 200. |
| `EMAIL_FROM` (local) | **Empty** → `isConfigured("email") === false` → every email is skipped (**root cause #1**). |
| `EMAIL_FROM` format validation | Before: any non-empty string was accepted (`"orders"` passed). Now: it must be an address (see the fix report). |
| Sender domain in Resend | **No domains added** (`GET /domains` returned an empty list). Until a domain is verified, Resend only accepts `onboarding@resend.dev` as sender, and only delivers to the Resend account owner's own address (**root cause #2**). |
| SPF / DKIM / DMARC | Not set up: there's no domain in Resend, so no records exist. See `EMAIL-PRODUCTION-CHECKLIST.md`. |
| Resend email log | **0 emails** ever sent from this account (read-only `GET /emails`). |
| Key server-side only | **Yes.** It's read only in `env.ts`/`resend.ts` (both `server-only`). A production build was scanned: the key value and the Resend endpoint appear in **0 of 204** client files. `instrumentation.ts` flags any `NEXT_PUBLIC_*KEY/SECRET`. |
| `NEXT_PUBLIC_APP_URL` (local) | Set to a localhost URL (correct for local). Production value **can't be checked** from here: no Vercel project is linked. |
| Production vs development | In production without `NEXT_PUBLIC_APP_URL`, reset emails are refused (logged `auth.reset_link_unconfigured`). Development falls back to `http://localhost:3000`. |
| Resend error handling | Before: errors were caught and logged (never thrown). There was no retry, and 429 rate limits were not handled. |
| Delivery response IDs | Before: the ID was returned but **never logged**, so a send couldn't be traced in Resend. |
| Rate limits | Resend's default is a few requests per second per account. The app sends one to three emails per action, well below that, but a 429 was treated as a permanent failure. |
| Webhooks from Resend (bounces/complaints) | Not implemented. Delivery after the API accepts an email is visible only in the Resend dashboard. |

---

## 5. Flow verification (code paths)

| Flow | Trigger called? | Recipient correct? | Template OK? | Resend called? | Failure safe? | Duplicates possible? | After DB commit? |
|---|---|---|---|---|---|---|---|
| Registration | Yes | Yes | Yes | Only if configured | Yes | No (key `welcome-<userId>`) | Yes |
| Forgot password | Yes (after the response) | Yes | Yes | Only if configured | Yes, and the cooldown is lifted on failure | No (atomic 60 s cooldown) | Yes |
| Password reset | Yes | Yes | Yes | Only if configured | Yes | One per reset | Yes |
| Order confirmation | **No: missing** | — | — | — | — | — | — |
| Payment success | **No: missing** | — | — | — | — | — | — |
| Customer cancellation | Yes | Account email | Yes | Only if configured | Yes | No | Yes |
| Staff cancellation | **No: missing** | — | — | — | — | — | — |
| Refund initiated/completed | **No: missing** | — | — | — | — | — | — |
| Return request | Yes | Account email | Yes | Only if configured | Yes | No | Yes |
| Return status | Yes | Account email | Yes | Only if configured | Yes | No (one key per status) | Yes |
| Admin alerts | **No: missing** | — | — | — | — | — | — |

Could an email failure break checkout or payment? **No**, before or after the fixes: `sendEmail` never throws, and none of the payment code called it. After the fixes, payment emails run **after** the transaction commits, inside a never-throwing wrapper, and (in a request) after the HTTP response via `after()`. A test proves that a Resend outage during `payment.captured` still leaves the order paid, the stock sold and the webhook answered 200.

---

## 6. Root causes

| # | Problem | Root cause (evidence) | Status |
|---|---|---|---|
| RC1 | No email sent at all (local) | `EMAIL_FROM` empty in `.env.local`. `sendEmail` returns `not_configured` (`resend.ts`, `env.ts` group `email`). | **Manual:** set `EMAIL_FROM` |
| RC2 | Couldn't deliver to customers even with `EMAIL_FROM` set | No domain added or verified in Resend (`GET /domains` → `[]`) | **Manual:** add and verify the domain |
| RC3 | No order confirmation or payment email | Never implemented. `completePayment()` had no email call. | **Fixed** |
| RC4 | No refund emails | Never implemented in `refund.service.ts` | **Fixed** |
| RC5 | No email when staff cancel a paid order | `updateOrderStatus()` had no email call | **Fixed** |
| RC6 | Admin "new order" / "failed payment" alerts advertised but never sent | No sender existed for `notifications.*` | **Fixed** (new order, failed payment) |
| RC7 | A transient Resend error or 429 lost the email | No retry; the reset email had no idempotency key | **Fixed** |
| RC8 | Sends couldn't be traced | The Resend email ID was never logged | **Fixed** |
| RC9 | Welcome link could point at the request's host | `appUrl(meta.origin)` fallback | **Fixed** |
| RC10 | Invalid `EMAIL_FROM` (e.g. `orders`) accepted at startup, rejected later by Resend | Validation only checked "non-empty" | **Fixed** |
| RC11 | Emails had no support contact | Templates had no footer contact | **Fixed** (uses Admin → Settings email/phone) |
| RC12 | Low-stock and daily-summary alerts advertised but not sent | Never implemented. They need inventory hooks and a new cron job. | **Open** (product decision) |
| RC13 | Contact form and newsletter show success but do nothing | Client-only `setTimeout` / `setDone(true)` | **Open:** needs a backend endpoint plus spam protection, and (newsletter) a list provider and consent handling |

## 7. Template audit (before fixes)

- Branding: text wordmark "M&M COLLECTIONS" in brand colours. No image logo. That's acceptable and avoids `.webp`, which Outlook doesn't render.
- Mobile: a 520 px max-width single column. There was no `<meta viewport>`; **added**.
- Escaping: names, product names, notes and titles were escaped. **Verified by test**: `<script>`, `<img>` and `<b>` never reach the HTML.
- Currency, dates, items, order IDs: no order template existed. The new templates use `en-IN` INR formatting (₹1,00,000 / ₹1,299.50) and India-time dates.
- Links: reset (`/reset-password?token=`), account order (`/account/orders/<no>`) and shop (`/shop`) all point to existing pages. Guests now get `/track-order?id=<no>`, which also exists.
- Placeholders: none found. A test asserts that no template contains `undefined`, `null`, `NaN`, `TODO`, `{{` or `${`.
