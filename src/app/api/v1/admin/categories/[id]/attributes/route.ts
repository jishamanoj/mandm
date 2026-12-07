import type { NextRequest } from "next/server";
import { requireAdmin } from "@/server/auth/guard";
import { withApi } from "@/server/http/handler";
import { ok } from "@/server/http/response";
import { getCategoryAttributes, setCategoryAttributes } from "@/server/services/admin-category.service";
import { categoryAttributesBody, refParam } from "@/server/validation/admin-catalog";
import { parseBody, parseParams } from "@/server/validation/request";

export const runtime = "nodejs";

type P = { id: string };

/**
 * GET /api/v1/admin/categories/:id/attributes — the category's own attribute definitions, those it
 * inherits from its ancestors, the effective list its products are asked for, and variant naming.
 */
export const GET = withApi<P>(async (req: NextRequest, { params }) => {
  await requireAdmin(req, "categories:read");
  return ok(await getCategoryAttributes(parseParams(params, refParam).id), "Category attributes");
});

/** PUT /api/v1/admin/categories/:id/attributes — replace the category's own definitions. */
export const PUT = withApi<P>(async (req: NextRequest, { params }) => {
  const ctx = await requireAdmin(req, "categories:write");
  const { id } = parseParams(params, refParam);
  return ok(await setCategoryAttributes(id, await parseBody(req, categoryAttributesBody), ctx.actor), "Category attributes saved");
});
