import { prisma } from "./prisma.js";
import {
  ensureProductFoodInfoColumn,
  ensureProductMediaColumns,
  ensureStockCountStartedColumn,
} from "./ensure-schema.js";
import {
  applyProductMediaWrite,
  familyMediaPatch,
  familyPreviousCover,
  publicProductMedia,
} from "./product-media.js";
import { foodInfoForMerchant, foodInfoWriteJson } from "./food-info.js";

function isUnknownColumnError(err) {
  const msg = String(err?.message || err || "");
  /**
   * Do NOT match bare /description|foodInfoJson|sellWhenOutOfStock/ — Prisma
   * error dumps often mention those field names while the real failure is
   * something else (pool timeout, lock wait, P2025). That masked db_error as
   * "Product update failed (unknown column)" for otherwise fine stock/channel PUTs.
   */
  return (
    err?.code === "P2022" ||
    /unknown column/i.test(msg) ||
    /does not exist in the current database/i.test(msg)
  );
}

/** Hostinger rows with foodInfoJson NULL break Prisma (schema says non-null String). */
function isNullFoodInfoJsonError(err) {
  if (err?.code === "P2032" && err?.meta?.field === "foodInfoJson") return true;
  const msg = String(err?.message || err || "");
  return (
    /foodInfoJson/i.test(msg) &&
    /incompatible value of "null"|expected non-nullable/i.test(msg)
  );
}

async function backfillNullFoodInfoJson() {
  await prisma.$executeRawUnsafe(
    `UPDATE \`Product\` SET \`foodInfoJson\` = '{}' WHERE \`foodInfoJson\` IS NULL`,
  );
}

/** Buyer mall/app list — omit foodInfoJson so Hostinger still serves when column is missing. */
const buyerProductScalars = {
  id: true,
  shopId: true,
  name: true,
  priceKs: true,
  priceB2bKs: true,
  wholesaleMinQty: true,
  compareAtKs: true,
  compareAtB2bKs: true,
  stock: true,
  sellWhenOutOfStock: true,
  categoryId: true,
  badge: true,
  barcode: true,
  imageUrl: true,
  galleryJson: true,
  videoUrl: true,
  templateId: true,
  attributesJson: true,
  active: true,
  sellOnMarketplace: true,
  sellOnApp: true,
  updatedAt: true,
  createdAt: true,
  viewsWebsite: true,
  viewsApp: true,
  viewsQr: true,
  mallSponsored: true,
};

const buyerShopSelect = {
  id: true,
  name: true,
  slug: true,
  features: true,
  mallQrShop: true,
  mallSupported: true,
};

function buyerProductSelect(
  includeFoodInfo,
  includeSellOos = true,
  includeMallRank = true,
  includeMedia = true,
) {
  const scalars = { ...buyerProductScalars };
  if (!includeSellOos) delete scalars.sellWhenOutOfStock;
  if (!includeMallRank) delete scalars.mallSponsored;
  if (!includeMedia) {
    delete scalars.galleryJson;
    delete scalars.videoUrl;
  }
  const shopSelect = { ...buyerShopSelect };
  if (!includeMallRank) {
    delete shopSelect.mallQrShop;
    delete shopSelect.mallSupported;
  }
  return {
    ...scalars,
    ...(includeFoodInfo ? { foodInfoJson: true } : {}),
    shop: { select: shopSelect },
  };
}

/**
 * Drop sellWhenOutOfStock predicates when the column is missing on Hostinger.
 * Keeps stock > 0 filter so mall still hides empty SKUs safely.
 */
export function stripSellWhenOutOfStockWhere(where) {
  if (!where || typeof where !== "object") return where;
  if (Array.isArray(where)) {
    return where
      .map((w) => stripSellWhenOutOfStockWhere(w))
      .filter((w) => w != null && (typeof w !== "object" || Object.keys(w).length > 0));
  }
  const out = {};
  for (const [k, v] of Object.entries(where)) {
    if (k === "sellWhenOutOfStock") continue;
    if (k === "OR" && Array.isArray(v)) {
      const hasStockGt = v.some(
        (clause) =>
          clause &&
          typeof clause === "object" &&
          clause.stock &&
          typeof clause.stock === "object" &&
          clause.stock.gt != null,
      );
      const hasSellOos = v.some(
        (clause) =>
          clause &&
          typeof clause === "object" &&
          Object.prototype.hasOwnProperty.call(clause, "sellWhenOutOfStock"),
      );
      if (hasStockGt && hasSellOos) {
        out.stock = { gt: 0 };
        continue;
      }
      const nextOr = stripSellWhenOutOfStockWhere(v);
      if (Array.isArray(nextOr) && nextOr.length) out.OR = nextOr;
      continue;
    }
    if (k === "AND" && Array.isArray(v)) {
      const nextAnd = stripSellWhenOutOfStockWhere(v);
      if (Array.isArray(nextAnd) && nextAnd.length) out.AND = nextAnd;
      continue;
    }
    if (v && typeof v === "object" && !Array.isArray(v)) {
      out[k] = stripSellWhenOutOfStockWhere(v);
    } else {
      out[k] = v;
    }
  }
  return out;
}

/**
 * Mall / App catalog findMany that survives missing Product.foodInfoJson
 * and Product.sellWhenOutOfStock (Hostinger drift before ensure-schema runs).
 */
export async function findBuyerProducts(args = {}) {
  const { where, orderBy, skip, take } = args;
  await ensureProductFoodInfoColumn().catch(() => {});
  await ensureProductMediaColumns().catch(() => {});

  async function run(
    includeFoodInfo,
    includeSellOos,
    whereOverride,
    includeMallRank = true,
    includeMedia = true,
  ) {
    return prisma.product.findMany({
      where: whereOverride ?? where,
      select: buyerProductSelect(
        includeFoodInfo,
        includeSellOos,
        includeMallRank,
        includeMedia,
      ),
      ...(orderBy ? { orderBy } : {}),
      ...(skip != null ? { skip } : {}),
      ...(take != null ? { take } : {}),
    });
  }

  try {
    return await run(true, true);
  } catch (err) {
    if (!isUnknownColumnError(err)) throw err;
  }
  try {
    return await run(false, true);
  } catch (err) {
    if (!isUnknownColumnError(err)) throw err;
  }
  const safeWhere = stripSellWhenOutOfStockWhere(where);
  try {
    return await run(false, false, safeWhere);
  } catch (err) {
    if (!isUnknownColumnError(err)) throw err;
  }
  try {
    return await run(true, false, safeWhere);
  } catch (err) {
    if (!isUnknownColumnError(err)) throw err;
  }
  try {
    return await run(true, false, safeWhere, false, true);
  } catch (err) {
    if (!isUnknownColumnError(err)) throw err;
  }
  return run(true, false, safeWhere, false, false);
}

/** Single SKU for mall/app PDP — same resilience as findBuyerProducts. */
export async function findBuyerProduct(args = {}) {
  const { where } = args;
  await ensureProductFoodInfoColumn().catch(() => {});
  await ensureProductMediaColumns().catch(() => {});

  async function run(
    includeFoodInfo,
    includeSellOos,
    whereOverride,
    includeMallRank = true,
    includeMedia = true,
  ) {
    return prisma.product.findFirst({
      where: whereOverride ?? where,
      select: buyerProductSelect(
        includeFoodInfo,
        includeSellOos,
        includeMallRank,
        includeMedia,
      ),
    });
  }

  try {
    return await run(true, true);
  } catch (err) {
    if (!isUnknownColumnError(err)) throw err;
  }
  try {
    return await run(false, true);
  } catch (err) {
    if (!isUnknownColumnError(err)) throw err;
  }
  const safeWhere = stripSellWhenOutOfStockWhere(where);
  try {
    return await run(false, false, safeWhere);
  } catch (err) {
    if (!isUnknownColumnError(err)) throw err;
  }
  try {
    return await run(true, false, safeWhere);
  } catch (err) {
    if (!isUnknownColumnError(err)) throw err;
  }
  try {
    return await run(true, false, safeWhere, false, true);
  } catch (err) {
    if (!isUnknownColumnError(err)) throw err;
  }
  return run(true, false, safeWhere, false, false);
}

/** Admin products table — never SELECT foodInfoJson/description (Hostinger drift). */
const adminProductSelect = {
  id: true,
  name: true,
  imageUrl: true,
  priceKs: true,
  stock: true,
  sellWhenOutOfStock: true,
  active: true,
  barcode: true,
  shopId: true,
  viewsWebsite: true,
  viewsApp: true,
  viewsQr: true,
  updatedAt: true,
  createdAt: true,
  shop: { select: { id: true, name: true, status: true } },
};

/**
 * Platform admin product list — survives missing Product.foodInfoJson (or legacy
 * description) columns the same way merchant/mall loaders do.
 */
export async function findAdminProducts(opts = {}) {
  const take = Math.min(5000, Math.max(1, Number(opts.take) || 2000));
  const shopId = String(opts.shopId || "").trim();
  const where = shopId ? { shopId } : undefined;

  await ensureProductFoodInfoColumn().catch(() => {});

  async function viaPrisma(includeSellOos = true) {
    const select = { ...adminProductSelect };
    if (!includeSellOos) delete select.sellWhenOutOfStock;
    return prisma.product.findMany({
      where,
      select,
      orderBy: [{ updatedAt: "desc" }],
      take,
    });
  }

  try {
    return await viaPrisma(true);
  } catch (err) {
    if (!isUnknownColumnError(err)) throw err;
  }

  try {
    return await viaPrisma(false);
  } catch (err) {
    if (!isUnknownColumnError(err)) throw err;
  }

  let sql = `
    SELECT
      p.\`id\`, p.\`name\`, p.\`imageUrl\`, p.\`priceKs\`, p.\`stock\`, p.\`active\`,
      p.\`barcode\`, p.\`shopId\`,
      COALESCE(p.\`viewsWebsite\`, 0) AS viewsWebsite,
      COALESCE(p.\`viewsApp\`, 0) AS viewsApp,
      COALESCE(p.\`viewsQr\`, 0) AS viewsQr,
      p.\`updatedAt\`, p.\`createdAt\`,
      s.\`id\` AS shopRelId, s.\`name\` AS shopRelName, s.\`status\` AS shopRelStatus
    FROM \`Product\` p
    LEFT JOIN \`Shop\` s ON s.\`id\` = p.\`shopId\`
  `;
  const params = [];
  if (shopId) {
    sql += ` WHERE p.\`shopId\` = ?`;
    params.push(shopId);
  }
  sql += ` ORDER BY p.\`updatedAt\` DESC LIMIT ${take}`;
  const rows = await prisma.$queryRawUnsafe(sql, ...params);
  return (Array.isArray(rows) ? rows : []).map((r) => ({
    id: String(r.id),
    name: String(r.name || ""),
    imageUrl: r.imageUrl ? String(r.imageUrl) : null,
    priceKs: Number(r.priceKs) || 0,
    stock: Number(r.stock) || 0,
    active: r.active !== 0 && r.active !== false,
    barcode: r.barcode ? String(r.barcode) : null,
    shopId: String(r.shopId || ""),
    viewsWebsite: Number(r.viewsWebsite) || 0,
    viewsApp: Number(r.viewsApp) || 0,
    viewsQr: Number(r.viewsQr) || 0,
    updatedAt: r.updatedAt ? new Date(r.updatedAt) : new Date(0),
    createdAt: r.createdAt ? new Date(r.createdAt) : new Date(0),
    shop: r.shopRelId
      ? {
          id: String(r.shopRelId),
          name: String(r.shopRelName || r.shopRelId),
          status: r.shopRelStatus ? String(r.shopRelStatus) : null,
        }
      : null,
  }));
}

/**
 * Load shop products even when Hostinger is missing Product.foodInfoJson.
 * Tries Prisma → ensure column → Prisma → raw SELECT * fallback.
 */
export async function loadShopProducts(shopId, opts = {}) {
  const takeRaw = Number(opts.take);
  const take =
    Number.isFinite(takeRaw) && takeRaw > 0 ? Math.floor(takeRaw) : undefined;
  const activeOnly = opts.activeOnly === true;
  const q = String(opts.q || "").trim();

  const where = {
    shopId,
    ...(activeOnly ? { active: true } : {}),
    ...(q
      ? {
          OR: [
            { name: { contains: q, mode: "insensitive" } },
            { barcode: { contains: q, mode: "insensitive" } },
          ],
        }
      : {}),
  };

  async function viaPrisma() {
    return prisma.product.findMany({
      where,
      orderBy: [{ updatedAt: "desc" }],
      ...(take != null ? { take } : {}),
    });
  }

  try {
    return await viaPrisma();
  } catch (err) {
    if (!isUnknownColumnError(err)) throw err;
  }

  await ensureProductFoodInfoColumn().catch(() => {});
  await ensureProductMediaColumns().catch(() => {});
  await ensureStockCountStartedColumn().catch(() => {});

  try {
    return await viaPrisma();
  } catch (err) {
    if (!isUnknownColumnError(err)) throw err;
  }

  /** Last resort: raw SELECT * (works when column is absent from DB). */
  let sql = `SELECT * FROM \`Product\` WHERE \`shopId\` = ?`;
  const params = [shopId];
  if (activeOnly) sql += ` AND \`active\` = 1`;
  if (q) {
    sql += ` AND (\`name\` LIKE ? OR \`barcode\` LIKE ?)`;
    const like = `%${q}%`;
    params.push(like, like);
  }
  sql += ` ORDER BY \`updatedAt\` DESC`;
  if (take != null) sql += ` LIMIT ${take}`;
  return prisma.$queryRawUnsafe(sql, ...params);
}

/** Single product with same schema-mismatch resilience. */
export async function loadShopProductById(shopId, productId) {
  await ensureStockCountStartedColumn().catch(() => {});
  async function viaPrisma() {
    return prisma.product.findFirst({
      where: { id: productId, shopId },
    });
  }

  try {
    return await viaPrisma();
  } catch (err) {
    if (isNullFoodInfoJsonError(err)) {
      await backfillNullFoodInfoJson().catch(() => {});
      try {
        return await viaPrisma();
      } catch {
        /* fall through to raw */
      }
    } else if (!isUnknownColumnError(err)) {
      throw err;
    }
  }

  await ensureProductFoodInfoColumn().catch(() => {});

  try {
    return await viaPrisma();
  } catch (err) {
    if (isNullFoodInfoJsonError(err)) {
      await backfillNullFoodInfoJson().catch(() => {});
      try {
        return await viaPrisma();
      } catch {
        /* fall through to raw */
      }
    } else if (!isUnknownColumnError(err)) {
      throw err;
    }
  }

  const rows = await prisma.$queryRawUnsafe(
    `SELECT * FROM \`Product\` WHERE \`id\` = ? AND \`shopId\` = ? LIMIT 1`,
    productId,
    shopId,
  );
  return Array.isArray(rows) && rows[0] ? rows[0] : null;
}

/**
 * Prisma product.update that survives missing Product.foodInfoJson on Hostinger.
 * Sell-channel toggles still send foodInfo in the full body — without this,
 * Marketplace/App toggles return "Could not update product".
 */
export async function updateShopProduct(productId, data) {
  await ensureProductFoodInfoColumn().catch(() => {});
  await ensureProductMediaColumns().catch(() => {});
  await ensureStockCountStartedColumn().catch(() => {});

  async function run(payload) {
    return prisma.product.update({
      where: { id: productId },
      data: payload,
    });
  }

  let lastErr;
  try {
    return await run(data);
  } catch (err) {
    lastErr = err;
    if (isNullFoodInfoJsonError(err)) {
      await backfillNullFoodInfoJson().catch(() => {});
      try {
        return await run(data);
      } catch (err2) {
        lastErr = err2;
      }
    } else if (!isUnknownColumnError(err)) {
      throw err;
    }
  }

  await ensureProductFoodInfoColumn().catch(() => {});

  try {
    return await run(data);
  } catch (err) {
    lastErr = err;
    if (isNullFoodInfoJsonError(err)) {
      await backfillNullFoodInfoJson().catch(() => {});
      try {
        return await run(data);
      } catch (err2) {
        lastErr = err2;
      }
    } else if (!isUnknownColumnError(err)) {
      throw err;
    }
  }

  /** Column still missing — drop optional JSON / new cols so price patches succeed. */
  if (data && typeof data === "object") {
    const dropKeys = [
      "foodInfoJson",
      "compareAtB2bKs",
      "sellWhenOutOfStock",
      "stockCountStarted",
      "galleryJson",
      "videoUrl",
    ];
    let rest = data;
    let dropped = false;
    for (const key of dropKeys) {
      if (key in rest) {
        const { [key]: _drop, ...next } = rest;
        rest = next;
        dropped = true;
      }
    }
    if (dropped) {
      try {
        return await run(rest);
      } catch (err) {
        lastErr = err;
      }
    }
  }

  /** Last resort: raw SET for scalar patches (avoids Prisma return-SELECT drift). */
  try {
    return await updateShopProductRaw(productId, data);
  } catch (rawErr) {
    const cause = lastErr || rawErr;
    const detail = String(cause?.message || cause || "").slice(0, 400);
    const err = new Error(`Product update failed: ${detail}`);
    err.code = cause?.code;
    err.meta = cause?.meta;
    err.cause = cause;
    throw err;
  }
}

/** Scalar Product UPDATE via SQL when Prisma update path fails. */
async function updateShopProductRaw(productId, data) {
  if (!data || typeof data !== "object") {
    throw new Error("updateShopProductRaw: empty data");
  }
  const allow = new Set([
    "name",
    "priceKs",
    "priceB2bKs",
    "wholesaleMinQty",
    "compareAtKs",
    "compareAtB2bKs",
    "costKs",
    "stock",
    "sellWhenOutOfStock",
    "stockCountStarted",
    "lowStockAlertEnabled",
    "lowStockThreshold",
    "categoryId",
    "badge",
    "imageUrl",
    "galleryJson",
    "videoUrl",
    "barcode",
    "uom",
    "purchaseUom",
    "uomFactor",
    "templateId",
    "attributesJson",
    "foodInfoJson",
    "active",
    "showOnWebsite",
    "sellOnMarketplace",
    "sellOnApp",
    "sellOnOwnPage",
  ]);
  const sets = [];
  const vals = [];
  for (const [key, val] of Object.entries(data)) {
    if (!allow.has(key)) continue;
    sets.push(`\`${key}\` = ?`);
    vals.push(val);
  }
  if (!sets.length) throw new Error("updateShopProductRaw: no allowed fields");
  sets.push("`updatedAt` = CURRENT_TIMESTAMP(3)");
  vals.push(productId);
  await prisma.$executeRawUnsafe(
    `UPDATE \`Product\` SET ${sets.join(", ")} WHERE \`id\` = ?`,
    ...vals,
  );
  const rows = await prisma.$queryRawUnsafe(
    `SELECT * FROM \`Product\` WHERE \`id\` = ? LIMIT 1`,
    productId,
  );
  if (!Array.isArray(rows) || !rows[0]) {
    throw new Error("updateShopProductRaw: row missing after update");
  }
  return rows[0];
}

export function parseAttributes(raw) {
  if (raw && typeof raw === "object" && !Array.isArray(raw)) return raw;
  if (typeof raw === "string" && raw.trim()) {
    try {
      const o = JSON.parse(raw);
      if (o && typeof o === "object" && !Array.isArray(o)) return o;
    } catch {
      /* ignore */
    }
  }
  return {};
}

/** Coerce Prisma bool / MySQL tinyint 0|1 / "0"|"1" from raw SQL fallbacks. */
function channelFlagOn(v) {
  return v === true || v === 1 || v === "1";
}

/** Resolve sell-channel flags (legacy showOnWebsite → all three). */
export function sellChannelsOf(p) {
  const hasExplicit =
    p.sellOnMarketplace != null ||
    p.sellOnApp != null ||
    p.sellOnOwnPage != null;
  if (!hasExplicit) {
    const on = p.showOnWebsite !== false && p.showOnWebsite !== 0 && p.showOnWebsite !== "0";
    return {
      sellOnMarketplace: on,
      sellOnApp: on,
      sellOnOwnPage: on,
    };
  }
  /**
   * Mall/App: null/0 must stay off (`!== false` treated null as ON).
   * Own page: still default on when only mall was explicitly cleared.
   * Raw SQL fallbacks return tinyint 1 — treat as on (=== true would wipe mall).
   */
  return {
    sellOnMarketplace: channelFlagOn(p.sellOnMarketplace),
    sellOnApp: channelFlagOn(p.sellOnApp),
    sellOnOwnPage: p.sellOnOwnPage !== false && p.sellOnOwnPage !== 0 && p.sellOnOwnPage !== "0",
  };
}

export function isPubliclySold(p) {
  const c = sellChannelsOf(p);
  return c.sellOnMarketplace || c.sellOnApp || c.sellOnOwnPage;
}

/** Odoo-style: continue selling / listing when stock is 0. */
export function sellWhenOutOfStockOf(p) {
  return (
    p?.sellWhenOutOfStock === true ||
    p?.sellWhenOutOfStock === 1 ||
    p?.sellWhenOutOfStock === "1"
  );
}

/** True when buyers may order this SKU (in stock, or sell-when-OOS). */
export function stockAllowsOrder(p) {
  const stock = Math.floor(Number(p?.stock) || 0);
  if (stock > 0) return true;
  return sellWhenOutOfStockOf(p);
}

/**
 * Prisma where: hide stock ≤ 0 unless sellWhenOutOfStock.
 * Safe to AND into buyer catalog filters.
 */
export function buyerStockWhere() {
  return {
    OR: [{ stock: { gt: 0 } }, { sellWhenOutOfStock: true }],
  };
}

/**
 * Prisma where fragment for a buyer surface.
 * - own (shop website / Shop QR): published inventory only (`active`)
 * - marketplace / app: published + that channel flag
 * @param {"marketplace"|"app"|"own"} channel
 */
export function sellChannelWhere(channel) {
  if (channel === "own") return { active: true };
  /**
   * App catalog = Merchant "Marketplace" tile (mall + QR App stay in sync).
   * Include sellOnMarketplace so older mall-only rows still appear in QR App.
   */
  if (channel === "app") {
    return {
      active: true,
      OR: [{ sellOnApp: true }, { sellOnMarketplace: true }],
    };
  }
  return { sellOnMarketplace: true, active: true };
}

export function publicMerchantProduct(p) {
  const channels = sellChannelsOf(p);
  const showOnWebsite = isPubliclySold(p);
  return {
    id: p.id,
    shopId: p.shopId,
    name: p.name,
    priceKs: p.priceKs,
    priceB2bKs: p.priceB2bKs ?? null,
    wholesaleMinQty:
      p.priceB2bKs != null &&
      Number(p.priceB2bKs) > 0 &&
      p.wholesaleMinQty != null &&
      Number(p.wholesaleMinQty) > 0
        ? Math.floor(Number(p.wholesaleMinQty))
        : null,
    compareAtKs: p.compareAtKs ?? null,
    compareAtB2bKs:
      p.compareAtB2bKs != null && Number(p.compareAtB2bKs) > 0
        ? Math.floor(Number(p.compareAtB2bKs))
        : null,
    costKs: p.costKs ?? null,
    stock: p.stock,
    sellWhenOutOfStock: sellWhenOutOfStockOf(p),
    stockCountStarted:
      p?.stockCountStarted === true ||
      p?.stockCountStarted === 1 ||
      p?.stockCountStarted === "1",
    lowStockAlertEnabled: p.lowStockAlertEnabled === true,
    lowStockThreshold: Math.max(0, Math.floor(Number(p.lowStockThreshold) || 5)),
    categoryId: p.categoryId ?? "",
    badge: p.badge ?? undefined,
    imageUrl: p.imageUrl ?? "",
    ...publicProductMedia(p),
    barcode: p.barcode ?? undefined,
    uom: p.uom || "piece",
    purchaseUom: p.purchaseUom || "piece",
    uomFactor: p.uomFactor ?? 1,
    templateId: p.templateId ?? undefined,
    attributes: parseAttributes(p.attributesJson),
    foodInfo: foodInfoForMerchant(p),
    active: p.active !== false,
    showOnWebsite,
    ...channels,
    viewsWebsite: Number(p.viewsWebsite) || 0,
    viewsApp: Number(p.viewsApp) || 0,
    viewsQr: Number(p.viewsQr) || 0,
    viewsTotal:
      (Number(p.viewsWebsite) || 0) +
      (Number(p.viewsApp) || 0) +
      (Number(p.viewsQr) || 0),
    updatedAt: p.updatedAt?.toISOString?.() ?? p.updatedAt,
    createdAt: p.createdAt?.toISOString?.() ?? p.createdAt,
  };
}

export function productWriteData(body, { partial = false } = {}) {
  const data = {};
  const set = (key, val) => {
    if (val !== undefined) data[key] = val;
  };

  if (!partial || body.name != null) set("name", String(body.name || "").trim());
  if (!partial || body.priceKs != null) {
    set("priceKs", Math.max(0, Math.floor(Number(body.priceKs) || 0)));
  }
  if (body.priceB2bKs !== undefined) {
    set(
      "priceB2bKs",
      body.priceB2bKs == null || body.priceB2bKs === ""
        ? null
        : Math.max(0, Math.floor(Number(body.priceB2bKs))),
    );
  }
  if (body.wholesaleMinQty !== undefined) {
    set(
      "wholesaleMinQty",
      body.wholesaleMinQty == null || body.wholesaleMinQty === ""
        ? null
        : Math.max(1, Math.floor(Number(body.wholesaleMinQty) || 0)),
    );
  }
  /** Wholesale cleared → clear min qty. Wholesale set with 0 min → null. */
  if (data.priceB2bKs === null) {
    data.wholesaleMinQty = null;
  } else if (data.priceB2bKs != null && data.wholesaleMinQty != null && data.wholesaleMinQty < 1) {
    data.wholesaleMinQty = null;
  }
  if (body.compareAtKs !== undefined) {
    set(
      "compareAtKs",
      body.compareAtKs == null || body.compareAtKs === ""
        ? null
        : Math.max(0, Math.floor(Number(body.compareAtKs))),
    );
  }
  if (body.compareAtB2bKs !== undefined) {
    set(
      "compareAtB2bKs",
      body.compareAtB2bKs == null || body.compareAtB2bKs === ""
        ? null
        : Math.max(0, Math.floor(Number(body.compareAtB2bKs))),
    );
  }
  if (body.costKs !== undefined) {
    set(
      "costKs",
      body.costKs == null || body.costKs === ""
        ? null
        : Math.max(0, Math.floor(Number(body.costKs))),
    );
  }
  if (!partial || body.stock != null) {
    set("stock", Math.max(0, Math.floor(Number(body.stock) || 0)));
  }
  if (typeof body.sellWhenOutOfStock === "boolean") {
    set("sellWhenOutOfStock", body.sellWhenOutOfStock);
  }
  if (typeof body.stockCountStarted === "boolean") {
    set("stockCountStarted", body.stockCountStarted);
  }
  if (typeof body.lowStockAlertEnabled === "boolean") {
    set("lowStockAlertEnabled", body.lowStockAlertEnabled);
  }
  if (body.lowStockThreshold !== undefined) {
    set(
      "lowStockThreshold",
      Math.max(0, Math.floor(Number(body.lowStockThreshold) || 0)),
    );
  }
  if (body.categoryId !== undefined) set("categoryId", body.categoryId || null);
  if (body.badge !== undefined) set("badge", body.badge?.trim?.() || null);
  if (body.imageUrl !== undefined) set("imageUrl", body.imageUrl?.trim?.() || null);
  if (body.barcode !== undefined) set("barcode", body.barcode?.trim?.() || null);
  if (body.uom !== undefined) set("uom", String(body.uom || "piece"));
  if (body.purchaseUom !== undefined) {
    set("purchaseUom", String(body.purchaseUom || "piece"));
  }
  if (body.uomFactor !== undefined) {
    set("uomFactor", Math.max(1, Math.floor(Number(body.uomFactor) || 1)));
  }
  if (body.templateId !== undefined) set("templateId", body.templateId || null);
  if (body.attributes !== undefined) {
    set("attributesJson", JSON.stringify(parseAttributes(body.attributes)));
  }
  if (body.foodInfo !== undefined) {
    const json = foodInfoWriteJson(body.foodInfo);
    if (json !== undefined) set("foodInfoJson", json);
  }
  if (typeof body.active === "boolean") set("active", body.active);

  const hasChannelWrite =
    typeof body.sellOnMarketplace === "boolean" ||
    typeof body.sellOnApp === "boolean" ||
    typeof body.sellOnOwnPage === "boolean" ||
    typeof body.showOnWebsite === "boolean";

  if (hasChannelWrite) {
    let marketplace;
    let app;
    let own;
    if (
      typeof body.sellOnMarketplace === "boolean" ||
      typeof body.sellOnApp === "boolean" ||
      typeof body.sellOnOwnPage === "boolean"
    ) {
      marketplace =
        typeof body.sellOnMarketplace === "boolean"
          ? body.sellOnMarketplace
          : partial
            ? undefined
            : false;
      app =
        typeof body.sellOnApp === "boolean" ? body.sellOnApp : partial ? undefined : false;
      own =
        typeof body.sellOnOwnPage === "boolean"
          ? body.sellOnOwnPage
          : partial
            ? undefined
            : true;
    } else if (typeof body.showOnWebsite === "boolean") {
      /**
       * Legacy showOnWebsite-only.
       * Never force mall/app OFF on updates — that wiped Marketplace when
       * clients saved foodInfo / other fields with only showOnWebsite set.
       */
      own = body.showOnWebsite;
      if (!partial) {
        marketplace = false;
        app = false;
      }
    }
    /** Marketplace tile = mall + QR App — never leave the two flags diverged. */
    if (marketplace !== undefined || app !== undefined) {
      const onQr = marketplace === true || app === true;
      set("sellOnMarketplace", onQr);
      set("sellOnApp", onQr);
      marketplace = onQr;
      app = onQr;
    }
    if (own !== undefined) set("sellOnOwnPage", own);

    if (partial && (marketplace === undefined || app === undefined || own === undefined)) {
      const known = [marketplace, app, own].filter((v) => typeof v === "boolean");
      if (known.length === 3) {
        set("showOnWebsite", known.some(Boolean));
      } else if (typeof body.showOnWebsite === "boolean") {
        set("showOnWebsite", body.showOnWebsite);
      }
    } else if (marketplace !== undefined || app !== undefined || own !== undefined) {
      const m = marketplace !== undefined ? marketplace : false;
      const a = app !== undefined ? app : false;
      const o = own !== undefined ? own : true;
      set("showOnWebsite", Boolean(m || a || o));
    }
  }

  /**
   * Published (`active`) = Catalog / own page.
   * Unpublish clears Marketplace. Publish must NOT clear Marketplace —
   * only explicit sellOnMarketplace/App false (or Catalog-only shop) may.
   */
  if (typeof data.active === "boolean") {
    if (data.active) {
      set("sellOnOwnPage", true);
      set("showOnWebsite", true);
    } else {
      set("sellOnOwnPage", false);
      set("sellOnMarketplace", false);
      set("sellOnApp", false);
      set("showOnWebsite", false);
    }
  }

  return data;
}

/** Copy gallery/video onto sibling variants. Unique variant photos stay. */
export async function syncFamilyProductMedia(shopId, existing, body) {
  const templateId = String(existing?.templateId || "").trim();
  if (!templateId || !shopId) return;
  const { patch, nextCover } = familyMediaPatch(existing, body);
  if (!Object.keys(patch).length) return;
  let siblings = [];
  try {
    siblings = await prisma.product.findMany({
      where: { shopId, templateId, id: { not: existing.id } },
      select: {
        id: true,
        imageUrl: true,
        galleryJson: true,
        createdAt: true,
        templateId: true,
      },
    });
  } catch {
    return;
  }
  const previousCover = familyPreviousCover(existing, [existing, ...siblings]);
  for (const sib of siblings) {
    const data = { ...patch };
    const sibPhoto = String(sib.imageUrl || "").trim();
    if (
      previousCover &&
      nextCover &&
      previousCover !== nextCover &&
      (!sibPhoto || sibPhoto === previousCover)
    ) {
      data.imageUrl = nextCover;
    }
    try {
      await updateShopProduct(sib.id, data);
    } catch (err) {
      console.warn(
        "syncFamilyProductMedia",
        sib.id,
        String(err?.message || err).slice(0, 180),
      );
    }
  }
}
