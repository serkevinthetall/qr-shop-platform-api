import { Router } from "express";
import { z } from "zod";
import { prisma } from "../lib/prisma.js";
import { ok, fail } from "../lib/response.js";
import { requireAuth, requireRole } from "../middlewares/auth.middleware.js";
import { shopIdOrFail } from "../lib/merchant-auth.js";
import {
  loadStaffAccess,
  requireOwnerOrStaffPermission,
  requireStaffPermission,
  staffHas,
} from "../lib/staff-access.js";
import {
  loadShopProductById,
  loadShopProducts,
  productWriteData,
  publicMerchantProduct,
  syncFamilyProductMedia,
  updateShopProduct,
} from "../lib/merchant-product.js";
import { applyProductMediaWrite } from "../lib/product-media.js";
import { resolveListingMode } from "../lib/shop-channels.js";
import {
  applyProductStockLedger,
  recordStockAdjustMove,
  stockCountStartedOf,
} from "../lib/stock-moves.js";
import {
  ensureAttributesJsonLongText,
  ensureCompareAtB2bKsColumn,
  ensureProductFoodInfoColumn,
  ensureProductMediaColumns,
  ensureSellWhenOutOfStockColumn,
  ensureStockCountStartedColumn,
  ensureWholesaleMinQtyColumn,
} from "../lib/ensure-schema.js";
import { resolveProductBadgeName } from "../lib/product-badges.js";
import { notifyBuyersProductBadge } from "../lib/buyer-notify.js";

const router = Router();

router.use(requireAuth, requireRole("merchant", "staff"), loadStaffAccess);
router.use(async (_req, _res, next) => {
  try {
    await ensureWholesaleMinQtyColumn();
  } catch {
    /* logged in ensure-schema */
  }
  try {
    await ensureCompareAtB2bKsColumn();
  } catch {
    /* logged in ensure-schema */
  }
  try {
    await ensureAttributesJsonLongText();
  } catch {
    /* logged in ensure-schema */
  }
  try {
    await ensureProductFoodInfoColumn();
  } catch {
    /* list/get use raw SQL fallback if column still missing */
  }
  try {
    await ensureSellWhenOutOfStockColumn();
  } catch {
    /* create/update drop the field if column still missing */
  }
  try {
    await ensureStockCountStartedColumn();
  } catch {
    /* counting flag omitted if column still missing */
  }
  try {
    await ensureProductMediaColumns();
  } catch {
    /* gallery/video omitted if columns still missing */
  }
  next();
});

function dbErrorDetail(err) {
  return String(err?.message || err || "db_error").slice(0, 240);
}

async function shopIsCatalogOnly(shopId) {
  const features = await prisma.shopFeatures.findUnique({ where: { shopId } });
  return resolveListingMode(features) === "portfolio";
}

/**
 * GET /api/merchant/stock-moves
 * In/out ledger linked to orders + current inventory count (may be negative).
 * Query: ?productId=&q=name|barcode&limit=80
 */
router.get("/stock-moves", requireStaffPermission("inventory"), async (req, res) => {
  try {
    const shopId = shopIdOrFail(req, res);
    if (!shopId) return;
    const productId = String(req.query.productId || "").trim();
    const q = String(req.query.q || "").trim();
    const limit = Math.min(200, Math.max(1, Math.floor(Number(req.query.limit) || 80)));

    const where = { shopId };
    if (productId) {
      where.productId = productId;
    } else if (q) {
      const matched = await prisma.product.findMany({
        where: {
          shopId,
          OR: [
            { name: { contains: q, mode: "insensitive" } },
            { barcode: { contains: q, mode: "insensitive" } },
          ],
        },
        select: { id: true },
        take: 100,
      });
      const ids = matched.map((p) => p.id);
      where.OR = [
        ...(ids.length ? [{ productId: { in: ids } }] : []),
        { productName: { contains: q, mode: "insensitive" } },
      ];
    }

    const rows = await prisma.stockMove.findMany({
      where,
      orderBy: { createdAt: "desc" },
      take: limit,
      include: {
        product: { select: { id: true, name: true, barcode: true, stock: true } },
      },
    });

    const outQty = rows
      .filter((r) => r.direction === "out")
      .reduce((s, r) => s + r.qty, 0);
    const inQty = rows
      .filter((r) => r.direction === "in")
      .reduce((s, r) => s + r.qty, 0);

    const moves = rows.map((r) => ({
      id: r.id,
      productId: r.productId,
      productName: r.productName,
      barcode: r.product?.barcode ?? null,
      /** Live inventory count — negative = sold without enough IN */
      stockNow: r.product?.stock ?? null,
      qty: r.qty,
      direction: r.direction,
      reason: r.reason,
      orderId: r.orderId,
      note: r.note,
      createdAt: r.createdAt,
    }));

    return ok(res, {
      moves,
      summary: { outQty, inQty, netOutQty: outQty - inQty },
    });
  } catch (err) {
    console.error("stock-moves list", err);
    return fail(res, 500, "Could not load stock moves", "db_error");
  }
});

const createSchema = z.object({
  name: z.string().min(1),
  priceKs: z.number().int().nonnegative(),
  priceB2bKs: z.number().int().nonnegative().nullable().optional(),
  wholesaleMinQty: z.number().int().positive().nullable().optional(),
  compareAtKs: z.number().int().nonnegative().nullable().optional(),
  compareAtB2bKs: z.number().int().nonnegative().nullable().optional(),
  costKs: z.number().int().nonnegative().nullable().optional(),
  stock: z.number().int().nonnegative().optional(),
  sellWhenOutOfStock: z.boolean().optional(),
  stockCountStarted: z.boolean().optional(),
  lowStockAlertEnabled: z.boolean().optional(),
  lowStockThreshold: z.number().int().nonnegative().optional(),
  categoryId: z.string().min(1, "Category required"),
  /** Merchant sends null when no badge (clear / unset) — must not reject create. */
  badge: z.string().nullish(),
  imageUrl: z
    .string()
    .optional()
    .refine(
      (v) =>
        v == null ||
        v === "" ||
        (!v.startsWith("blob:") &&
          !v.startsWith("data:") &&
          !v.startsWith("file:")),
      "Product photo must be an uploaded https URL (not a browser blob)",
    ),
  imageUrls: z.array(z.string()).max(5).optional(),
  videoUrl: z.string().optional(),
  barcode: z.string().optional(),
  uom: z.string().optional(),
  purchaseUom: z.string().optional(),
  uomFactor: z.number().int().positive().optional(),
  templateId: z.string().optional(),
  attributes: z.record(z.string(), z.string()).optional(),
  foodInfo: z
    .object({
      enabled: z.boolean().optional(),
      kind: z.enum(["food", "custom"]).optional(),
      ingredientsEn: z.string().optional(),
      ingredientsMy: z.string().optional(),
      allergen: z.string().optional(),
      nutritionServing: z.string().optional(),
      nutritionEnergy: z.string().optional(),
      nutritionFat: z.string().optional(),
      nutritionSodium: z.string().optional(),
      storage: z.string().optional(),
      sections: z
        .array(
          z.object({
            title: z.string().optional(),
            body: z.string().optional(),
          }),
        )
        .optional(),
    })
    .nullable()
    .optional(),
  active: z.boolean().optional(),
  showOnWebsite: z.boolean().optional(),
  sellOnMarketplace: z.boolean().optional(),
  sellOnApp: z.boolean().optional(),
  sellOnOwnPage: z.boolean().optional(),
});

/**
 * GET /api/merchant/products
 * Inventory list for the signed-in shop.
 */
router.get("/products", async (req, res) => {
  try {
    const shopId = shopIdOrFail(req, res);
    if (!shopId) return;

    const q = String(req.query.q || "").trim();
    const activeOnly = req.query.active === "1" || req.query.active === "true";
    const lowStock = req.query.lowStock === "1" || req.query.lowStock === "true";

    const rows = await loadShopProducts(shopId, { q, activeOnly });
    const mapped = (rows || []).map(publicMerchantProduct);
    if (!lowStock) return ok(res, mapped);
    return ok(
      res,
      mapped.filter((p) => {
        if (p.lowStockAlertEnabled !== true) return false;
        const stock = Math.max(0, Math.floor(Number(p.stock) || 0));
        if (stock <= 0) return false;
        const threshold = Math.max(
          0,
          Math.floor(Number(p.lowStockThreshold) || 5),
        );
        return stock <= threshold;
      }),
    );
  } catch (err) {
    console.error("merchant products list", err);
    return fail(
      res,
      500,
      `Could not load products: ${dbErrorDetail(err)}`,
      "db_error",
    );
  }
});

/** GET /api/merchant/products/:id */
router.get("/products/:id", async (req, res) => {
  try {
    const shopId = shopIdOrFail(req, res);
    if (!shopId) return;

    const row = await loadShopProductById(shopId, req.params.id);
    if (!row) return fail(res, 404, "Product not found");
    return ok(res, publicMerchantProduct(row));
  } catch (err) {
    console.error("merchant product get", err);
    return fail(
      res,
      500,
      `Could not load product: ${dbErrorDetail(err)}`,
      "db_error",
    );
  }
});

/** POST /api/merchant/products — create SKU (owner only) */
router.post("/products", async (req, res) => {
  try {
    const shopId = shopIdOrFail(req, res);
    if (!shopId) return;
    if (!requireOwnerOrStaffPermission(req, res, "products")) return;

    const shop = await prisma.shop.findUnique({ where: { id: shopId } });
    if (!shop) return fail(res, 404, "Shop not found");
    if (shop.status === "pending" || shop.status === "rejected" || shop.status === "suspended") {
      return fail(res, 403, "Shop cannot create products in this status");
    }

    const parsed = createSchema.safeParse(req.body);
    if (!parsed.success) {
      const first = parsed.error.issues[0];
      const detail = first?.message
        ? `${first.path.join(".") || "body"}: ${first.message}`
        : "Invalid product";
      return fail(res, 400, detail, "invalid_product");
    }

    const data = productWriteData(parsed.data);
    if (!data.name) return fail(res, 400, "Name required");
    const categoryId = String(data.categoryId || "").trim();
    if (!categoryId) {
      return fail(res, 400, "Category required", "category_required");
    }
    if (data.priceB2bKs != null && data.priceB2bKs > 0) {
      const minQty = data.wholesaleMinQty;
      if (minQty == null || minQty < 2) {
        return fail(
          res,
          400,
          "Set min qty for wholesale (at least 2)",
          "wholesale_min_qty",
        );
      }
    }

    let badge = null;
    if (data.badge) {
      const resolved = await resolveProductBadgeName(data.badge, {
        allowInactive: true,
      });
      if (resolved === undefined) {
        return fail(
          res,
          400,
          "Pick a badge from the Admin list (or leave empty)",
          "invalid_badge",
        );
      }
      badge = resolved;
    }

    const published = data.active !== false;
    const catalogOnly = await shopIsCatalogOnly(shopId);
    let sellOnMarketplace =
      !catalogOnly && published && data.sellOnMarketplace === true;
    let sellOnApp = !catalogOnly && published && data.sellOnApp === true;
    /** Marketplace tile = mall + QR App (keep flags paired). */
    const onQr = sellOnMarketplace || sellOnApp;
    sellOnMarketplace = onQr;
    sellOnApp = onQr;
    if (sellOnMarketplace) {
      const settings = await prisma.platformSettings.findUnique({
        where: { id: "default" },
      });
      if (settings && settings.submissions === false) {
        return fail(
          res,
          403,
          "Mall submissions are paused by platform admin",
          "submissions_off",
        );
      }
    }

    const createPayload = {
      shopId,
      name: data.name,
      priceKs: data.priceKs ?? 0,
      priceB2bKs: data.priceB2bKs ?? null,
      wholesaleMinQty: data.wholesaleMinQty ?? null,
      compareAtKs: data.compareAtKs ?? null,
      compareAtB2bKs: data.compareAtB2bKs ?? null,
      costKs: data.costKs ?? null,
      stock: data.stock ?? 0,
      sellWhenOutOfStock: data.sellWhenOutOfStock === true,
      stockCountStarted: data.stockCountStarted === true,
      categoryId,
      badge,
      imageUrl: data.imageUrl ?? null,
      galleryJson: "[]",
      videoUrl: null,
      barcode: data.barcode ?? null,
      uom: data.uom ?? "piece",
      purchaseUom: data.purchaseUom ?? "piece",
      uomFactor: data.uomFactor ?? 1,
      templateId: data.templateId ?? null,
      attributesJson:
        data.attributesJson ??
        (parsed.data.attributes
          ? JSON.stringify(parsed.data.attributes)
          : "{}"),
      foodInfoJson: data.foodInfoJson ?? "{}",
      active: published,
      /** Published → shop website; mall/app only when those flags are on. */
      sellOnOwnPage: published,
      sellOnMarketplace,
      sellOnApp,
      showOnWebsite: published || sellOnMarketplace || sellOnApp,
    };
    applyProductMediaWrite(null, parsed.data, createPayload);

    let row;
    try {
      await ensureProductFoodInfoColumn().catch(() => {});
      await ensureSellWhenOutOfStockColumn().catch(() => {});
      await ensureStockCountStartedColumn().catch(() => {});
      row = await prisma.product.create({ data: createPayload });
    } catch (createErr) {
      const msg = String(createErr?.message || createErr || "");
      const unknownCol =
        createErr?.code === "P2022" ||
        /unknown column/i.test(msg) ||
        /foodInfoJson|sellWhenOutOfStock|stockCountStarted|galleryJson|videoUrl/i.test(msg);
      if (!unknownCol) throw createErr;
      const {
        foodInfoJson: _dropFood,
        sellWhenOutOfStock: _dropOos,
        stockCountStarted: _dropCount,
        galleryJson: _dropGallery,
        videoUrl: _dropVideo,
        ...withoutOptional
      } = createPayload;
      row = await prisma.product.create({ data: withoutOptional });
    }
    notifyBuyersProductBadge(row, {
      previousBadge: null,
      previousSellOnApp: false,
    });
    void import("../lib/shop-activity.js")
      .then(({ logShopActivity }) =>
        logShopActivity({
          type: "product_created",
          shopId,
          shopName: shop.name,
          title: `Product · ${row.name}`,
          detail: `${row.priceKs ?? 0} Ks · stock ${row.stock ?? 0}`,
          actorName: req.user?.name || shop.name,
          actorEmail: req.user?.email || shop.email || "",
          meta: { productId: row.id },
        }),
      )
      .catch(() => {});
    return ok(res.status(201), publicMerchantProduct(row));
  } catch (err) {
    console.error("merchant product create", err);
    return fail(res, 500, "Could not create product", "db_error");
  }
});

/** PUT /api/merchant/products/:id — full/partial update */
router.put("/products/:id", async (req, res) => {
  try {
    const shopId = shopIdOrFail(req, res);
    if (!shopId) return;
    if (!requireOwnerOrStaffPermission(req, res, "products", "promotions")) return;
    if (req.user?.role === "staff" && !staffHas(req, "products")) {
      const keys = Object.keys(req.body || {}).filter((k) => k !== "id");
      if (!keys.length || !keys.every((k) => k === "promotion" || k === "attributes")) {
        return fail(res, 403, "Staff access denied", "staff_forbidden");
      }
    }

    const existing = await loadShopProductById(shopId, req.params.id);
    if (!existing) return fail(res, 404, "Product not found");

    const data = productWriteData(req.body, { partial: true });
    applyProductMediaWrite(existing, req.body, data);
    if (Object.keys(data).length === 0) {
      return ok(res, publicMerchantProduct(existing));
    }

    if (data.badge !== undefined) {
      if (!data.badge) {
        data.badge = null;
      } else {
        const resolved = await resolveProductBadgeName(data.badge, {
          allowInactive: true,
        });
        if (resolved === undefined) {
          return fail(
            res,
            400,
            "Pick a badge from the Admin list (or leave empty)",
            "invalid_badge",
          );
        }
        data.badge = resolved;
      }
    }

    const nextWs =
      data.priceB2bKs !== undefined ? data.priceB2bKs : existing.priceB2bKs;
    const nextMin =
      data.wholesaleMinQty !== undefined
        ? data.wholesaleMinQty
        : existing.wholesaleMinQty;
    if (nextWs != null && Number(nextWs) > 0) {
      if (nextMin == null || Number(nextMin) < 2) {
        return fail(
          res,
          400,
          "Set min qty for wholesale (at least 2)",
          "wholesale_min_qty",
        );
      }
    }

    const nextActive =
      typeof data.active === "boolean" ? data.active : existing.active;
    const nextCategory =
      data.categoryId !== undefined
        ? String(data.categoryId || "").trim()
        : String(existing.categoryId || "").trim();
    if (nextActive && !nextCategory) {
      return fail(
        res,
        400,
        "Category required to publish this product",
        "category_required",
      );
    }
    if (data.categoryId !== undefined) {
      data.categoryId = nextCategory || null;
    }
    const wantMall =
      nextActive &&
      (data.sellOnMarketplace === true ||
        (data.sellOnMarketplace === undefined && existing.sellOnMarketplace));
    if (wantMall && data.sellOnMarketplace !== false) {
      const settings = await prisma.platformSettings.findUnique({
        where: { id: "default" },
      });
      if (settings && settings.submissions === false && data.sellOnMarketplace === true) {
        return fail(
          res,
          403,
          "Mall submissions are paused by platform admin",
          "submissions_off",
        );
      }
    }
    if (!nextActive) {
      data.active = false;
      data.sellOnOwnPage = false;
      data.sellOnMarketplace = false;
      data.sellOnApp = false;
      data.showOnWebsite = false;
    } else {
      data.sellOnOwnPage = true;
      if (data.sellOnMarketplace === true || data.sellOnApp === true) {
        data.showOnWebsite = true;
      } else if (data.showOnWebsite == null) {
        data.showOnWebsite = true;
      }
      /** Catalog only shops cannot list on Marketplace or App. */
      if (await shopIsCatalogOnly(shopId)) {
        data.sellOnMarketplace = false;
        data.sellOnApp = false;
      } else if (
        typeof data.sellOnMarketplace === "boolean" ||
        typeof data.sellOnApp === "boolean"
      ) {
        const onQr = data.sellOnMarketplace === true || data.sellOnApp === true;
        data.sellOnMarketplace = onQr;
        data.sellOnApp = onQr;
      } else {
        /**
         * Channel flags omitted (e.g. foodInfo-only style body) — keep DB values.
         * Do not invent sellOnMarketplace: false.
         */
        delete data.sellOnMarketplace;
        delete data.sellOnApp;
      }
    }

    const row = await updateShopProduct(existing.id, data);
    try {
      await applyProductStockLedger({ shopId, existing, row });
    } catch (e) {
      console.warn("product stock ledger", e);
    }
    await syncFamilyProductMedia(shopId, existing, req.body);
    const badgeChanged =
      data.badge !== undefined ||
      data.sellOnApp === true ||
      (existing.sellOnApp !== true && row.sellOnApp === true);
    if (badgeChanged) {
      notifyBuyersProductBadge(row, {
        previousBadge: existing.badge,
        previousSellOnApp: existing.sellOnApp === true,
      });
    }
    return ok(res, publicMerchantProduct(row));
  } catch (err) {
    console.error("merchant product update", err);
    return fail(res, 500, "Could not update product", "db_error", {
      prismaCode: err?.code || null,
      detail: String(err?.message || err).slice(0, 400),
      meta: err?.meta || null,
    });
  }
});

/**
 * PATCH /api/merchant/products/:id/stock
 * Adjust stock: { set } or { delta } (staff may adjust).
 */
router.patch("/products/:id/stock", requireStaffPermission("inventory"), async (req, res) => {
  try {
    const shopId = shopIdOrFail(req, res);
    if (!shopId) return;

    const existing = await loadShopProductById(shopId, req.params.id);
    if (!existing) return fail(res, 404, "Product not found");

    const prev = existing.stock;
    let next = prev;
    if (req.body.set != null) {
      /** Allow negative counts — sold without prior stock-in */
      next = Math.floor(Number(req.body.set));
    } else if (req.body.delta != null) {
      next = prev + Math.floor(Number(req.body.delta));
    } else {
      return fail(res, 400, "Provide set or delta");
    }
    if (!Number.isFinite(next)) {
      return fail(res, 400, "Invalid stock value");
    }

    const row = await updateShopProduct(existing.id, { stock: next });
    try {
      /** Counting Off: still change the number, skip In / Out. Missing flag keeps old ledger writes. */
      const countingKnown =
        existing.stockCountStarted !== undefined &&
        existing.stockCountStarted !== null;
      if (!countingKnown || stockCountStartedOf(existing)) {
        await recordStockAdjustMove({
          shopId,
          product: row,
          prevStock: prev,
          nextStock: next,
        });
      }
    } catch (e) {
      console.warn("stock adjust move", e);
    }
    return ok(res, publicMerchantProduct(row));
  } catch (err) {
    console.error("merchant product stock", err);
    return fail(res, 500, "Could not update stock", "db_error", {
      prismaCode: err?.code || null,
      detail: String(err?.message || err).slice(0, 400),
      meta: err?.meta || null,
    });
  }
});

/** DELETE /api/merchant/products/:id — soft-deactivate (owner) */
router.delete("/products/:id", async (req, res) => {
  try {
    const shopId = shopIdOrFail(req, res);
    if (!shopId) return;
    if (!requireOwnerOrStaffPermission(req, res, "products")) return;

    const existing = await loadShopProductById(shopId, req.params.id);
    if (!existing) return fail(res, 404, "Product not found");

    const hard = req.query.hard === "1" || req.query.hard === "true";
    if (hard) {
      /** Detach order lines first — FK has no onDelete and blocks hard delete. */
      await prisma.orderLine.updateMany({
        where: { productId: existing.id },
        data: { productId: null },
      });
      /** PriceListItem cascades on product delete; explicit clear is safer if FK missing. */
      try {
        await prisma.priceListItem.deleteMany({
          where: { productId: existing.id },
        });
      } catch {
        /* schema may lag */
      }
      await prisma.product.delete({ where: { id: existing.id } });
      return ok(res, { id: existing.id, deleted: true });
    }

    /** Soft-delete: drop orphan list lines so they no longer gate wholesale. */
    try {
      const { purgeOrphanPriceListItems } = await import(
        "../lib/price-list.js"
      );
      await purgeOrphanPriceListItems(shopId, existing.id);
    } catch {
      try {
        await prisma.priceListItem.deleteMany({
          where: { productId: existing.id },
        });
      } catch {
        /* ignore */
      }
    }

    const row = await updateShopProduct(existing.id, {
      active: false,
      showOnWebsite: false,
      sellOnOwnPage: false,
      sellOnMarketplace: false,
      sellOnApp: false,
    });
    return ok(res, publicMerchantProduct(row));
  } catch (err) {
    console.error("merchant product delete", err);
    return fail(res, 500, "Could not delete product", "db_error");
  }
});

export default router;
