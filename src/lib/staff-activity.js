/**
 * Staff action log — owner sees this on the Staff page dropdown.
 */
import { prisma } from "./prisma.js";
import {
  ensureAuthSessionTable,
  ensureShopActivityTable,
  ensureStaffActivityTable,
} from "./ensure-schema.js";

function clip(s, n) {
  const t = String(s ?? "").trim();
  if (!t) return "";
  return t.length <= n ? t : `${t.slice(0, n - 1)}…`;
}

function iso(value) {
  if (value instanceof Date) return value.toISOString();
  return String(value || "");
}

export async function logStaffActivity(input) {
  const staffId = String(input?.staffId || "").trim();
  const shopId = String(input?.shopId || "").trim();
  if (!staffId || !shopId) return null;
  try {
    await ensureStaffActivityTable();
    const id = `st_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`;
    await prisma.$executeRawUnsafe(
      `
      INSERT INTO StaffActivity
        (id, shopId, staffId, staffName, type, title, detail, createdAt)
      VALUES (?, ?, ?, ?, ?, ?, ?, NOW(3))
      `,
      id,
      clip(shopId, 191),
      clip(staffId, 191),
      clip(input.staffName || "", 255) || null,
      clip(input.type || "action", 32) || "action",
      clip(input.title || "Activity", 255) || "Activity",
      clip(input.detail || "", 1000) || null,
    );
    return id;
  } catch (err) {
    console.warn("staff-activity log", String(err?.message || err).slice(0, 240));
    return null;
  }
}

export function staffActionFromRequest(req) {
  const method = String(req.method || "").toUpperCase();
  const path = String(req.originalUrl || req.url || "")
    .split("?")[0]
    .replace(/\/+$/, "");
  const p = path.replace(/^\/api/, "");

  if (p.startsWith("/merchant/staff")) return null;
  if (method === "POST" && p === "/merchant/products") {
    return { type: "product", title: "Created a product" };
  }
  if ((method === "PUT" || method === "PATCH") && /^\/merchant\/products\/[^/]+$/.test(p)) {
    return { type: "product", title: "Updated a product" };
  }
  if (method === "PATCH" && /\/merchant\/products\/[^/]+\/stock$/.test(p)) {
    return { type: "inventory", title: "Changed stock" };
  }
  if (method === "DELETE" && /^\/merchant\/products\/[^/]+$/.test(p)) {
    return { type: "product", title: "Deleted a product" };
  }
  if (method === "POST" && p === "/merchant/pos/charge") {
    return { type: "pos", title: "Charged an in-store sale" };
  }
  if (method === "POST" && p.startsWith("/merchant/pos/collect/")) {
    return { type: "pos", title: "Collected an in-store payment" };
  }
  if (method === "PATCH" && /^\/orders\/[^/]+\/stage$/.test(p)) {
    return { type: "order", title: "Updated an order" };
  }
  if (p.startsWith("/merchant/delivery")) {
    return { type: "delivery", title: "Updated delivery" };
  }
  if (p.startsWith("/merchant/payments")) {
    return { type: "payment", title: "Updated payments" };
  }
  if (p.startsWith("/merchant/customers")) {
    return { type: "customer", title: "Updated a customer" };
  }
  if (p.includes("/chat/") || p.startsWith("/chat")) {
    return { type: "message", title: "Sent a message" };
  }
  if (p.startsWith("/merchant/enquiries") || p.startsWith("/merchant/portal")) {
    return { type: "message", title: "Updated messages" };
  }
  if (p === "/merchant/shop" && method === "PATCH") {
    return { type: "shop", title: "Updated store appearance" };
  }
  if (p.startsWith("/uploads")) {
    return { type: "upload", title: "Uploaded a file" };
  }
  if (p.startsWith("/merchant/coupons")) {
    return { type: "promo", title: "Updated a promotion" };
  }
  if (["POST", "PUT", "PATCH", "DELETE"].includes(method)) {
    return { type: "action", title: "Made a change", detail: `${method} ${p}` };
  }
  return null;
}

export function staffWriteLogger(req, res, next) {
  res.on("finish", () => {
    if (req.user?.role !== "staff") return;
    if (res.statusCode >= 400) return;
    const action = staffActionFromRequest(req);
    if (!action) return;
    void logStaffActivity({
      shopId: req.user.shopId,
      staffId: req.user.sub,
      staffName: req.user.name,
      type: action.type,
      title: action.title,
      detail: action.detail || "",
    });
  });
  next();
}

export async function listStaffActivity({ shopId, staffId, take = 40 }) {
  const sid = String(staffId || "").trim();
  const shop = String(shopId || "").trim();
  if (!sid || !shop) return [];
  const limit = Math.min(Math.max(Number(take) || 100, 1), 100);
  const items = [];

  try {
    await ensureStaffActivityTable();
    const rows = await prisma.$queryRawUnsafe(
      `
      SELECT id, type, title, detail, createdAt
      FROM StaffActivity
      WHERE shopId = ? AND staffId = ?
      ORDER BY createdAt DESC
      LIMIT ${limit}
      `,
      shop,
      sid,
    );
    for (const row of Array.isArray(rows) ? rows : []) {
      items.push({
        id: row.id,
        type: row.type || "action",
        title: row.title || "Activity",
        detail: row.detail || "",
        createdAt: iso(row.createdAt),
      });
    }
  } catch (err) {
    console.warn("staff-activity list", String(err?.message || err).slice(0, 180));
  }

  try {
    await ensureAuthSessionTable();
    const sessions = await prisma.$queryRawUnsafe(
      `
      SELECT deviceLabel, createdAt
      FROM AuthSession
      WHERE userId = ?
      ORDER BY createdAt DESC
      LIMIT 50
      `,
      sid,
    );
    for (const row of Array.isArray(sessions) ? sessions : []) {
      const createdAt = iso(row.createdAt);
      items.push({
        id: `login_${createdAt}_${String(row.deviceLabel || "device").slice(0, 24)}`,
        type: "login",
        title: "Signed in",
        detail: row.deviceLabel || "Device",
        createdAt,
      });
    }
  } catch (err) {
    console.warn("staff-activity sessions", String(err?.message || err).slice(0, 180));
  }

  try {
    const staff = await prisma.user.findFirst({
      where: { id: sid, shopId: shop, role: "staff" },
      select: { name: true, email: true },
    });
    if (staff) {
      await ensureShopActivityTable();
      const email = String(staff.email || "").trim();
      if (email) {
        const shopRows = await prisma.$queryRawUnsafe(
          `
          SELECT id, type, title, detail, createdAt
          FROM ShopActivity
          WHERE shopId = ? AND actorEmail = ?
          ORDER BY createdAt DESC
          LIMIT 50
          `,
          shop,
          email,
        );
        for (const row of Array.isArray(shopRows) ? shopRows : []) {
          items.push({
            id: `shop_${row.id}`,
            type: row.type || "action",
            title: row.title || "Activity",
            detail: row.detail || "",
            createdAt: iso(row.createdAt),
          });
        }
      }
    }
  } catch (err) {
    console.warn("staff-activity shop", String(err?.message || err).slice(0, 180));
  }

  items.sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt)));
  return items.slice(0, limit);
}
