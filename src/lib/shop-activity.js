/**
 * Platform shop ops log — product creates, orders, etc.
 * Admin Activity reads this (browser audit is admin-actions only).
 */
import { prisma } from "./prisma.js";
import { ensureShopActivityTable } from "./ensure-schema.js";

function clip(s, n) {
  const t = String(s ?? "").trim();
  if (!t) return "";
  return t.length <= n ? t : `${t.slice(0, n - 1)}…`;
}

/**
 * @param {{
 *   type: string,
 *   shopId: string,
 *   shopName?: string | null,
 *   title: string,
 *   detail?: string | null,
 *   actorName?: string | null,
 *   actorEmail?: string | null,
 *   meta?: Record<string, unknown> | null,
 * }} input
 */
export async function logShopActivity(input) {
  try {
    await ensureShopActivityTable();
    const id = `sa_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`;
    const metaJson = input.meta ? JSON.stringify(input.meta) : null;
    await prisma.$executeRawUnsafe(
      `
      INSERT INTO ShopActivity
        (id, type, shopId, shopName, title, detail, actorName, actorEmail, metaJson, createdAt)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, NOW(3))
      `,
      id,
      clip(input.type, 32),
      clip(input.shopId, 191),
      clip(input.shopName || "", 255) || null,
      clip(input.title, 255) || "Activity",
      clip(input.detail || "", 1000) || null,
      clip(input.actorName || "", 255) || null,
      clip(input.actorEmail || "", 255) || null,
      metaJson,
    );
    return id;
  } catch (err) {
    console.warn(
      "shop-activity log",
      String(err?.message || err).slice(0, 240),
    );
    return null;
  }
}

/**
 * @param {{ shopId?: string, type?: string, take?: number }} [opts]
 */
export async function listShopActivity(opts = {}) {
  await ensureShopActivityTable();
  const take = Math.min(Math.max(Number(opts.take) || 100, 1), 300);
  const shopId = String(opts.shopId || "").trim();
  const type = String(opts.type || "").trim();

  const where = [];
  const params = [];
  if (shopId) {
    where.push("shopId = ?");
    params.push(shopId);
  }
  if (type) {
    where.push("type = ?");
    params.push(type);
  }
  const sql = `
    SELECT id, type, shopId, shopName, title, detail, actorName, actorEmail, metaJson, createdAt
    FROM ShopActivity
    ${where.length ? `WHERE ${where.join(" AND ")}` : ""}
    ORDER BY createdAt DESC
    LIMIT ${take}
  `;
  const rows = await prisma.$queryRawUnsafe(sql, ...params);
  return (Array.isArray(rows) ? rows : []).map((r) => ({
    id: r.id,
    type: r.type,
    shopId: r.shopId,
    shopName: r.shopName || undefined,
    title: r.title,
    detail: r.detail || "",
    actorName: r.actorName || "Shop",
    actorEmail: r.actorEmail || "",
    createdAt:
      r.createdAt instanceof Date
        ? r.createdAt.toISOString()
        : String(r.createdAt),
    source: "platform",
  }));
}
