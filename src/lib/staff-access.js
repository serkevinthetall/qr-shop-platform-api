/**
 * Merchant-controlled staff access.
 * Owner always passes. Staff need the matching permission key.
 *
 * staffPermissionsJson lives outside Prisma so a missing column cannot break
 * login, checkout, or /me. Reads/writes use raw SQL after ensure-schema.
 */
import { prisma } from "./prisma.js";
import { fail } from "./response.js";
import { ensureStaffPermissionsColumn } from "./ensure-schema.js";

export const STAFF_PERMISSION_KEYS = [
  "overview",
  "orders",
  "products",
  "inventory",
  "pos",
  "messages",
  "customers",
  "delivery",
  "payments",
  "promotions",
  "storeStyle",
  "notifications",
];

export function emptyStaffPermissions() {
  return Object.fromEntries(STAFF_PERMISSION_KEYS.map((key) => [key, false]));
}

export function parseStaffPermissions(raw) {
  const next = emptyStaffPermissions();
  let src = raw;
  if (typeof raw === "string") {
    const text = raw.trim();
    if (!text) return next;
    try {
      src = JSON.parse(text);
    } catch {
      return next;
    }
  }
  if (!src || typeof src !== "object" || Array.isArray(src)) return next;
  for (const key of STAFF_PERMISSION_KEYS) {
    next[key] = src[key] === true;
  }
  return next;
}

export function staffPermissionsJson(raw) {
  return JSON.stringify(parseStaffPermissions(raw));
}

export function publicStaffPermissions(user) {
  if (!user || user.role !== "staff") return emptyStaffPermissions();
  return parseStaffPermissions(user.staffPermissionsJson);
}

function isMissingStaffColumn(err) {
  const msg = String(err?.message || err);
  return /staffPermissionsJson/i.test(msg) || /Unknown column/i.test(msg);
}

export async function readStaffPermissionsJson(userId) {
  const id = String(userId || "").trim();
  if (!id) return "{}";
  try {
    await ensureStaffPermissionsColumn();
    const rows = await prisma.$queryRawUnsafe(
      "SELECT `staffPermissionsJson` AS json FROM `User` WHERE `id` = ? LIMIT 1",
      id,
    );
    const raw = Array.isArray(rows) ? rows[0]?.json : null;
    return raw == null || raw === "" ? "{}" : String(raw);
  } catch (err) {
    if (!isMissingStaffColumn(err)) {
      console.warn("staff permissions read", String(err?.message || err).slice(0, 180));
    }
    return "{}";
  }
}

export async function writeStaffPermissionsJson(userId, raw) {
  const id = String(userId || "").trim();
  if (!id) return;
  await ensureStaffPermissionsColumn();
  await prisma.$executeRawUnsafe(
    "UPDATE `User` SET `staffPermissionsJson` = ? WHERE `id` = ?",
    staffPermissionsJson(raw),
    id,
  );
}

export async function attachStaffPermissions(user) {
  if (!user || user.role !== "staff") return user;
  user.staffPermissionsJson = await readStaffPermissionsJson(user.id);
  return user;
}

export async function attachStaffPermissionsList(users) {
  const list = Array.isArray(users) ? users : [];
  const staffIds = list.filter((u) => u?.role === "staff").map((u) => u.id);
  if (!staffIds.length) return list;
  const byId = new Map();
  try {
    await ensureStaffPermissionsColumn();
    const placeholders = staffIds.map(() => "?").join(",");
    const rows = await prisma.$queryRawUnsafe(
      `SELECT id, staffPermissionsJson AS json FROM \`User\` WHERE id IN (${placeholders})`,
      ...staffIds,
    );
    for (const row of rows || []) {
      byId.set(row.id, row.json);
    }
  } catch (err) {
    if (!isMissingStaffColumn(err)) {
      console.warn("staff permissions list", String(err?.message || err).slice(0, 180));
    }
  }
  for (const user of list) {
    if (user?.role === "staff") {
      user.staffPermissionsJson = byId.get(user.id) ?? "{}";
    }
  }
  return list;
}

export function staffHas(req, ...keys) {
  if (req.user?.role !== "staff") return true;
  const perms = req.staffPermissions || emptyStaffPermissions();
  return keys.some((key) => perms[key] === true);
}

/** Load live staff flags so owner permission edits apply without a new login. */
export async function loadStaffAccess(req, res, next) {
  try {
    if (req.user?.role !== "staff") return next();
    const user = await prisma.user.findUnique({
      where: { id: req.user.sub },
      select: {
        active: true,
        shopId: true,
      },
    });
    if (!user || user.active === false) {
      return fail(res, 403, "This staff account is inactive", "staff_inactive");
    }
    req.staffPermissions = parseStaffPermissions(
      await readStaffPermissionsJson(req.user.sub),
    );
    return next();
  } catch (err) {
    console.error("staff access load", err);
    return fail(res, 500, "Could not check staff access", "db_error");
  }
}

export function requireStaffPermission(...keys) {
  return (req, res, next) => {
    if (staffHas(req, ...keys)) return next();
    return fail(res, 403, "Staff access denied", "staff_forbidden");
  };
}

export function requireOwnerOrStaffPermission(req, res, ...keys) {
  if (req.user?.role === "merchant" || req.user?.role === "admin" || req.user?.role === "super_admin") {
    return true;
  }
  if (req.user?.role === "staff" && staffHas(req, ...keys)) return true;
  fail(res, 403, "Staff access denied", "staff_forbidden");
  return false;
}

export async function assertStaffPermission(req, res, ...keys) {
  if (req.user?.role !== "staff") return true;
  if (!req.staffPermissions) {
    const user = await prisma.user.findUnique({
      where: { id: req.user.sub },
      select: { active: true },
    });
    if (!user || user.active === false) {
      fail(res, 403, "This staff account is inactive", "staff_inactive");
      return false;
    }
    req.staffPermissions = parseStaffPermissions(
      await readStaffPermissionsJson(req.user.sub),
    );
  }
  if (staffHas(req, ...keys)) return true;
  fail(res, 403, "Staff access denied", "staff_forbidden");
  return false;
}
