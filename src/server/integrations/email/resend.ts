import "server-only";
import { getEnv, isConfigured } from "@/server/config/env";
import { logger, serializeError } from "@/server/utils/logger";

export interface EmailMessage {
  /** One address, or several (e.g. staff alert recipients) — every recipient sees the others. */
  to: string | string[];
  subject: string;
  html: string;
  text: string;
  /**
   * Groups retries of the same logical email so Resend sends it only once (Resend keeps keys for
   * 24 hours). Also allows a safe automatic retry after a timeout or server error.
   */
  idempotencyKey?: string;
  /** Short label for logs, e.g. "order_confirmation". Never put personal data here. */
  kind?: string;
}

export type SendResult = { sent: true; id: string } | { sent: false; reason: "not_configured" | "no_recipient" | "failed" };

const ENDPOINT = "https://api.resend.com/emails";
const TIMEOUT_MS = 10_000;
/** Longest wait honoured from a 429 Retry-After header before the one retry. */
const MAX_RETRY_WAIT_MS = 2_000;
const RETRY_WAIT_MS = 500;

/** "asha@example.in" → "a***@example.in": enough to diagnose, without the full address in logs. */
export function maskEmail(address: string) {
  const [local, domain] = address.split("@");
  return domain ? `${local.slice(0, 1)}***@${domain}` : "***";
}

class SendError extends Error {
  constructor(
    message: string,
    readonly status: number | null,
    readonly retryAfterMs: number | null,
  ) {
    super(message);
    this.name = "ResendError";
  }
}

async function post(apiKey: string, payload: unknown, idempotencyKey: string | undefined) {
  let res: Response;
  try {
    res = await fetch(ENDPOINT, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${apiKey}`,
        "Content-Type": "application/json",
        ...(idempotencyKey && { "Idempotency-Key": idempotencyKey.slice(0, 256) }),
      },
      body: JSON.stringify(payload),
      cache: "no-store",
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
  } catch (err) {
    // Timeout or network failure: Resend may or may not have received it.
    throw new SendError(`Network error: ${(err as Error)?.message ?? "unknown"}`, null, null);
  }
  const body = (await res.json().catch(() => ({}))) as { id?: string; message?: string; name?: string };
  if (res.ok && body.id) return body.id;
  const retryAfter = Number(res.headers.get("retry-after"));
  throw new SendError(
    `Resend ${res.status}${body.name ? ` ${body.name}` : ""}: ${body.message ?? "unknown error"}`,
    res.status,
    Number.isFinite(retryAfter) && retryAfter > 0 ? retryAfter * 1000 : null,
  );
}

/**
 * Whether one retry is safe and useful. A 429 was refused, so it can always be retried. A server
 * error or timeout may already have been sent — only retried with an idempotency key, which makes
 * Resend drop the duplicate. 4xx answers (bad key, unverified domain, invalid address) never fix
 * themselves.
 */
const retryable = (err: SendError, hasKey: boolean) => err.status === 429 || (hasKey && (err.status === null || err.status >= 500));

/**
 * Sends a transactional email through Resend's REST API. Never throws: a failed email must not
 * fail the action that triggered it (a password reset request, an order, a payment). Every
 * outcome is logged with the Resend email ID or the error, the kind of email and a masked
 * recipient — never the API key, the full address or the message body.
 */
export async function sendEmail(msg: EmailMessage): Promise<SendResult> {
  const kind = msg.kind ?? "email";
  const to = (Array.isArray(msg.to) ? msg.to : [msg.to]).map((a) => a.trim()).filter(Boolean);
  const recipients = to.map(maskEmail);
  if (!to.length) {
    logger.warn("email.no_recipient", { kind });
    return { sent: false, reason: "no_recipient" };
  }
  if (!isConfigured("email")) {
    // In production this means customers silently get nothing — make it loud.
    logger[process.env.NODE_ENV === "production" ? "error" : "warn"]("email.not_configured", {
      kind,
      hint: "Set RESEND_API_KEY and EMAIL_FROM (see EMAIL-PRODUCTION-CHECKLIST.md) to send emails.",
    });
    return { sent: false, reason: "not_configured" };
  }
  const { RESEND_API_KEY, EMAIL_FROM, EMAIL_REPLY_TO } = getEnv("email");
  const payload = { from: EMAIL_FROM, to, subject: msg.subject, html: msg.html, text: msg.text, ...(EMAIL_REPLY_TO && { reply_to: EMAIL_REPLY_TO }) };

  for (let attempt = 1; ; attempt++) {
    try {
      const id = await post(RESEND_API_KEY, payload, msg.idempotencyKey);
      logger.info("email.sent", { kind, id, recipients, attempt });
      return { sent: true, id };
    } catch (err) {
      const e = err as SendError;
      if (attempt === 1 && retryable(e, !!msg.idempotencyKey)) {
        await new Promise((r) => setTimeout(r, Math.min(e.retryAfterMs ?? RETRY_WAIT_MS, MAX_RETRY_WAIT_MS)));
        continue;
      }
      logger.error("email.send_failed", { kind, recipients, attempt, status: e.status ?? null, error: serializeError(err) });
      return { sent: false, reason: "failed" };
    }
  }
}
