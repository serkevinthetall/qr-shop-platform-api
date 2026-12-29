/**
 * Admin-controlled staff create quota.
 * New shops start at 0. Merchant may add staff only while active count is below the limit.
 * Staff time follows the shop subscription clock.
 */
import { prisma } from "./prisma.js";
import { ensureShopStaffLimitColumn } from "./ensure-schema.js";
import { resolveSubscription } from "./shop-subscription.js";

export const STAFF_LIMIT_MAX = 50;
export const STAFF_LIMIT_MESSAGE =
  "Please contact QR Shop to create Staff.";
export const STAFF_SUBSCRIPTION_DUE_MESSAGE =
  "Staff follows the shop subscription. Please contact QR Shop to renew.";

const SHOP_PERIOD_SELECT = {
  status: true,
  createdAt: true,
  subPlan: true,
  subStatus: true,
  subSignedUpAt: true,
  subExpiresAt: true,
};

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

export async function readShopStaffPeriod(shopId) {
  const id = String(shopId || "").trim();
  if (!id) {
    return {
      staffPeriodActive: false,
      staffPeriodStatus: "none",
      staffDaysLeft: null,
      staffExpiresAt: null,
    };
  }
  const shop = await prisma.shop.findUnique({
    where: { id },
    select: SHOP_PERIOD_SELECT,
  });
  const sub = resolveSubscription(shop || {});
  return {
    staffPeriodActive: sub.status === "active",
    staffPeriodStatus: sub.status,
    staffDaysLeft: sub.daysLeft,
    staffExpiresAt: sub.expiresAt,
  };
}

export async function shopStaffPeriodActive(shopId) {
  const period = await readShopStaffPeriod(shopId);
  return period.staffPeriodActive;
}

export async function shopStaffQuota(shopId) {
  const [staffLimit, staffCount, period] = await Promise.all([
    readShopStaffLimit(shopId),
    countActiveStaff(shopId),
    readShopStaffPeriod(shopId),
  ]);
  const hasSlot = staffCount < staffLimit;
  return {
    staffLimit,
    staffCount,
    staffSlotsLeft: Math.max(0, staffLimit - staffCount),
    staffPeriodActive: period.staffPeriodActive,
    staffPeriodStatus: period.staffPeriodStatus,
    staffDaysLeft: period.staffDaysLeft,
    staffExpiresAt: period.staffExpiresAt,
    canCreateStaff: hasSlot && period.staffPeriodActive,
  };
}

export async function shopHasStaffSlot(shopId) {
  const [staffLimit, staffCount] = await Promise.all([
    readShopStaffLimit(shopId),
    countActiveStaff(shopId),
  ]);
  return staffCount < staffLimit;
}
