/**
 * Category-tree migration: adds the main-category documents (Women, Men, Kids, Home & Living,
 * Others), links existing sub-categories to them, and adds Shoes and Electronics under Others.
 *
 * Idempotent and additive: safe to re-run; never deletes or overwrites categories and never
 * touches products or orders. Run `npm run db:setup` first so the new indexes exist.
 *
 *   npm run db:migrate:categories
 *   npm run db:migrate:categories -- --dry-run   (reports what exists; writes nothing)
 */
import { loadEnvConfig } from "@next/env";

loadEnvConfig(process.cwd(), true, { info: () => {}, error: console.error });

async function main() {
  const dryRun = process.argv.includes("--dry-run");
  const { connectToDatabase, disconnectFromDatabase } = await import("@/server/db/connect");
  const { migrateCategoryTree, OTHERS_SUBCATEGORIES } = await import("@/server/catalog/category-migration");
  const { Category } = await import("@/server/models/category.model");
  const { Product } = await import("@/server/models/product.model");

  const mongoose = await connectToDatabase();
  console.log(`Database "${mongoose.connection.name}"${dryRun ? " (dry run — nothing will be written)" : ""}\n`);

  const [categories, mains, unlinked, products] = await Promise.all([
    Category.countDocuments(),
    Category.find({ isMain: true }, { slug: 1 }).lean(),
    Category.countDocuments({ isMain: { $ne: true }, $or: [{ parent: null }, { parent: { $exists: false } }] }),
    Product.countDocuments(),
  ]);
  const presets = await Category.find({ slug: { $in: OTHERS_SUBCATEGORIES.map((p) => p.slug) } }, { slug: 1, audience: 1 }).lean();
  console.log(`categories           ${categories}`);
  console.log(`main categories      ${mains.map((m) => m.slug).join(", ") || "none yet"}`);
  console.log(`without a parent     ${unlinked}`);
  console.log(`existing presets     ${presets.map((p) => `${p.slug} (${p.audience})`).join(", ") || "none"}`);
  console.log(`products             ${products} (not modified)\n`);

  if (!dryRun) {
    const report = await migrateCategoryTree();
    console.log(`main categories added   ${report.mainCreated.join(", ") || "none (already present)"}`);
    console.log(`sub-categories linked   ${report.linked}`);
    console.log(`Others sub-categories   ${report.subCreated.join(", ") || "none (already present)"}`);
    if (report.skipped.length) console.log(`skipped                 ${report.skipped.join("; ")}`);
  }

  await disconnectFromDatabase();
  console.log("\nDone.");
}

main().catch(async (err) => {
  const e = err as Error & { cause?: Error; describe?: () => string };
  if (e.describe) e.message = e.describe(); // config problems: names the variable, never its value
  console.error("db:migrate:categories failed:", e.message, e.cause ? `— ${e.cause.message}` : "");
  process.exit(1);
});
