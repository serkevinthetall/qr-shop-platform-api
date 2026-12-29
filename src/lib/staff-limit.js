/**
 * Admin-controlled staff create quota.
 * New shops start at 0. Merchant may add staff only while active count is below the limit.
 */
import { prisma } from "./prisma.js";
import { ensureShopStaffLimitColumn } from "./ensure-schema.js";

export const STAFF_LIMIT_MAX = 50;
export const STAFF_LIMIT_MESSAGE =
  "Please contact QR Shop to create Staff.";

export function parseStaffLimit(raw) {
  const n = Number(raw);
  if (!Number.isInteger(n) || n < 0 || n > STAFF_LIMIT_MAX) return null;
  return n;
}

export async function readShopStaffLimit(shopId) {
  const id = String(shopId || "").trim();
  if (!id) return 0;
  await ensureShopStaffLimitColumn();
  const shop = await prisma.shop.findUnique({
    where: { id },
    select: { staffLimit: true },
  });
  const n = Number(shop?.staffLimit);
  return Number.isInteger(n) && n >= 0 ? n : 0;
}

export async function countActiveStaff(shopId) {
  const id = String(shopId || "").trim();
  if (!id) return 0;
  return prisma.user.count({
    where: { shopId: id, role: "staff", active: true },
  });
}

export async function shopStaffQuota(shopId) {
  const [staffLimit, staffCount] = await Promise.all([
    readShopStaffLimit(shopId),
    countActiveStaff(shopId),
  ]);
  return {
    staffLimit,
    staffCount,
    staffSlotsLeft: Math.max(0, staffLimit - staffCount),
    canCreateStaff: staffCount < staffLimit,
  };
}

export async function shopHasStaffSlot(shopId) {
  const quota = await shopStaffQuota(shopId);
  return quota.canCreateStaff;
}
