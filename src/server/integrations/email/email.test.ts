import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { isConfigured, resetEnvCache } from "@/server/config/env";
import { maskEmail, sendEmail } from "./resend";
import {
  adminNewOrderEmail,
  adminPaymentFailedEmail,
  formatDateIst,
  formatInr,
  orderConfirmationEmail,
  orderUpdateEmail,
  passwordChangedEmail,
  passwordResetEmail,
  welcomeEmail,
  type OrderEmailData,
} from "./templates";

/**
 * The Resend client and the email templates, without a database. Resend itself is faked: no real
 * email is ever sent from tests.
 */

const KEY = "re_unit_test_key_123";
const msg = { to: "asha@example.in", subject: "Hello", html: "<p>Hi</p>", text: "Hi", kind: "unit" };

function fakeResend(...answers: (number | "network")[]) {
  const calls: { body: Record<string, unknown>; headers: Record<string, string> }[] = [];
  const spy = vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
    expect(String(input)).toBe("https://api.resend.com/emails");
    calls.push({ body: JSON.parse(String(init?.body)), headers: init?.headers as Record<string, string> });
    const answer = answers[Math.min(calls.length - 1, answers.length - 1)];
    if (answer === "network") throw new TypeError("fetch failed");
    if (answer === 200) return Response.json({ id: `em_${calls.length}` });
    return Response.json({ name: "error_name", message: `status ${answer}` }, { status: answer, headers: answer === 429 ? { "retry-after": "1" } : {} });
  });
  return { calls, spy };
}

function captureLogs() {
  const spies = (["log", "info", "warn", "error"] as const).map((m) => vi.spyOn(console, m).mockImplementation(() => {}));
  return () => JSON.stringify(spies.flatMap((s) => s.mock.calls));
}

beforeEach(() => {
  vi.stubEnv("RESEND_API_KEY", KEY);
  vi.stubEnv("EMAIL_FROM", "M&M COLLECTIONS <orders@example.in>");
  vi.stubEnv("EMAIL_REPLY_TO", "");
  resetEnvCache();
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  resetEnvCache();
});

describe("configuration", () => {
  it("needs both a Resend key and a sender on a real domain", () => {
    expect(isConfigured("email")).toBe(true);
    for (const [name, value] of [
      ["EMAIL_FROM", ""],
      ["EMAIL_FROM", "orders"],
      ["EMAIL_FROM", "M&M COLLECTIONS"],
      ["EMAIL_FROM", "M&M <orders@localhost>"],
      ["RESEND_API_KEY", ""],
      ["RESEND_API_KEY", "sk_live_wrong_provider"],
    ]) {
      vi.stubEnv("RESEND_API_KEY", KEY);
      vi.stubEnv("EMAIL_FROM", "orders@example.in");
      vi.stubEnv(name, value);
      resetEnvCache();
      expect([name, value, isConfigured("email")]).toEqual([name, value, false]);
    }
    vi.stubEnv("RESEND_API_KEY", KEY);
    vi.stubEnv("EMAIL_FROM", "orders@example.in");
    resetEnvCache();
    expect(isConfigured("email")).toBe(true);
  });

  it("without configuration sends nothing and says why, without throwing", async () => {
    vi.stubEnv("EMAIL_FROM", "");
    resetEnvCache();
    const { spy } = fakeResend(200);
    const logs = captureLogs();
    expect(await sendEmail(msg)).toEqual({ sent: false, reason: "not_configured" });
    expect(spy).not.toHaveBeenCalled();
    expect(logs()).toContain("email.not_configured");
  });

  it("is loud about missing configuration in production", async () => {
    vi.stubEnv("NODE_ENV", "production");
    vi.stubEnv("RESEND_API_KEY", "");
    resetEnvCache();
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    await sendEmail(msg);
    expect(String(error.mock.calls[0]?.[0])).toContain("email.not_configured");
  });
});

describe("sendEmail", () => {
  it("posts to Resend and returns the delivery ID; logs it with a masked recipient and no secrets", async () => {
    const { calls } = fakeResend(200);
    const logs = captureLogs();
    expect(await sendEmail({ ...msg, idempotencyKey: "k-1" })).toEqual({ sent: true, id: "em_1" });
    expect(calls).toHaveLength(1);
    expect(calls[0].body).toEqual({ from: "M&M COLLECTIONS <orders@example.in>", to: ["asha@example.in"], subject: "Hello", html: "<p>Hi</p>", text: "Hi" });
    expect(calls[0].headers).toMatchObject({ Authorization: `Bearer ${KEY}`, "Idempotency-Key": "k-1" });
    const out = logs();
    expect(out).toContain("email.sent");
    expect(out).toContain("em_1");
    expect(out).toContain("a***@example.in");
    expect(out).not.toContain("asha@example.in");
    expect(out).not.toContain(KEY);
  });

  it("sends to several recipients and adds Reply-To when configured", async () => {
    vi.stubEnv("EMAIL_REPLY_TO", "support@example.in");
    resetEnvCache();
    const { calls } = fakeResend(200);
    captureLogs();
    await sendEmail({ ...msg, to: [" a@example.in ", "", "b@example.in"] });
    expect(calls[0].body).toMatchObject({ to: ["a@example.in", "b@example.in"], reply_to: "support@example.in" });
  });

  it("refuses an empty recipient list without calling Resend", async () => {
    const { spy } = fakeResend(200);
    captureLogs();
    expect(await sendEmail({ ...msg, to: [] })).toEqual({ sent: false, reason: "no_recipient" });
    expect(spy).not.toHaveBeenCalled();
  });

  it("retries a rate limit (429) once, honouring Retry-After", async () => {
    const { calls } = fakeResend(429, 200);
    captureLogs();
    const started = Date.now();
    expect(await sendEmail(msg)).toEqual({ sent: true, id: "em_2" });
    expect(calls).toHaveLength(2);
    expect(Date.now() - started).toBeGreaterThanOrEqual(900);
  });

  it("retries a server error or timeout once — only with an idempotency key, which is reused", async () => {
    captureLogs();
    const withKey = fakeResend(503, 200);
    expect(await sendEmail({ ...msg, idempotencyKey: "same" })).toEqual({ sent: true, id: "em_2" });
    expect(withKey.calls.map((c) => c.headers["Idempotency-Key"])).toEqual(["same", "same"]);
    vi.restoreAllMocks();

    captureLogs();
    const network = fakeResend("network", 200);
    expect((await sendEmail({ ...msg, idempotencyKey: "n" })).sent).toBe(true);
    expect(network.calls).toHaveLength(2);
    vi.restoreAllMocks();

    // Without a key a retry could send twice, so it isn't retried.
    captureLogs();
    const noKey = fakeResend(503, 200);
    expect(await sendEmail(msg)).toEqual({ sent: false, reason: "failed" });
    expect(noKey.calls).toHaveLength(1);
  });

  it("never retries a request Resend rejected (bad key, unverified domain, invalid address)", async () => {
    for (const status of [401, 403, 422]) {
      const { calls } = fakeResend(status, 200);
      const logs = captureLogs();
      expect(await sendEmail({ ...msg, idempotencyKey: "k" })).toEqual({ sent: false, reason: "failed" });
      expect(calls).toHaveLength(1);
      expect(logs()).toContain(`Resend ${status} error_name`);
      vi.restoreAllMocks();
    }
  });

  it("gives up after the one retry and never throws", async () => {
    const { calls } = fakeResend(500, 500, 500);
    captureLogs();
    await expect(sendEmail({ ...msg, idempotencyKey: "k" })).resolves.toEqual({ sent: false, reason: "failed" });
    expect(calls).toHaveLength(2);
  });

  it("masks addresses for logs", () => {
    expect(maskEmail("asha@example.in")).toBe("a***@example.in");
    expect(maskEmail("not-an-address")).toBe("***");
  });
});

/* ---------- Templates ---------- */

const order: OrderEmailData = {
  orderNumber: "MMAB12CD",
  customerName: "Asha <script>alert(1)</script> Menon",
  placedAt: new Date("2026-12-01T20:00:00Z"), // 2 Dec in India
  items: [
    { name: "Rose Kurti", size: "M", color: "Rose", quantity: 2, lineTotalPaise: 259800 },
    { name: "Cotton <Dupatta>", size: null, color: null, quantity: 1, lineTotalPaise: 49950 },
  ],
  subtotalPaise: 309750,
  discountPaise: 10000,
  couponCode: "FLAT100",
  shippingPaise: null,
  totalPaise: 299750,
  shippingAddress: { fullName: "Asha Menon", house: "12B Lotus Residency", street: "Panampilly Nagar", city: "Kochi", district: "Ernakulam", state: "Kerala", pincode: "682036" },
};
const contact = { email: "support@example.in", phone: "+91 98470 00000" };

describe("formatting", () => {
  it("formats INR in the Indian system, with paise only when there are some", () => {
    expect(formatInr(0)).toBe("₹0");
    expect(formatInr(129900)).toBe("₹1,299");
    expect(formatInr(129950)).toBe("₹1,299.50");
    expect(formatInr(10000000)).toBe("₹1,00,000");
    expect(formatInr(5)).toBe("₹0.05");
  });

  it("dates orders in India time", () => {
    expect(formatDateIst(order.placedAt)).toBe("2 Dec 2026");
  });
});

describe("templates", () => {
  it("order confirmation: order number, items, quantities, INR totals, address, link and contact", () => {
    const m = orderConfirmationEmail(order, "https://mm.example.in/account/orders/MMAB12CD", contact);
    expect(m.subject).toBe("Order confirmed — MMAB12CD");
    expect(m.text).toContain("Hi Asha,");
    expect(m.text).toContain("placed 2 Dec 2026");
    expect(m.text).toContain("- Rose Kurti (Size M · Rose) × 2: ₹2,598");
    expect(m.text).toContain("- Cotton <Dupatta> × 1: ₹499.50");
    expect(m.text).toContain("Subtotal: ₹3,097.50");
    expect(m.text).toContain("Discount (FLAT100): −₹100");
    expect(m.text).toContain("Shipping: Shipping Charges Applicable");
    expect(m.text).toContain("Total paid: ₹2,997.50");
    expect(m.text).toContain("12B Lotus Residency\nPanampilly Nagar\nKochi, Ernakulam\nKerala 682036");
    expect(m.text).toContain("View your order: https://mm.example.in/account/orders/MMAB12CD");
    expect(m.text).toContain("Contact us at support@example.in · +91 98470 00000");
    expect(m.html).toContain('href="https://mm.example.in/account/orders/MMAB12CD"');
    expect(m.html).toContain('href="mailto:support@example.in"');
    expect(m.html).toContain("Cotton &lt;Dupatta&gt;");
    expect(m.html).toContain("Qty 2");
    expect(m.html).toContain('name="viewport"');
    expect(m.html).toContain("max-width:520px");
  });

  it("shows a shipping amount when one was charged, and no discount row without a discount", () => {
    const m = orderConfirmationEmail({ ...order, shippingPaise: 4900, discountPaise: 0, couponCode: null }, null);
    expect(m.text).toContain("Shipping: ₹49");
    expect(m.text).not.toContain("Discount");
    expect(m.text).not.toContain("View your order");
    expect(m.html).not.toContain("Contact us");
  });

  it("escapes everything a customer or staff member can type", () => {
    const all = [
      orderConfirmationEmail(order, null, contact),
      adminNewOrderEmail({ ...order, customerEmail: "a@b.in", customerMobile: "9876543210" }, null, null),
      orderUpdateEmail(order.customerName, "MMAB12CD", "Title <i>", ["Line <img src=x>"], null),
      passwordResetEmail(order.customerName, "https://mm.example.in/reset-password?token=abc", 30),
      welcomeEmail("<b>Bold</b>", null),
      passwordChangedEmail("<b>Bold</b>", contact),
    ];
    for (const m of all) {
      expect(m.html).not.toMatch(/<script|<img|<b>|<i>|<Dupatta>/);
    }
  });

  it("has no placeholder text or missing values in any template", () => {
    const all = [
      orderConfirmationEmail(order, "https://mm.example.in/x", contact),
      orderConfirmationEmail({ ...order, couponCode: null }, null),
      adminNewOrderEmail({ ...order, customerEmail: "a@b.in", customerMobile: "9876543210" }, "https://mm.example.in/mm-hub/orders/MMAB12CD", "Refund it"),
      adminPaymentFailedEmail("MMAB12CD", 299750, null, null),
      orderUpdateEmail("Asha", "MMAB12CD", "Your refund is complete", ["Refund amount: ₹100"], null),
      passwordResetEmail("Asha", "https://mm.example.in/reset-password?token=abc", 30),
      welcomeEmail("Asha", "https://mm.example.in/shop"),
      welcomeEmail("", null),
      passwordChangedEmail("Asha"),
    ];
    for (const m of all) {
      for (const part of [m.subject, m.text, m.html]) expect(part).not.toMatch(/undefined|\bnull\b|NaN|\[object|lorem|TODO|\{\{|\$\{/i);
      expect(m.subject).toMatch(/M&M|MM|order|Order|refund|password|Payment/);
    }
    expect(welcomeEmail("", null).text).toContain("Welcome to M&M COLLECTIONS, there!");
  });

  it("staff alerts include what staff need and flag orders that need action", () => {
    const a = adminNewOrderEmail({ ...order, customerEmail: "asha@example.in", customerMobile: "9876543210" }, "https://mm.example.in/mm-hub/orders/MMAB12CD", null);
    expect(a.subject).toBe("New paid order — MMAB12CD (₹2,997.50)");
    expect(a.text).toContain("asha@example.in, 9876543210");
    const b = adminNewOrderEmail({ ...order, customerEmail: "a@b.in", customerMobile: "9876543210" }, null, "Refund the customer");
    expect(b.subject).toMatch(/^Paid order needs attention/);
    expect(b.text).toContain("ACTION NEEDED: Refund the customer");
    const f = adminPaymentFailedEmail("MMAB12CD", 299750, "Card declined", null);
    expect(f.text).toContain("Amount: ₹2,997.50");
    expect(f.text).toContain("Reason from Razorpay: Card declined");
  });

  it("keeps the reset link exactly as given", () => {
    const url = "https://mm.example.in/reset-password?token=abc_DEF-123";
    const m = passwordResetEmail("Asha", url, 30);
    expect(m.text).toContain(url);
    expect(m.html).toContain(`href="${url}"`);
  });
});
