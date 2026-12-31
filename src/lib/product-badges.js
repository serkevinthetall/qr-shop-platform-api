/**
 * Admin-controlled system product badges.
 * Assignment is computed at catalog read time — leftover Product.badge
 * merchant picks are not the buyer-facing source of truth.
 * Promotion deal labels stay separate and are not Admin badge toggles.
 */
import { prisma } from "./prisma.js";
import { ensureProductBadgeTable } from "./ensure-schema.js";

export const SYSTEM_BADGE_RULES = ["bestseller", "popular", "new"];

const RULE_PRIORITY = { bestseller: 3, popular: 2, new: 1 };
const NEW_WINDOW_MS = 14 * 24 * 60 * 60 * 1000;
const SHOP_CACHE_MS = 15_000;

const DEFAULT_BADGES = [
  { id: "new", name: "NEW", nameMy: "အသစ်", rule: "new" },
  { id: "bestseller", name: "BESTSELLER", nameMy: "အရောင်းရဆုံး", rule: "bestseller" },
  { id: "sale", name: "SALE", nameMy: "လျှော့ဈေး", rule: null },
  { id: "popular", name: "POPULAR", nameMy: "လူကြိုက်များ", rule: "popular" },
];

const shopBadgeCache = new Map();

function slugFromName(raw) {
  const ascii = String(raw || "")
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-|-$/g, "")
    .slice(0, 40);
  if (ascii.length >= 2) return ascii;
  return `badge-${Date.now().toString(36)}`;
}

export function normalizeBadgeRule(raw) {
  const rule = String(raw || "")
    .trim()
    .toLowerCase();
  return SYSTEM_BADGE_RULES.includes(rule) ? rule : null;
}

export function familyKeyOf(p) {
  const templateId = String(p?.templateId || "").trim();
  return templateId || String(p?.id || "");
}

function viewsOf(p) {
  return (
    Math.max(0, Number(p?.viewsWebsite) || 0) +
    Math.max(0, Number(p?.viewsApp) || 0) +
    Math.max(0, Number(p?.viewsQr) || 0)
  );
}

export async function ensureProductBadgesSeeded() {
  await ensureProductBadgeTable();
  const count = await prisma.productBadge.count();
  if (count === 0) {
    for (let i = 0; i < DEFAULT_BADGES.length; i++) {
      const b = DEFAULT_BADGES[i];
      await prisma.productBadge.upsert({
        where: { id: b.id },
        create: {
          id: b.id,
          name: b.name,
          nameMy: b.nameMy,
          sortOrder: i * 10,
          active: true,
          rule: b.rule,
        },
        update: {},
      });
    }
  }

  for (const b of DEFAULT_BADGES) {
    if (!b.rule) continue;
    await prisma.productBadge.updateMany({
      where: { id: b.id, OR: [{ rule: null }, { rule: "" }] },
      data: { rule: b.rule },
    });
  }

  /** Import leftover free-text badges so Admin can see and delete them. */
  const products = await prisma.product.findMany({
    where: { badge: { not: null } },
    select: { id: true, badge: true },
  });
  const catalog = await prisma.productBadge.findMany();
  const byLower = new Map(
    catalog.map((b) => [b.name.trim().toLowerCase(), b]),
  );

  let imported = 0;
  let normalized = 0;
  let sortBase =
    (await prisma.productBadge.aggregate({ _max: { sortOrder: true } }))._max
      .sortOrder ?? 0;

  for (const p of products) {
    const raw = String(p.badge || "").trim();
    if (!raw) continue;
    const key = raw.toLowerCase();
    let match = byLower.get(key);
    if (!match) {
      sortBase += 10;
      let id = slugFromName(raw);
      const idTaken = await prisma.productBadge.findUnique({ where: { id } });
      if (idTaken) id = `${id}-${Date.now().toString(36).slice(-4)}`;
      match = await prisma.productBadge.create({
        data: {
          id,
          name: raw,
          nameMy: null,
          sortOrder: sortBase,
          active: true,
          rule: null,
        },
      });
      byLower.set(key, match);
      imported += 1;
    }
    if (match.name !== raw) {
      await prisma.product.update({
        where: { id: p.id },
        data: { badge: match.name },
      });
      normalized += 1;
    }
  }

  const after = await prisma.productBadge.count();
  return { count: after, imported, normalized };
}

export async function listActiveProductBadges() {
  await ensureProductBadgesSeeded();
  return prisma.productBadge.findMany({
    where: { active: true, rule: { in: SYSTEM_BADGE_RULES } },
    orderBy: [{ sortOrder: "asc" }, { name: "asc" }],
  });
}

/** Deal auto-labels ("10% OFF") are not Admin ProductBadge rows. */
export function isPromoGeneratedBadge(raw) {
  const b = String(raw || "").trim();
  if (!b) return false;
  return (
    /^\d+\s*%\s*(\/\s*\d+\s*%\s*)?OFF$/i.test(b) ||
    /\d[\d,]*\s*(\/\s*\d[\d,]*)?\s*Ks\s*OFF$/i.test(b) ||
    /^Buy\s+\d+\s+Get\s+\d+/i.test(b)
  );
}

/**
 * Resolve a free-text badge to a catalog name, or null if empty/invalid.
 * Promo-generated labels → null (clear) so deal saves are not rejected.
 */
export async function resolveProductBadgeName(raw, { allowInactive = false } = {}) {
  const trimmed = String(raw || "").trim();
  if (!trimmed) return null;
  if (isPromoGeneratedBadge(trimmed)) return null;
  await ensureProductBadgesSeeded();
  const rows = await prisma.productBadge.findMany({
    where: allowInactive ? undefined : { active: true },
  });
  const hit = rows.find(
    (b) => b.name.trim().toLowerCase() === trimmed.toLowerCase(),
  );
  return hit ? hit.name : undefined;
}

async function activeRuleBadges() {
  await ensureProductBadgesSeeded();
  const rows = await prisma.productBadge.findMany({
    where: { active: true, rule: { in: SYSTEM_BADGE_RULES } },
    orderBy: [{ sortOrder: "asc" }, { name: "asc" }],
  });
  const byRule = new Map();
  for (const row of rows) {
    const rule = normalizeBadgeRule(row.rule);
    if (!rule || byRule.has(rule)) continue;
    byRule.set(rule, row);
  }
  return byRule;
}

function pickFamilyWinner(families, scoreOf) {
  let winner = null;
  let best = null;
  for (const family of families) {
    const score = scoreOf(family);
    if (!score) continue;
    if (
      !best ||
      score.primary > best.primary ||
      (score.primary === best.primary && score.secondary > best.secondary)
    ) {
      best = score;
      winner = family;
    }
  }
  return winner;
}

async function computeShopSystemBadges(shopId) {
  const cached = shopBadgeCache.get(shopId);
  if (cached && Date.now() - cached.at < SHOP_CACHE_MS) return cached.map;

  const byRule = await activeRuleBadges();
  const assigned = new Map();
  if (byRule.size === 0) {
    shopBadgeCache.set(shopId, { at: Date.now(), map: assigned });
    return assigned;
  }

  const products = await prisma.product.findMany({
    where: { shopId, active: true },
    select: {
      id: true,
      templateId: true,
      createdAt: true,
      viewsWebsite: true,
      viewsApp: true,
      viewsQr: true,
    },
  });
  if (products.length === 0) {
    shopBadgeCache.set(shopId, { at: Date.now(), map: assigned });
    return assigned;
  }

  const sales = await prisma.orderLine.groupBy({
    by: ["productId"],
    where: {
      productId: { not: null },
      order: {
        shopId,
        /** Request is not a sale yet. Cancelled never counts. */
        stage: { notIn: ["cancelled", "request"] },
      },
    },
    _sum: { qty: true, lineTotalKs: true },
  });
  const salesMap = new Map(
    sales
      .filter((s) => s.productId)
      .map((s) => [
        s.productId,
        {
          soldQty: s._sum.qty || 0,
          soldKs: s._sum.lineTotalKs || 0,
        },
      ]),
  );

  const families = new Map();
  const now = Date.now();
  for (const p of products) {
    const key = familyKeyOf(p);
    let family = families.get(key);
    if (!family) {
      family = {
        key,
        skuIds: [],
        soldQty: 0,
        soldKs: 0,
        views: 0,
        newestAt: 0,
      };
      families.set(key, family);
    }
    family.skuIds.push(p.id);
    const sold = salesMap.get(p.id) || { soldQty: 0, soldKs: 0 };
    family.soldQty += sold.soldQty;
    family.soldKs += sold.soldKs;
    family.views += viewsOf(p);
    const created = p.createdAt ? new Date(p.createdAt).getTime() : 0;
    if (created > family.newestAt) family.newestAt = created;
  }

  const familyList = [...families.values()];
  const taken = new Set();

  const bestsellerBadge = byRule.get("bestseller");
  if (bestsellerBadge) {
    const winner = pickFamilyWinner(familyList, (f) =>
      f.soldQty > 0 ? { primary: f.soldQty, secondary: f.soldKs } : null,
    );
    if (winner) {
      for (const id of winner.skuIds) assigned.set(id, bestsellerBadge.name);
      taken.add(winner.key);
    }
  }

  const popularBadge = byRule.get("popular");
  if (popularBadge) {
    const winner = pickFamilyWinner(
      familyList.filter((f) => !taken.has(f.key)),
      (f) => (f.views > 0 ? { primary: f.views, secondary: f.soldQty } : null),
    );
    if (winner) {
      for (const id of winner.skuIds) assigned.set(id, popularBadge.name);
      taken.add(winner.key);
    }
  }

  const newBadge = byRule.get("new");
  if (newBadge) {
    for (const p of products) {
      if (assigned.has(p.id)) continue;
      const created = p.createdAt ? new Date(p.createdAt).getTime() : 0;
      if (created > 0 && now - created <= NEW_WINDOW_MS) {
        assigned.set(p.id, newBadge.name);
      }
    }
  }

  shopBadgeCache.set(shopId, { at: Date.now(), map: assigned });
  return assigned;
}

export function invalidateShopBadgeCache(shopId) {
  if (shopId) shopBadgeCache.delete(shopId);
  else shopBadgeCache.clear();
}

/**
 * Overwrite mapped catalog rows with computed system badges.
 * Keeps promotion fallback already set on `row.badge`.
 */
export async function applySystemBadges(rows, shopIdFallback) {
  if (!rows?.length) return rows;
  try {
    const shopIds = [
      ...new Set(
        rows
          .map((r) => r?.shopId || shopIdFallback)
          .filter((id) => String(id || "").trim()),
      ),
    ];
    const maps = new Map();
    for (const shopId of shopIds) {
      maps.set(shopId, await computeShopSystemBadges(shopId));
    }
    for (const row of rows) {
      if (!row) continue;
      const shopId = row.shopId || shopIdFallback;
      const productId = row.productId || row.id;
      const sys = maps.get(shopId)?.get(productId);
      if (!sys) continue;
      /** Deal labels stay on the payload. Cards still prefer promotion chips. */
      if (isPromoGeneratedBadge(row.badge)) continue;
      row.badge = sys;
    }
  } catch (err) {
    console.warn(
      "system badges",
      String(err?.message || err).slice(0, 240),
    );
  }
  return rows;
}

export { RULE_PRIORITY };
