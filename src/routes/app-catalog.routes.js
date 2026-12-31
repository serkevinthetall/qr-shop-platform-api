/**
 * QR App–specific catalog API (not shared with Marketplace web).
 *
 * GET /api/app/catalog
 * GET /api/app/catalog/categories
 * GET /api/app/catalog/:id
 *
 * - SKUs with sellOnApp or sellOnMarketplace (Merchant Marketplace tile = mall + app)
 * - Retail by default; wholesale when merchant allowed this registered phone
 */
import { Router } from "express";
import { prisma } from "../lib/prisma.js";
import { ok, fail } from "../lib/response.js";
import { toAppCatalogProduct } from "../lib/app-catalog-product.js";
import { applySystemBadges } from "../lib/product-badges.js";
import { parseMallProductId } from "../lib/mall-product.js";
import { defaultCategories } from "../lib/mall-meta.js";
import { ensureCategoriesSeeded } from "../lib/categories.js";
import {
  findBuyerProduct,
  findBuyerProducts,
  sellChannelWhere,
  buyerStockWhere,
  stripSellWhenOutOfStockWhere,
} from "../lib/merchant-product.js";
import {
  ensureSellWhenOutOfStockColumn,
  ensureMallRankingSchema,
} from "../lib/ensure-schema.js";
import {
  fetchRankedBuyerPage,
  loadMallRankingConfig,
} from "../lib/mall-ranking.js";

async function countBuyerProductsSafe(where) {
  try {
    return await prisma.product.count({ where });
  } catch (err) {
    const msg = String(err?.message || err || "");
    if (
      err?.code === "P2022" ||
      /unknown column|sellWhenOutOfStock/i.test(msg)
    ) {
      return prisma.product.count({
        where: stripSellWhenOutOfStockWhere(where),
      });
    }
    throw err;
  }
}
import { optionalAuth } from "../middlewares/auth.middleware.js";
import { normalizePhone } from "../lib/phone.js";
import { isRegisteredBuyer } from "../lib/shop-customers.js";
import { loadPriceListStatesByShopIds } from "../lib/price-list.js";

const router = Router();

/**
 * Mix shops on the App home feed so one merchant (e.g. Sample Shop demo)
 * cannot fill the whole first page after a bulk update.
 */
function diversifyByShop(products, limit) {
  if (!Array.isArray(products) || products.length <= 1 || limit <= 1) {
    return products.slice(0, limit);
  }
  const buckets = new Map();
  for (const p of products) {
    const key = String(p.shopId || "_");
    if (!buckets.has(key)) buckets.set(key, []);
    buckets.get(key).push(p);
  }
  if (buckets.size <= 1) return products.slice(0, limit);

  const queues = [...buckets.values()];
  const out = [];
  let i = 0;
  while (out.length < limit && queues.some((q) => q.length)) {
    const q = queues[i % queues.length];
    if (q.length) out.push(q.shift());
    i += 1;
  }
  return out;
}

const appShopGate = {
  status: "approved",
  listed: true,
  /** Account Off → leave App catalog (same pyramid as Marketplace). */
  websitePublished: true,
  OR: [
    { features: null },
    { features: { listingMode: { not: "portfolio" } } },
  ],
};

/** Registered App buyer phone (for wholesale + price lists). */
async function viewerPhoneForApp(req) {
  const sub = req.user?.sub;
  if (!sub) return null;
  const user = await prisma.user.findUnique({
    where: { id: sub },
    select: {
      id: true,
      role: true,
      phone: true,
      passwordLoginEnabled: true,
    },
  });
  if (!isRegisteredBuyer(user)) return null;
  return normalizePhone(user.phone) || null;
}

/** Shops where this registered App user may see shared wholesale. */
async function wholesaleShopIdsForReq(req) {
  const ids = new Set();
  const phone = await viewerPhoneForApp(req);
  if (!phone) return ids;
  const rows = await prisma.guestPhoneAccess.findMany({
    where: { phone, b2bAllowed: true },
    select: { shopId: true },
  });
  for (const r of rows) ids.add(r.shopId);
  return ids;
}

/**
 * GET /api/app/catalog/categories
 * Only categories that have ≥1 active App/Marketplace-channel product from an approved shop
 * (same visibility gate as GET /api/app/catalog). Empty categories stay hidden
 * from QR App home chips.
 */
router.get("/categories", async (_req, res) => {
  try {
    await ensureCategoriesSeeded();

    await ensureSellWhenOutOfStockColumn().catch(() => {});
    const catWhere = {
      AND: [
        { ...sellChannelWhere("app") },
        buyerStockWhere(),
        { categoryId: { not: null } },
        { categoryId: { not: "" } },
        { shop: appShopGate },
      ],
    };
    let used;
    try {
      used = await prisma.product.groupBy({
        by: ["categoryId"],
        where: catWhere,
      });
    } catch (err) {
      const msg = String(err?.message || err || "");
      if (
        err?.code !== "P2022" &&
        !/unknown column|sellWhenOutOfStock/i.test(msg)
      ) {
        throw err;
      }
      used = await prisma.product.groupBy({
        by: ["categoryId"],
        where: stripSellWhenOutOfStockWhere(catWhere),
      });
    }
    const usedIds = used
      .map((r) => (r.categoryId != null ? String(r.categoryId).trim() : ""))
      .filter(Boolean);

    if (!usedIds.length) {
      return ok(res, []);
    }

    const rows = await prisma.category.findMany({
      where: { active: true, id: { in: usedIds } },
      orderBy: [{ sortOrder: "asc" }, { name: "asc" }],
    });
    return ok(
      res,
      rows.map((c) => ({
        id: c.id,
        name: c.name,
        nameMy: c.nameMy ?? undefined,
        icon: c.icon ?? undefined,
        imageUrl: c.imageUrl ?? "",
      })),
    );
  } catch (err) {
    console.error("app catalog categories", err);
    return ok(res, defaultCategories());
  }
});

router.use(optionalAuth);

/**
 * GET /api/app/catalog — paginated product list for QR App
 * Query: categoryId, shopId, q, deal, page, limit
 */
router.get("/", async (req, res) => {
  try {
    await ensureMallRankingSchema().catch(() => {});
    const settings = await prisma.platformSettings.findUnique({
      where: { id: "default" },
    });
    if (settings && settings.marketplace === false) {
      return ok(res, { products: [], total: 0, page: 1, limit: 0 });
    }

    const categoryId = req.query.categoryId
      ? String(req.query.categoryId)
      : null;
    const shopId = req.query.shopId ? String(req.query.shopId) : null;
    const q = String(req.query.q || "").trim();
    const deal = ["1", "true", "yes"].includes(
      String(req.query.deal || "").toLowerCase(),
    );
    const page = Math.max(1, Number(req.query.page) || 1);
    const limit = Math.min(500, Math.max(1, Number(req.query.limit) || 48));
    const skip = (page - 1) * limit;

    await ensureSellWhenOutOfStockColumn().catch(() => {});
    await ensureMallRankingSchema().catch(() => {});
    const where = {
      AND: [
        { ...sellChannelWhere("app") },
        buyerStockWhere(),
        categoryId
          ? { categoryId }
          : {
              AND: [
                { categoryId: { not: null } },
                { categoryId: { not: "" } },
              ],
            },
        { shop: appShopGate },
        ...(shopId ? [{ shopId }] : []),
        ...(deal
          ? [
              {
                OR: [
                  { badge: { not: null } },
                  { compareAtKs: { gt: 0 } },
                ],
              },
            ]
          : []),
        ...(q
          ? [
              {
                OR: [
                  { name: { contains: q } },
                  { badge: { contains: q } },
                  { barcode: { contains: q } },
                ],
              },
            ]
          : []),
      ],
    };

    const [wholesaleShopIds, phone] = await Promise.all([
      wholesaleShopIdsForReq(req),
      viewerPhoneForApp(req),
    ]);

    /**
     * Fetch a wider window when browsing all shops so we can interleave
     * merchants (Sample Shop flood must not hide real shops on page 1).
     * Shop-scoped lists stay simple skip/take.
     * Balance / Full rank the matching set before pagination.
     */
    const rankCfg = shopId ? { mode: "normal" } : await loadMallRankingConfig();
    const useRank = !shopId && rankCfg.mode !== "normal";
    const diversify = !shopId && !useRank;
    let totalRaw;
    let products;
    if (useRank) {
      totalRaw = await countBuyerProductsSafe(where);
      const ranked = await fetchRankedBuyerPage({
        where,
        skip,
        limit,
        config: rankCfg,
      });
      products = ranked.products;
    } else {
      totalRaw = await countBuyerProductsSafe(where);
      if (diversify) {
        /** Load the matching set, mix shops, then page so later pages are not empty. */
        products = await findBuyerProducts({
          where,
          orderBy: { updatedAt: "desc" },
        });
      } else {
        products = await findBuyerProducts({
          where,
          orderBy: { updatedAt: "desc" },
          skip,
          take: limit,
        });
      }
    }

    const priceListByShop = await loadPriceListStatesByShopIds(
      products.map((p) => p.shopId),
      phone,
    );

    let mapped = products
      .map((p) =>
        toAppCatalogProduct(p, {
          wholesaleShopIds,
          priceListState: priceListByShop.get(p.shopId) || null,
        }),
      )
      .filter(Boolean);

    if (diversify) {
      mapped = diversifyByShop(mapped, skip + limit).slice(skip, skip + limit);
    } else if (!useRank) {
      mapped = mapped.slice(0, limit);
    }

    await applySystemBadges(mapped);

    return ok(res, mapped, {
      page,
      limit,
      total: totalRaw,
      hasMore: skip + mapped.length < totalRaw,
      channel: "app",
      pricing: wholesaleShopIds.size ? "mixed" : "retail",
    });
  } catch (err) {
    console.error("app catalog list", err);
    return fail(res, 500, "Could not load app catalog", "db_error");
  }
});

/**
 * GET /api/app/catalog/:id — single SKU for QR App PDP
 */
router.get("/:id", async (req, res) => {
  try {
    if (["categories"].includes(req.params.id)) {
      return fail(res, 404, "Not found");
    }
    const { productId } = parseMallProductId(req.params.id);
    if (!productId) return fail(res, 400, "product id required");

    await ensureSellWhenOutOfStockColumn().catch(() => {});
    const product = await findBuyerProduct({
      where: {
        id: productId,
        ...sellChannelWhere("app"),
        AND: [
          buyerStockWhere(),
          { categoryId: { not: null } },
          { categoryId: { not: "" } },
        ],
        shop: appShopGate,
      },
    });
    if (!product) return fail(res, 404, "Product not found");

    const [wholesaleShopIds, phone] = await Promise.all([
      wholesaleShopIdsForReq(req),
      viewerPhoneForApp(req),
    ]);
    const priceListByShop = await loadPriceListStatesByShopIds(
      [product.shopId],
      phone,
    );
    const row = toAppCatalogProduct(product, {
      wholesaleShopIds,
      priceListState: priceListByShop.get(product.shopId) || null,
    });
    if (!row) {
      return fail(res, 404, "Product not available on app (no price)");
    }
    await applySystemBadges([row]);
    return ok(res, row);
  } catch (err) {
    console.error("app catalog get", err);
    return fail(res, 500, "Could not load product", "db_error");
  }
});

export default router;
