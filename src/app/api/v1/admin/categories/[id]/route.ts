import type { NextRequest } from "next/server";
import { requireAdmin } from "@/server/auth/guard";
import { withApi } from "@/server/http/handler";
import { ok } from "@/server/http/response";
import { deleteCategory, updateCategory } from "@/server/services/admin-category.service";
import { cleanupImages } from "@/server/services/media.service";
import { categoryDeleteQuery, categoryPatch, refParam } from "@/server/validation/admin-catalog";
import { parseBody, parseParams, parseQuery } from "@/server/validation/request";

export const runtime = "nodejs";

type P = { id: string };

/**
 * PATCH /api/v1/admin/categories/:id (slug or database ID). Slug and main category are fixed;
 * `parent` moves it within its main category; `isActive` switches it (and its branch) on/off.
 */
export const PATCH = withApi<P>(async (req: NextRequest, { params }) => {
  const ctx = await requireAdmin(req, "categories:write");
  const { id } = parseParams(params, refParam);
  const { category, removedImage } = await updateCategory(id, await parseBody(req, categoryPatch), ctx.actor);
  if (removedImage) await cleanupImages([removedImage]);
  return ok(category, "Category updated successfully");
});

/**
 * DELETE /api/v1/admin/categories/:id[?reassignTo=slug] — refused for main categories, categories
 * with sub-categories, and while products use it unless `reassignTo` names where they move.
 */
export const DELETE = withApi<P>(async (req: NextRequest, { params }) => {
  const ctx = await requireAdmin(req, "categories:write");
  const { reassignTo } = parseQuery(req, categoryDeleteQuery);
  const removed = await deleteCategory(parseParams(params, refParam).id, ctx.actor, reassignTo);
  if (removed.image) await cleanupImages([removed.image]);
  return ok({ deleted: removed.slug, reassigned: removed.reassigned }, removed.reassigned ? `Category deleted; ${removed.reassigned} product(s) moved` : "Category deleted");
});
