import "server-only";
import { after } from "next/server";
import type { Types } from "mongoose";
import { getEnv, isConfigured } from "@/server/config/env";
import { connectToDatabase } from "@/server/db/connect";
import { sendEmail } from "@/server/integrations/email/resend";
import {
  adminNewOrderEmail,
  adminPaymentFailedEmail,
  formatInr,
  orderConfirmationEmail,
  orderUpdateEmail,
  type OrderEmailData,
  type StoreContact,
} from "@/server/integrations/email/templates";
import { Order } from "@/server/models/order.model";
import { StoreSettings } from "@/server/models/store-settings.model";
import { logger, serializeError } from "@/server/utils/logger";

/**
 * Order, payment and refund emails. Every function here is called only after the database change
 * it reports on has committed, never throws, and sends each logical email at most once: the
 * callers fire only on the one transition that made the change, and every send carries an
 * idempotency key so a retry or a redelivered webhook is dropped by Resend.
 */

const EMAIL_RE = /^[^\s@<>]+@[^\s@<>]+\.[^\s@<>]+$/;

/**
 * The store's public URL for links in emails. Never taken from the request (its sender can
 * influence the host). Without NEXT_PUBLIC_APP_URL, local development falls back to localhost and
 * production leaves the link out.
 */
export function publicAppUrl(): string | null {
  const configured = isConfigured("app") ? getEnv("app").NEXT_PUBLIC_APP_URL : undefined;
  if (configured) return configured.replace(/\/+$/, "");
  return process.env.NODE_ENV === "production" ? null : "http://localhost:3000";
}

/**
 * Runs `task` after the HTTP response has been sent when called inside a request (so a slow email
 * never delays checkout, payment or an admin action), otherwise straight away. Never throws.
 */
export function deferEmail(label: string, task: () => Promise<unknown>): Promise<void> {
  const run = () =>
    task().then(
      () => undefined,
      (err: unknown) => logger.error("email.notify_failed", { label, error: serializeError(err) }),
    );
  try {
    after(run);
    return Promise.resolve();
  } catch {
    // Not inside a request (a script, a test, or code already running after the response).
    return run();
  }
}

interface StoreEmailSettings {
  contact: StoreContact;
  /** Staff alert recipients: Settings → Notifications recipients, else the store contact email. */
  staff: string[];
  newOrder: boolean;
  paymentFailed: boolean;
}

export async function storeEmailSettings(): Promise<StoreEmailSettings> {
  await connectToDatabase();
  const d = await StoreSettings.findOne({ key: "store" }, { store: 1, notifications: 1 }).lean<{
    store?: { email?: string; phone?: string };
    notifications?: { newOrder?: boolean; paymentFailed?: boolean; alertEmails?: string[] };
  }>();
  const email = d?.store?.email?.trim() ?? "";
  const valid = (a: string) => EMAIL_RE.test(a);
  const alertEmails = [...new Set((d?.notifications?.alertEmails ?? []).map((a) => a.trim().toLowerCase()).filter(valid))].slice(0, 10);
  return {
    contact: { email: valid(email) ? email : undefined, phone: d?.store?.phone?.trim() || undefined },
    staff: alertEmails.length ? alertEmails : valid(email) ? [email] : [],
    newOrder: d?.notifications?.newOrder !== false,
    paymentFailed: d?.notifications?.paymentFailed !== false,
  };
}

type OrderForEmail = OrderEmailData & {
  _id: Types.ObjectId;
  user?: Types.ObjectId | null;
  status: string;
  paymentStatus: string;
  customerEmail: string;
  customerMobile: string;
};

async function loadOrder(orderId: Types.ObjectId | string): Promise<OrderForEmail | null> {
  await connectToDatabase();
  const o = await Order.findById(orderId).lean<{
    _id: Types.ObjectId;
    orderNumber: string;
    user?: Types.ObjectId | null;
    status: string;
    paymentStatus: string;
    customer: { fullName: string; email: string; mobile: string };
    shippingAddress: OrderEmailData["shippingAddress"];
    items: OrderEmailData["items"];
    subtotalPaise: number;
    discountPaise: number;
    coupon?: { code?: string } | null;
    shippingPaise?: number | null;
    totalPaise: number;
    placedAt?: Date | null;
    paidAt?: Date | null;
    createdAt: Date;
  }>();
  if (!o) return null;
  return {
    _id: o._id,
    user: o.user,
    status: o.status,
    paymentStatus: o.paymentStatus,
    orderNumber: o.orderNumber,
    customerName: o.customer.fullName,
    customerEmail: o.customer.email,
    customerMobile: o.customer.mobile,
    placedAt: o.placedAt ?? o.paidAt ?? o.createdAt,
    items: o.items.map((i) => ({ name: i.name, size: i.size, color: i.color, quantity: i.quantity, lineTotalPaise: i.lineTotalPaise })),
    subtotalPaise: o.subtotalPaise,
    discountPaise: o.discountPaise ?? 0,
    couponCode: o.coupon?.code ?? null,
    shippingPaise: o.shippingPaise ?? null,
    totalPaise: o.totalPaise,
    shippingAddress: { ...o.shippingAddress, fullName: o.customer.fullName },
  };
}

/** Signed-in customers see the order in their account; guests use Track Order with the order number. */
function customerOrderUrl(o: Pick<OrderForEmail, "user" | "orderNumber">) {
  const base = publicAppUrl();
  if (!base) return null;
  return o.user ? `${base}/account/orders/${encodeURIComponent(o.orderNumber)}` : `${base}/track-order?id=${encodeURIComponent(o.orderNumber)}`;
}
const adminOrderUrl = (orderNumber: string) => {
  const base = publicAppUrl();
  return base ? `${base}/mm-hub/orders/${encodeURIComponent(orderNumber)}` : null;
};

/* ---------- Payment confirmed → order confirmation + staff alert ---------- */

export type PaidOutcome = "paid" | "late_paid" | "late_unfulfillable";

/**
 * Called once per order, by the one payment completion that marked it paid. The customer gets the
 * order confirmation (which is also the payment receipt — orders are created only for online
 * payment); staff get a new-order alert if that notification is on. An order paid after its stock
 * ran out isn't confirmed to the customer: staff are alerted to refund or arrange stock.
 */
export async function notifyOrderPaid(orderId: Types.ObjectId | string, outcome: PaidOutcome) {
  const order = await loadOrder(orderId);
  if (!order) return;
  const settings = await storeEmailSettings();
  const id = String(order._id);

  if (outcome !== "late_unfulfillable") {
    await sendEmail({
      to: order.customerEmail,
      ...orderConfirmationEmail(order, customerOrderUrl(order), settings.contact),
      idempotencyKey: `order-confirmation-${id}`,
      kind: "order_confirmation",
    });
  }
  if (settings.newOrder && settings.staff.length) {
    const attention =
      outcome === "late_unfulfillable" ? "The payment arrived after the reservation expired and the items are no longer in stock. Refund the customer or arrange stock." : null;
    await sendEmail({
      to: settings.staff,
      ...adminNewOrderEmail(order, adminOrderUrl(order.orderNumber), attention),
      idempotencyKey: `admin-new-order-${id}`,
      kind: "admin_new_order",
    });
  } else if (settings.newOrder) {
    logger.warn("email.no_staff_recipient", { kind: "admin_new_order", hint: "Set the store email in Admin → Settings to receive order alerts." });
  }
}

/* ---------- Payment failed → staff alert ---------- */

/** Called once per failed Razorpay payment (the first time it is recorded). */
export async function notifyPaymentFailed(orderId: Types.ObjectId | string, razorpayPaymentId: string, reason: string | null) {
  const settings = await storeEmailSettings();
  if (!settings.paymentFailed || !settings.staff.length) return;
  const order = await loadOrder(orderId);
  if (!order || order.paymentStatus === "captured") return;
  await sendEmail({
    to: settings.staff,
    ...adminPaymentFailedEmail(order.orderNumber, order.totalPaise, reason?.slice(0, 200) ?? null, adminOrderUrl(order.orderNumber)),
    idempotencyKey: `admin-payment-failed-${razorpayPaymentId}`,
    kind: "admin_payment_failed",
  });
}

/* ---------- Refunds ---------- */

/** Called on a refund's first record (initiated) and when it is confirmed processed (completed). */
export async function notifyRefund(orderId: Types.ObjectId | string, refund: { id: string; amountPaise: number }, stage: "initiated" | "completed") {
  const order = await loadOrder(orderId);
  if (!order) return;
  const { contact } = await storeEmailSettings();
  const amount = formatInr(refund.amountPaise);
  const [title, lines] =
    stage === "initiated"
      ? ["Your refund has been initiated", [`Refund amount: ${amount}`, "It will be credited to your original payment method, usually within 5–7 working days depending on your bank.", `Refund reference: ${refund.id}`]]
      : ["Your refund is complete", [`Refund amount: ${amount}`, "The refund has been processed to your original payment method. Your bank may take a few days to show it.", `Refund reference: ${refund.id}`]];
  await sendEmail({
    to: order.customerEmail,
    ...orderUpdateEmail(order.customerName, order.orderNumber, title, lines, customerOrderUrl(order), contact),
    idempotencyKey: `refund-${refund.id}-${stage}`,
    kind: stage === "initiated" ? "refund_initiated" : "refund_completed",
  });
}

/* ---------- Cancellation by staff ---------- */

/**
 * A paid order cancelled by staff. Same idempotency key as a customer cancellation, so one email
 * per order. The staff note is internal and is never included.
 */
export async function notifyStaffCancellation(orderId: Types.ObjectId | string) {
  const order = await loadOrder(orderId);
  if (!order) return;
  const { contact } = await storeEmailSettings();
  const paid = ["captured", "partially_refunded", "refunded"].includes(order.paymentStatus);
  const lines = [
    "We're sorry — we had to cancel your order. Please contact us if you have any questions.",
    ...(paid ?["Your payment will be refunded to your original payment method. We'll email you when the refund is initiated."] : []),
  ];
  await sendEmail({
    to: order.customerEmail,
    ...orderUpdateEmail(order.customerName, order.orderNumber, "Your order was cancelled", lines, customerOrderUrl(order), contact),
    idempotencyKey: `cancel-${String(order._id)}`,
    kind: "order_cancelled_by_staff",
  });
}
