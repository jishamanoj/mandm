import "server-only";

/** Transactional email templates: simple, inline-styled HTML plus a plain-text version. */

const BRAND = "M&M COLLECTIONS";

const escape = (s: string) => s.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!);

/** Store support details shown in the footer (from Admin → Settings). Both optional. */
export interface StoreContact {
  email?: string;
  phone?: string;
}

const inrWhole = new Intl.NumberFormat("en-IN", { style: "currency", currency: "INR", maximumFractionDigits: 0 });
const inrPaise = new Intl.NumberFormat("en-IN", { style: "currency", currency: "INR", minimumFractionDigits: 2, maximumFractionDigits: 2 });

/** Integer paise → "₹1,299" or "₹1,299.50". */
export function formatInr(paise: number) {
  return paise % 100 === 0 ? inrWhole.format(paise / 100) : inrPaise.format(paise / 100);
}

/** "2 Dec 2026", in India time whatever the server's time zone. */
export const formatDateIst = (d: Date) => new Intl.DateTimeFormat("en-IN", { day: "numeric", month: "short", year: "numeric", timeZone: "Asia/Kolkata" }).format(d);

const firstName = (name: string) => name.trim().split(/\s+/)[0] || "there";

function contactHtml(c?: StoreContact) {
  const parts = [c?.email && `<a href="mailto:${escape(c.email)}" style="color:#8a8a8a">${escape(c.email)}</a>`, c?.phone && escape(c.phone)].filter(Boolean);
  return parts.length ? `<p style="font-size:12px;color:#8a8a8a;margin:4px 0 0">Questions? Contact us at ${parts.join(" · ")}</p>` : "";
}
function contactText(c?: StoreContact) {
  const parts = [c?.email, c?.phone].filter(Boolean);
  return parts.length ? `\n\nQuestions? Contact us at ${parts.join(" · ")}` : "";
}

function layout(title: string, body: string, contact?: StoreContact, footer = `You received this email because of activity on your ${BRAND} account.`) {
  return `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${escape(title)}</title></head><body style="margin:0;background:#f7f3ee;font-family:Arial,Helvetica,sans-serif;color:#1f1f1f">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0"><tr><td align="center" style="padding:32px 16px">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="max-width:520px;background:#ffffff;border-radius:16px;padding:32px">
<tr><td style="font-size:20px;font-weight:bold;letter-spacing:1px;color:#2a0f11;padding-bottom:20px">M&amp;M COLLECTIONS</td></tr>
<tr><td style="font-size:18px;font-weight:bold;padding-bottom:12px">${escape(title)}</td></tr>
<tr><td style="font-size:15px;line-height:24px">${body}</td></tr>
</table>
<p style="font-size:12px;color:#8a8a8a;margin-top:16px">${escape(footer)}</p>${contactHtml(contact)}
</td></tr></table></body></html>`;
}

const button = (href: string, label: string) =>
  `<p style="margin:24px 0"><a href="${escape(href)}" style="background:#b3121b;color:#ffffff;text-decoration:none;padding:12px 24px;border-radius:999px;font-weight:bold;display:inline-block">${escape(label)}</a></p>`;

export function passwordResetEmail(name: string, url: string, minutes: number) {
  const first = firstName(name);
  return {
    subject: "Reset Your M&M Collections Password",
    html: layout(
      "Reset your password",
      `<p>Hi ${escape(first)},</p><p>We received a request to reset your password. This link works once and expires in ${minutes} minutes.</p>${button(url, "Reset Password")}<p style="font-size:13px;color:#6b6b6b">If you didn't request a password reset, you can ignore this email — your password won't change.</p>`,
    ),
    text: `Hi ${first},\n\nReset your ${BRAND} password using this link (valid once, for ${minutes} minutes):\n${url}\n\nIf you didn't request a password reset, ignore this email — your password won't change.`,
  };
}

/** `shopUrl` null → no button (the store's public URL isn't configured). */
export function welcomeEmail(name: string, shopUrl: string | null) {
  const first = firstName(name);
  return {
    subject: `Welcome to ${BRAND}`,
    html: layout(
      `Welcome, ${first}!`,
      `<p>Your account is ready. Save addresses for faster checkout, keep a wishlist and track your orders in one place.</p>${shopUrl ? button(shopUrl, "Start shopping") : ""}`,
    ),
    text: `Welcome to ${BRAND}, ${first}!\n\nYour account is ready.${shopUrl ? ` Start shopping: ${shopUrl}` : ""}`,
  };
}

export function passwordChangedEmail(name: string, contact?: StoreContact) {
  const first = firstName(name);
  return {
    subject: `Your ${BRAND} password was changed`,
    html: layout(
      "Your password was changed",
      `<p>Hi ${escape(first)},</p><p>The password for your account was just changed and other devices were signed out.</p><p style="font-size:13px;color:#6b6b6b">If this wasn't you, reset your password straight away and contact us.</p>`,
      contact,
    ),
    text: `Hi ${first},\n\nThe password for your ${BRAND} account was just changed and other devices were signed out. If this wasn't you, reset your password straight away and contact us.${contactText(contact)}`,
  };
}

/** An update about an order's cancellation, return or refund, sent to the customer. */
export function orderUpdateEmail(name: string, orderNumber: string, title: string, lines: string[], url: string | null, contact?: StoreContact) {
  const first = firstName(name);
  return {
    subject: `${title} — order ${orderNumber}`,
    html: layout(title, `<p>Hi ${escape(first)},</p><p>Order <strong>${escape(orderNumber)}</strong></p>${lines.map((l) => `<p>${escape(l)}</p>`).join("")}${url ? button(url, "View your order") : ""}`, contact),
    text: `Hi ${first},\n\n${title}\nOrder ${orderNumber}\n\n${lines.join("\n")}${url ? `\n\n${url}` : ""}${contactText(contact)}`,
  };
}

/* ---------- Orders ---------- */

export interface OrderEmailData {
  orderNumber: string;
  customerName: string;
  placedAt: Date;
  items: { name: string; size?: string | null; color?: string | null; quantity: number; lineTotalPaise: number }[];
  subtotalPaise: number;
  discountPaise: number;
  couponCode?: string | null;
  /** null → "Shipping Charges Applicable" (no amount calculated). */
  shippingPaise: number | null;
  totalPaise: number;
  shippingAddress: { fullName?: string | null; house: string; street: string; city: string; district: string; state: string; pincode: string };
}

const variant = (i: OrderEmailData["items"][number]) => [i.size && `Size ${i.size}`, i.color].filter(Boolean).join(" · ");
const SHIPPING_NOTICE = "Shipping Charges Applicable";

function orderTable(o: OrderEmailData) {
  const row = (label: string, value: string, strong = false) =>
    `<tr><td style="padding:4px 0;${strong ? "font-weight:bold" : "color:#4a4a4a"}">${label}</td><td align="right" style="padding:4px 0;${strong ? "font-weight:bold" : ""}">${value}</td></tr>`;
  const items = o.items
    .map(
      (i) =>
        `<tr><td style="padding:8px 0;border-bottom:1px solid #eee">${escape(i.name)}${variant(i) ? `<br><span style="font-size:13px;color:#6b6b6b">${escape(variant(i))}</span>` : ""}<br><span style="font-size:13px;color:#6b6b6b">Qty ${i.quantity}</span></td><td align="right" valign="top" style="padding:8px 0;border-bottom:1px solid #eee;white-space:nowrap">${formatInr(i.lineTotalPaise)}</td></tr>`,
    )
    .join("");
  return `<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="font-size:14px;margin:16px 0">${items}
${row("Subtotal", formatInr(o.subtotalPaise))}
${o.discountPaise > 0 ? row(`Discount${o.couponCode ? ` (${escape(o.couponCode)})` : ""}`, `−${formatInr(o.discountPaise)}`) : ""}
${row("Shipping", o.shippingPaise === null ? SHIPPING_NOTICE : formatInr(o.shippingPaise))}
${row("Total paid", formatInr(o.totalPaise), true)}</table>`;
}

function orderText(o: OrderEmailData) {
  return [
    ...o.items.map((i) => `- ${i.name}${variant(i) ? ` (${variant(i)})` : ""} × ${i.quantity}: ${formatInr(i.lineTotalPaise)}`),
    `Subtotal: ${formatInr(o.subtotalPaise)}`,
    ...(o.discountPaise > 0 ? [`Discount${o.couponCode ? ` (${o.couponCode})` : ""}: −${formatInr(o.discountPaise)}`] : []),
    `Shipping: ${o.shippingPaise === null ? SHIPPING_NOTICE : formatInr(o.shippingPaise)}`,
    `Total paid: ${formatInr(o.totalPaise)}`,
  ].join("\n");
}

const addressLines = (a: OrderEmailData["shippingAddress"]) => [a.fullName, a.house, a.street, `${a.city}, ${a.district}`, `${a.state} ${a.pincode}`].filter((l): l is string => !!l);

/** Sent once, when the payment for an order is confirmed (online payment only — no COD). */
export function orderConfirmationEmail(o: OrderEmailData, url: string | null, contact?: StoreContact) {
  const first = firstName(o.customerName);
  const address = addressLines(o.shippingAddress);
  return {
    subject: `Order confirmed — ${o.orderNumber}`,
    html: layout(
      "Thank you for your order!",
      `<p>Hi ${escape(first)},</p><p>We've received your payment and your order <strong>${escape(o.orderNumber)}</strong> (placed ${escape(formatDateIst(o.placedAt))}) is confirmed. We'll let you know if anything changes.</p>${orderTable(o)}<p style="margin:0;font-weight:bold">Delivering to</p><p style="margin:4px 0 0;color:#4a4a4a">${address.map(escape).join("<br>")}</p>${url ? button(url, "View your order") : ""}`,
      contact,
      `You received this email because you placed an order with ${BRAND}.`,
    ),
    text: `Hi ${first},\n\nWe've received your payment and your order ${o.orderNumber} (placed ${formatDateIst(o.placedAt)}) is confirmed.\n\n${orderText(o)}\n\nDelivering to:\n${address.join("\n")}${url ? `\n\nView your order: ${url}` : ""}${contactText(contact)}`,
  };
}

/** Staff alert for a newly paid order. `attention` flags an order that needs action (e.g. paid after stock ran out). */
export function adminNewOrderEmail(o: OrderEmailData & { customerEmail: string; customerMobile: string }, adminUrl: string | null, attention: string | null) {
  const title = attention ? `Paid order needs attention — ${o.orderNumber}` : `New paid order — ${o.orderNumber}`;
  return {
    subject: `${title} (${formatInr(o.totalPaise)})`,
    html: layout(
      title,
      `${attention ? `<p style="background:#fff4e5;border-radius:8px;padding:12px;color:#7a4b00"><strong>Action needed:</strong> ${escape(attention)}</p>` : ""}<p><strong>${escape(o.customerName)}</strong><br>${escape(o.customerEmail)} · ${escape(o.customerMobile)}</p>${orderTable(o)}<p style="margin:0;font-weight:bold">Ship to</p><p style="margin:4px 0 0;color:#4a4a4a">${addressLines(o.shippingAddress).map(escape).join("<br>")}</p>${adminUrl ? button(adminUrl, "Open in admin") : ""}`,
      undefined,
      `Staff alert from ${BRAND}. Turn these off in Admin → Settings → Notifications.`,
    ),
    text: `${title}\n${attention ? `\nACTION NEEDED: ${attention}\n` : ""}\nCustomer: ${o.customerName} (${o.customerEmail}, ${o.customerMobile})\n\n${orderText(o)}\n\nShip to:\n${addressLines(o.shippingAddress).join("\n")}${adminUrl ? `\n\n${adminUrl}` : ""}`,
  };
}

/** Staff alert for a failed payment attempt. No card, UPI or bank details are included. */
export function adminPaymentFailedEmail(orderNumber: string, totalPaise: number, reason: string | null, adminUrl: string | null) {
  const title = `Payment failed — order ${orderNumber}`;
  const lines = [`Amount: ${formatInr(totalPaise)}`, `Reason from Razorpay: ${reason || "not given"}`, "The order stays reserved, so the customer can retry until the reservation ends."];
  return {
    subject: title,
    html: layout(title, `${lines.map((l) => `<p>${escape(l)}</p>`).join("")}${adminUrl ? button(adminUrl, "Open in admin") : ""}`, undefined, `Staff alert from ${BRAND}. Turn these off in Admin → Settings → Notifications.`),
    text: `${title}\n\n${lines.join("\n")}${adminUrl ? `\n\n${adminUrl}` : ""}`,
  };
}
