import { after, type NextRequest } from "next/server";
import { getEnv } from "@/server/config/env";
import { connectToDatabase } from "@/server/db/connect";
import { forbidden } from "@/server/http/errors";
import { withApi } from "@/server/http/handler";
import { ok } from "@/server/http/response";
import { isSameOrigin } from "@/server/http/request-info";
import { enforceRateLimit } from "@/server/security/rate-limit";
import { requestPasswordReset } from "@/server/services/customer-auth.service";
import { logger, serializeError } from "@/server/utils/logger";
import { forgotPasswordBody } from "@/server/validation/customer-auth";
import { parseBody } from "@/server/validation/request";

export const runtime = "nodejs";

/**
 * POST /api/v1/auth/forgot-password — always answers the same way, whether or not the email
 * has an account, so it can't be used to discover customers.
 */
export const POST = withApi(async (req: NextRequest) => {
  if (!isSameOrigin(req)) throw forbidden("This request was blocked for your security. Please reload the page and try again.");
  await enforceRateLimit(req, "forgot", 5, 60);
  const { email } = await parseBody(req, forgotPasswordBody, { maxBytes: 1024 });
  await enforceRateLimit(req, "forgot-email", 3, 3600, email);
  // A missing integration or database outage still shows as an error, the same for every email.
  getEnv("auth");
  await connectToDatabase();
  // The account lookup and email happen after the response, so timing reveals nothing either.
  after(() => requestPasswordReset(email).catch((err) => logger.error("auth.reset_request_failed", { error: serializeError(err) })));
  return ok(null, "If an account exists with this email address, you will receive a password reset link shortly.");
});
