/**
 * Shop customers: one-time (Marketplace guest) vs registered (QR App buyer).
 * Wholesale flag lives on GuestPhoneAccess (registered only).
 */
import { prisma } from "./prisma.js";
import { normalizePhone } from "./phone.js";
import {
  classifyActivity,
  daysSince,
  DEFAULT_CUSTOMER_ACTIVITY,
  parseCustomerActivity,
} from "./customer-activity.js";

export function isRegisteredBuyer(user) {
  return (
    Boolean(user) &&
    user.role === "buyer" &&
    user.passwordLoginEnabled !== false
  );
}

export function customerTypeFromBuyer(user) {
  if (!user) return "one_time";
  return isRegisteredBuyer(user) ? "registered" : "one_time";
}

function emptyAgg(seed = {}) {
  return {
    phone: seed.phone || "",
    name: seed.name || "",
    email: seed.email || null,
    buyerId: seed.buyerId || null,
    type: seed.type || "one_time",
    orderCount: 0,
    totalSpentKs: 0,
    lastOrderAt: null,
    /**
     * Last non-cancelled order — drives Active / Follow-up / Inactive.
     * (Named lastCompletedAt for API compat; not limited to stage=completed.)
     */
    lastCompletedAt: null,
    firstSeenAt: null,
    wholesaleAllowed: false,
    priceListId: null,
    priceListName: null,
    note: null,
    shopId: seed.shopId || null,
    shopName: seed.shopName || null,
    source: seed.source || "order",
  };
}

function touchDates(row, iso) {
  if (!iso) return;
  const t = new Date(iso).getTime();
  if (!row.lastOrderAt || t > new Date(row.lastOrderAt).getTime()) {
    row.lastOrderAt = iso;
  }
  if (!row.firstSeenAt || t < new Date(row.firstSeenAt).getTime()) {
    row.firstSeenAt = iso;
  }
}

function touchCompleted(row, iso) {
  if (!iso) return;
  const t = new Date(iso).getTime();
  if (Number.isNaN(t)) return;
  if (!row.lastCompletedAt || t > new Date(row.lastCompletedAt).getTime()) {
    row.lastCompletedAt = iso;
  }
}

/** Access / signup timestamps must not pretend to be an order date. */
function touchFirstSeen(row, iso) {
  if (!iso) return;
  const t = new Date(iso).getTime();
  if (!row.firstSeenAt || t < new Date(row.firstSeenAt).getTime()) {
    row.firstSeenAt = iso;
  }
}

/** Match 09… / 959… variants to the same buyer phone. */
export function phoneLookupKeys(raw) {
  const n = normalizePhone(raw);
  const digits = n.replace(/\D/g, "");
  const keys = new Set([n, digits].filter(Boolean));
  if (digits.startsWith("95") && digits.length >= 11) {
    keys.add(`0${digits.slice(2)}`);
  }
  if (digits.startsWith("0") && digits.length >= 10) {
    keys.add(`95${digits.slice(1)}`);
  }
  return [...keys];
}

/**
 * Aggregate customers for one shop (or all shops when shopId is null).
 * @param {{ shopId?: string|null, type?: string, from?: Date|null, to?: Date|null }} opts
 */
export async function listCustomers(opts = {}) {
  const shopId = opts.shopId || null;
  const typeFilter = opts.type || "all";
  const from = opts.from || null;
  const to = opts.to || null;

  const orderWhere = {
    ...(shopId ? { shopId } : {}),
    ...(from || to
      ? {
          createdAt: {
            ...(from ? { gte: from } : {}),
            ...(to ? { lte: to } : {}),
          },
        }
      : {}),
  };

  async function loadShops() {
    const where = shopId ? { id: shopId } : {};
    try {
      return await prisma.shop.findMany({
        where,
        select: { id: true, name: true, customerActivityJson: true },
      });
    } catch {
      return prisma.shop.findMany({
        where,
        select: { id: true, name: true },
      });
    }
  }

  const [orders, accessRows, shops] = await Promise.all([
    prisma.order.findMany({
      where: orderWhere,
      select: {
        id: true,
        shopId: true,
        buyerId: true,
        buyerName: true,
        buyerPhone: true,
        totalKs: true,
        stage: true,
        createdAt: true,
        buyer: {
          select: {
            id: true,
            name: true,
            phone: true,
            email: true,
            role: true,
            passwordLoginEnabled: true,
          },
        },
      },
      orderBy: { createdAt: "desc" },
      take: 5000,
    }),
    prisma.guestPhoneAccess.findMany({
      where: shopId ? { shopId } : {},
      orderBy: { updatedAt: "desc" },
    }),
    loadShops(),
  ]);

  const shopNameById = new Map(shops.map((s) => [s.id, s.name]));
  const activityRulesByShop = new Map(
    shops.map((s) => [s.id, parseCustomerActivity(s.customerActivityJson)]),
  );
  /** Single-shop list: prefer that shop’s rules; admin all-shops uses defaults. */
  const defaultRulesForList = shopId
    ? activityRulesByShop.get(shopId) || { ...DEFAULT_CUSTOMER_ACTIVITY }
    : { ...DEFAULT_CUSTOMER_ACTIVITY };
  /** key = `${shopId}|${phone}` */
  const map = new Map();

  const phones = [
    ...new Set(
      [
        ...orders.map((o) => normalizePhone(o.buyerPhone)),
        ...accessRows.map((a) => normalizePhone(a.phone)),
      ].filter(Boolean),
    ),
  ];
  const buyerIds = [
    ...new Set(orders.map((o) => o.buyerId).filter(Boolean)),
  ];

  const buyersByPhone = new Map();
  const buyersById = new Map();
  const buyerSelect = {
    id: true,
    name: true,
    phone: true,
    email: true,
    role: true,
    passwordLoginEnabled: true,
  };

  const phoneVariants = [...new Set(phones.flatMap((p) => phoneLookupKeys(p)))];
  if (phoneVariants.length || buyerIds.length) {
    const buyers = await prisma.user.findMany({
      where: {
        role: "buyer",
        OR: [
          ...(phoneVariants.length ? [{ phone: { in: phoneVariants } }] : []),
          ...(buyerIds.length ? [{ id: { in: buyerIds } }] : []),
        ],
      },
      select: buyerSelect,
    });
    for (const b of buyers) {
      buyersById.set(b.id, b);
      for (const k of phoneLookupKeys(b.phone)) {
        buyersByPhone.set(k, b);
      }
    }
  }

  function resolveBuyer(phone, orderBuyer, buyerId) {
    if (orderBuyer) return orderBuyer;
    if (buyerId && buyersById.has(buyerId)) return buyersById.get(buyerId);
    for (const k of phoneLookupKeys(phone)) {
      const hit = buyersByPhone.get(k);
      if (hit) return hit;
    }
    return null;
  }

  for (const o of orders) {
    const phone = normalizePhone(o.buyerPhone);
    if (!phone) continue;
    const key = `${o.shopId}|${phone}`;
    const buyer = resolveBuyer(phone, o.buyer, o.buyerId);
    const type = customerTypeFromBuyer(buyer);
    let row = map.get(key);
    if (!row) {
      row = emptyAgg({
        phone,
        name: (buyer?.name || o.buyerName || phone).trim(),
        email: buyer?.email || null,
        buyerId: buyer?.id || o.buyerId || null,
        type,
        shopId: o.shopId,
        shopName: shopNameById.get(o.shopId) || null,
        source: "order",
      });
      map.set(key, row);
    }
    const stage = String(o.stage || "");
    const cancelled = stage === "cancelled";
    if (!cancelled) {
      row.orderCount += 1;
      row.totalSpentKs += Math.max(0, Number(o.totalKs) || 0);
    }
    if (buyer?.name) row.name = buyer.name;
    else if (o.buyerName?.trim()) row.name = o.buyerName.trim();
    if (buyer?.email) row.email = buyer.email;
    if (buyer?.id) row.buyerId = buyer.id;
    row.type = type;
    const createdIso = o.createdAt?.toISOString?.() || o.createdAt;
    if (!cancelled) {
      touchDates(row, createdIso);
      /** Any real order counts as purchase activity (Active / အော်ဒါလိုက်ရန်). */
      touchCompleted(row, createdIso);
    }
  }

  for (const a of accessRows) {
    const phone = normalizePhone(a.phone);
    if (!phone) continue;
    const key = `${a.shopId}|${phone}`;
    const buyer = resolveBuyer(phone, null, null);
    const type = customerTypeFromBuyer(buyer);
    let row = map.get(key);
    if (!row) {
      /**
       * GuestPhoneAccess alone must not invent a shop-tagged one-time customer.
       * One-time login is platform-wide (chat/checkout) — Admin must not show
       * “that shop” from QR/guest access. Registered buyers added by merchants stay.
       */
      if (type !== "registered") continue;
      row = emptyAgg({
        phone,
        name: (buyer?.name || phone).trim(),
        email: buyer?.email || null,
        buyerId: buyer?.id || null,
        type: "registered",
        shopId: a.shopId,
        shopName: shopNameById.get(a.shopId) || null,
        source: "added",
      });
      map.set(key, row);
      touchFirstSeen(row, a.createdAt?.toISOString?.() || a.createdAt);
    }
    row.wholesaleAllowed = Boolean(a.b2bAllowed);
    row.priceListId = a.priceListId || null;
    row.note = a.note || row.note;
    if (buyer?.email) row.email = buyer.email;
    if (buyer?.id) row.buyerId = buyer.id;
    if (buyer?.name) row.name = buyer.name;
    /** Access without a registered buyer cannot grant wholesale. */
    if (type !== "registered") {
      row.type = type;
      row.wholesaleAllowed = false;
    } else {
      row.type = "registered";
    }
    touchFirstSeen(row, a.updatedAt?.toISOString?.() || a.updatedAt);
  }

  let list = [...map.values()];

  /** Attach price list names when column/lists exist. */
  const listIds = [
    ...new Set(list.map((r) => r.priceListId).filter(Boolean)),
  ];
  if (listIds.length) {
    try {
      const lists = await prisma.priceList.findMany({
        where: { id: { in: listIds } },
        select: { id: true, name: true },
      });
      const nameById = new Map(lists.map((l) => [l.id, l.name]));
      for (const row of list) {
        if (row.priceListId) {
          row.priceListName = nameById.get(row.priceListId) || null;
        }
      }
    } catch {
      /* price lists table may not exist yet */
    }
  }

  /**
   * Platform admin (no shop filter): include every buyer User (registered App
   * + one-time login), even with zero orders — Admin “Users” needs who signed up
   * and who only used name+phone. Clear shop on one-time (not shop-owned).
   */
  if (!shopId) {
    const allBuyers = await prisma.user.findMany({
      where: { role: "buyer", active: { not: false } },
      select: {
        ...buyerSelect,
        createdAt: true,
      },
      take: 5000,
    });
    const byPhone = new Map();
    for (const row of list) {
      const phone = normalizePhone(row.phone);
      if (!phone) continue;
      row.shopId = row.type === "one_time" ? null : row.shopId;
      row.shopName = row.type === "one_time" ? null : row.shopName;
      const prev = byPhone.get(phone);
      if (!prev) {
        byPhone.set(phone, row);
        continue;
      }
      /** Prefer registered when merging; sum spend from duplicates. */
      if (row.type === "registered" && prev.type !== "registered") {
        row.orderCount += prev.orderCount;
        row.totalSpentKs += prev.totalSpentKs;
        touchDates(row, prev.lastOrderAt);
        touchDates(row, prev.firstSeenAt);
        byPhone.set(phone, row);
      } else {
        prev.orderCount += row.orderCount;
        prev.totalSpentKs += row.totalSpentKs;
        if (row.email) prev.email = row.email;
        if (row.buyerId) prev.buyerId = row.buyerId;
        if (row.name) prev.name = row.name;
        touchDates(prev, row.lastOrderAt);
        touchDates(prev, row.firstSeenAt);
      }
    }
    for (const b of allBuyers) {
      const phone = normalizePhone(b.phone);
      if (!phone) continue;
      const type = customerTypeFromBuyer(b);
      const existing = byPhone.get(phone);
      if (existing) {
        existing.type = type;
        existing.buyerId = b.id;
        if (b.name) existing.name = b.name;
        if (b.email) existing.email = b.email;
        if (type === "one_time") {
          existing.shopId = null;
          existing.shopName = null;
          existing.wholesaleAllowed = false;
        }
        touchDates(
          existing,
          b.createdAt?.toISOString?.() || b.createdAt,
        );
        continue;
      }
      const row = emptyAgg({
        phone,
        name: (b.name || phone).trim(),
        email: b.email || null,
        buyerId: b.id,
        type,
        shopId: null,
        shopName: null,
        source: "account",
      });
      touchDates(row, b.createdAt?.toISOString?.() || b.createdAt);
      byPhone.set(phone, row);
    }
    list = [...byPhone.values()];
  }

  if (typeFilter === "one_time" || typeFilter === "registered") {
    list = list.filter((r) => r.type === typeFilter);
  }

  const now = new Date();
  for (const row of list) {
    const rules =
      (row.shopId && activityRulesByShop.get(row.shopId)) ||
      defaultRulesForList;
    const lastCompletedAt = row.lastCompletedAt || null;
    row.lastCompletedAt = lastCompletedAt;
    row.daysSincePurchase = daysSince(lastCompletedAt, now);
    row.activityStatus = classifyActivity(lastCompletedAt, rules, now);
  }

  list.sort((a, b) => {
    const ta = a.lastOrderAt ? new Date(a.lastOrderAt).getTime() : 0;
    const tb = b.lastOrderAt ? new Date(b.lastOrderAt).getTime() : 0;
    return tb - ta;
  });

  return list;
}

/**
 * Load activity rules for one shop (defaults when missing).
 * @param {string} shopId
 */
export async function getShopCustomerActivityRules(shopId) {
  if (!shopId) return { ...DEFAULT_CUSTOMER_ACTIVITY };
  try {
    const shop = await prisma.shop.findUnique({
      where: { id: shopId },
      select: { customerActivityJson: true },
    });
    return parseCustomerActivity(shop?.customerActivityJson);
  } catch {
    return { ...DEFAULT_CUSTOMER_ACTIVITY };
  }
}

/**
 * Order history for one shop customer (by phone).
 * @returns {Promise<Array<{
 *   id: string,
 *   code: string|null,
 *   totalKs: number,
 *   stage: string,
 *   createdAt: string,
 * }>>}
 */
export async function listCustomerOrders(shopId, phone, { take = 80 } = {}) {
  const normalized = normalizePhone(phone);
  if (!shopId || !normalized) return [];
  const variants = phoneLookupKeys(normalized);
  if (!variants.length) return [];

  const orders = await prisma.order.findMany({
    where: {
      shopId,
      buyerPhone: { in: variants },
    },
    select: {
      id: true,
      code: true,
      totalKs: true,
      stage: true,
      createdAt: true,
    },
    orderBy: { createdAt: "desc" },
    take: Math.min(200, Math.max(1, Math.floor(Number(take) || 80))),
  });

  return orders.map((o) => ({
    id: o.id,
    code: o.code || null,
    totalKs: Math.max(0, Math.floor(Number(o.totalKs) || 0)),
    stage: o.stage || "request",
    createdAt: o.createdAt?.toISOString?.() || String(o.createdAt),
  }));
}

const registeredBuyerSelect = {
  id: true,
  name: true,
  phone: true,
  email: true,
  role: true,
  passwordLoginEnabled: true,
};

/** Find registered QR App buyer by email (exact, case-insensitive). */
export async function findRegisteredBuyerByEmail(email) {
  const normalized = String(email || "").trim().toLowerCase();
  if (!normalized || !normalized.includes("@")) return null;
  return prisma.user.findFirst({
    where: {
      role: "buyer",
      email: normalized,
      passwordLoginEnabled: true,
      active: true,
    },
    select: registeredBuyerSelect,
  });
}

/** Find registered QR App buyer by phone (normalized). */
export async function findRegisteredBuyerByPhone(phone) {
  const normalized = normalizePhone(phone);
  if (!normalized || normalized.length < 6) return null;
  return prisma.user.findFirst({
    where: {
      role: "buyer",
      phone: normalized,
      passwordLoginEnabled: true,
      active: true,
    },
    select: registeredBuyerSelect,
  });
}

/** Resolve registered buyer from email or phone input. */
export async function findRegisteredBuyerByContact(raw) {
  const s = String(raw || "").trim();
  if (!s) return null;
  if (s.includes("@")) return findRegisteredBuyerByEmail(s);
  return findRegisteredBuyerByPhone(s);
}
