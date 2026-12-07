# M&M COLLECTIONS — Email Production Checklist

Work through this in order. Nothing here requires a code change. Never paste key values into chat, tickets or logs.

---

## 1. Resend account and domain

- [ ] Sign in to Resend, open **Domains → Add Domain**, and enter the domain you'll send from. A sub-domain such as `mail.<your-domain>` is recommended: it keeps your main domain's reputation separate.
- [ ] Choose the region closest to your customers (e.g. `ap-south-1`, Mumbai), if offered.
- [ ] At your DNS provider, add **exactly** the records Resend shows:
  - [ ] **SPF**: a `TXT` record on the `send` sub-domain (`v=spf1 include:amazonses.com ~all`) plus the `MX` record Resend lists for bounces.
  - [ ] **DKIM**: the `TXT` record `resend._domainkey…` with the public key Resend shows.
  - [ ] **DMARC** (recommended; Gmail and Yahoo require it for bulk senders): `TXT` at `_dmarc.<your-domain>`. Start with
        `v=DMARC1; p=none; rua=mailto:dmarc@<your-domain>`, then move to `p=quarantine` once reports look clean.
  - [ ] If the root domain already has an SPF record, **don't add a second one**: merge them into a single SPF record.
- [ ] In Resend, click **Verify** and wait until the domain shows **Verified** (DNS can take from minutes to a few hours).
- [ ] **Sending access only:** create a new API key in **API Keys** with *Sending access*, limited to that domain. Use it in production. Don't reuse the local full-access key.

## 2. Environment variables (Vercel → Project → Settings → Environment Variables)

| Variable | Required | Value | Notes |
|---|---|---|---|
| `RESEND_API_KEY` | **Yes** | The sending-only key from step 1 | Server-only. **Never** prefix with `NEXT_PUBLIC_`. |
| `EMAIL_FROM` | **Yes** | `M&M COLLECTIONS <orders@mail.<your-domain>>` | Must use the **verified** domain. With either this or the key missing, **no email is sent**. |
| `EMAIL_REPLY_TO` | Optional | Your support inbox, e.g. `support@<your-domain>` | Where customer replies go. |
| `NEXT_PUBLIC_APP_URL` | **Yes** | `https://<your-domain>` (no trailing slash) | **Password reset emails are refused in production without it.** It's also used for all order/account links. |

- [ ] Set them for **Production** (and **Preview**, if you test on previews; Preview can use the `resend.dev` sender, see §4).
- [ ] **Redeploy** after changing variables. Vercel only applies them on a new deployment.
- [ ] After the deploy, check the Vercel logs at start-up: there should be **no** `env.integrations_not_configured` entry mentioning `email`.

## 3. In the admin panel

- [ ] **Admin → Settings → Contact details → Email**: set the inbox that should receive **staff alerts** (new paid orders, failed payments). The same email and phone appear as the support contact in customer emails.
- [ ] **Admin → Settings → Notifications**: choose whether **New orders** and **Failed payments** alerts are on.
  (*Low stock* and *Daily summary* aren't implemented yet; those switches currently do nothing.)

## 4. Safe delivery verification (no real customers, no real payments)

Do these on a **Preview** or local deployment using Razorpay **Test Mode** keys.

1. **Sender check (local, before the domain is verified):** set `EMAIL_FROM="M&M COLLECTIONS <onboarding@resend.dev>"` in `.env.local`. Resend then delivers **only** to the email address of your own Resend account, so use that address as the test customer.
2. **Forgot password:** on `/forgot-password`, enter the test account's email. Check that:
   - The server log shows `email.sent` with an `id` and `kind: "password_reset"`.
   - In Resend → **Emails**, that ID shows **Delivered** (not just *Sent*).
   - The email arrives (check spam too), and the link opens `/reset-password` on the right domain and works once.
3. **Registration:** create an account with a test address you own → `kind: "welcome"`.
4. **Order confirmation:** place an order, pay with a Razorpay **test** UPI or card → `order_confirmation` to the customer and `admin_new_order` to the store email. Check the items, quantities, ₹ amounts and links.
5. **Cancellation and refund (Test Mode only):** cancel the test order from the admin, then refund it from **Payments** → `order_cancelled_by_staff`, `refund_initiated`, and later `refund_completed` (after Razorpay sends `refund.processed`).
6. **Returns:** for a *delivered* test order, request a return, then approve or reject it in the admin.
7. In Resend → **Emails**, confirm each ID's status is **Delivered**. A **Bounced** or **Complained** status needs attention.
8. Send one test email to a Gmail address and use **Show original**: **SPF: PASS**, **DKIM: PASS**, **DMARC: PASS**.

Don't use real customer addresses, live Razorpay keys or real refunds for these tests.

## 5. Monitoring after launch

- Vercel logs: search for `email.send_failed`, `email.not_configured`, `email.no_staff_recipient` and `auth.reset_link_unconfigured`. Each failure line includes the `kind`, the HTTP `status` and a masked recipient.
- Resend dashboard → **Emails**: delivery, bounce and complaint status for each `email.sent` ID.
- Resend's free plan has daily and monthly sending limits. Check that your expected order volume, multiplied by 2–3 emails per order, fits your plan.

## 6. Troubleshooting

| Symptom (log / Resend) | Cause | Fix |
|---|---|---|
| `email.not_configured` | `RESEND_API_KEY` or `EMAIL_FROM` missing or invalid | Set both, then redeploy |
| `Resend 401` / `403` | Wrong or revoked key, or a sending-only key used with a domain it doesn't cover | Create a new key; check the domain restriction |
| `Resend 403 … domain is not verified` / `422 validation_error` on `from` | `EMAIL_FROM` domain not verified | Finish §1 |
| Only *your own* address receives mail | Still using `onboarding@resend.dev` | Switch to the verified domain |
| `Resend 429` repeatedly | Rate limit | The app retries once automatically. Upgrade the plan if it persists. |
| Reset email never sent in production; `auth.reset_link_unconfigured` | `NEXT_PUBLIC_APP_URL` missing | Set it, then redeploy |
| Emails land in spam | SPF/DKIM/DMARC missing or failing | §1 and §4 step 8 |
