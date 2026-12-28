import { Router } from "express";
import { z } from "zod";
import { prisma } from "../lib/prisma.js";
import {
  ok,
  fail,
  failInsufficientStock,
  insufficientStockMessage,
} from "../lib/response.js";
import {
  requireAuth,
  requireGuest,
  requireRole,
  requireUserOrGuest,
} from "../middlewares/auth.middleware.js";
import { normalizePhone } from "../lib/phone.js";
import { resolvePricingContext } from "../lib/pricing-context.js";
import { resolveDeliveryOptions } from "../lib/delivery-fee.js";
import { townshipLabel } from "../lib/township.js";
import {
  payableQty,
  readPromotionFromAttributes,
} from "../lib/product-promotion.js";
import {
  sellChannelWhere,
  sellWhenOutOfStockOf,
} from "../lib/merchant-product.js";
import {
  ensureOrderLinePriceMetaColumns,
  ensureOrderMerchantLastReadColumn,
  ensureWholesaleMinQtyColumn,
} from "../lib/ensure-schema.js";
import {
  loadShopPriceListState,
  resolveUnitPriceWithPriceList,
} from "../lib/price-list.js";
import { publishOrderEvent } from "../lib/realtime.js";
import { assertStaffPermission } from "../lib/staff-access.js";
import { notifyShopNewOrder } from "../lib/merchant-notify.js";
import {
  notifyBuyerOrderConfirmed,
  notifyBuyerOrderPlaced,
} from "../lib/buyer-notify.js";
import { allocateOrderCode, looksLikeOrderCode } from "../lib/order-code.js";
import {
  normalizeOrderStage,
  shouldStockOutForStage,
  withNormalizedStage,
} from "../lib/order-stage.js";
import {
  recordOrderStageEvent,
  withStageEvents,
} from "../lib/order-stage-events.js";

/** Parse `STOCK:productId|name|available` (or legacy `STOCK:name|available`). */
function respondStockError(res, errMessage) {
  const payload = String(errMessage || "").slice(6);
  const parts = payload.split("|");
  if (parts.length >= 3) {
    const productId = parts[0].trim();
    const available = Math.max(
      0,
      Math.floor(Number(parts[parts.length - 1]) || 0),
    );
    const name = parts.slice(1, -1).join("|").trim() || "item";
    return failInsufficientStock(res, name, available, productId);
  }
  const pipe = payload.lastIndexOf("|");
  const name = (pipe >= 0 ? payload.slice(0, pipe) : payload).trim() || "item";
  const available =
    pipe >= 0 ? Math.max(0, Math.floor(Number(payload.slice(pipe + 1)) || 0)) : 0;
  return failInsufficientStock(res, name, available);
}

function respondOrderError(res, error) {
  if (error?.code === "insufficient_stock") {
    const available = error.details?.available;
    const name = error.details?.productName || error.message;
    const productId = error.details?.productId;
    if (available != null || error.details?.productName) {
      return failInsufficientStock(res, name, available ?? 0, productId);
    }
  }
  return fail(res, error.status || 400, error.message, error.code, error.details);
}

/**
 * Catalog / Marketplace / App must match Merchant Sell On toggles at checkout too
 * (not only when listing). POS / shop website use published inventory only.
 */
function sellWhereForCheckout({ clientSurface, source } = {}) {
  const src = String(source || "");
  const surface = String(clientSurface || "");
  if (src === "pos" || surface === "instore") {
    return { active: true };
  }
  if (src === "shop_view" || surface === "qr") {
    return sellChannelWhere("own");
  }
  if (surface === "app") {
    return sellChannelWhere("app");
  }
  return sellChannelWhere("marketplace");
}

const router = Router();

const WRITABLE_STAGES = new Set([
  "request",
  "approved",
  "out_for_delivery",
  "ready_pickup",
  "completed",
  "cancelled",
  /** legacy aliases accepted from older clients */
  "delivery",
  "pickup",
  "invoiced",
]);

function expandStageFilter(stage) {
  const s = String(stage || "").trim();
  if (!s) return null;
  if (s === "out_for_delivery") return { in: ["out_for_delivery", "delivery", "invoiced"] };
  if (s === "ready_pickup") return { in: ["ready_pickup", "pickup"] };
  if (s === "approved") return "approved";
  if (s === "request") return "request";
  if (s === "completed") return "completed";
  if (s === "cancelled") return "cancelled";
  return s;
}

const lineSchema = z.object({
  productId: z.string().optional(),
  productName: z.string().min(1).optional(),
  qty: z.number().int().positive(),
  /** Optional — server prices from Product when productId set */
  unitKs: z.number().int().nonnegative().optional(),
  /** Per-line channel; falls back to package `channel` when omitted. */
  channel: z.enum(["b2c", "b2b"]).optional(),
});

const placeSchema = z.object({
  shopId: z.string().min(1),
  buyerName: z.string().min(1),
  buyerPhone: z.string().min(6).optional(),
  address: z.string().optional(),
  channel: z.enum(["b2c", "b2b"]).default("b2c"),
  fulfillment: z.enum(["delivery", "pickup", "express"]),
  payment: z.string().min(2).max(24),
  /** Required for wallet methods (kpay, uabpay, …) — absolute or /uploads/… */
  paymentSlipUrl: z.string().min(8).max(2048).optional().nullable(),
  /** Optional note from buyer (QR App delivery notes). */
  buyerNote: z.string().max(1000).optional().nullable(),
  /** Soft preferred day YYYY-MM-DD (not an SLA). Empty → ignored. */
  preferredDeliveryDate: z.string().max(10).optional().nullable(),
  lines: z.array(lineSchema).min(1),
  deliveryFeeKs: z.number().int().nonnegative().optional(),
  townshipId: z.string().optional(),
  townshipName: z.string().optional(),
  source: z.enum(["marketplace", "pos", "shop_view", "qr_guest"]).optional(),
  /** website | app | qr | instore — where the buyer placed the order */
  clientSurface: z.enum(["website", "app", "qr", "instore"]).optional(),
});

const WALLET_PAYMENTS = new Set(["kpay", "uabpay", "ayapay", "cbpay", "mmqr"]);

function isWalletPayment(id) {
  return WALLET_PAYMENTS.has(String(id || "").toLowerCase());
}

const packageSchema = placeSchema.omit({ buyerName: true, buyerPhone: true }).extend({
  buyerName: z.string().min(1).optional(),
});

const checkoutSchema = z.object({
  buyerName: z.string().min(1).optional(),
  packages: z.array(packageSchema).min(1),
});

async function assertChannelAllowed(
  shopId,
  phone,
  channel,
  { requirePhoneB2bGate = false, allowQtyWholesale = false } = {},
) {
  const ctx = await resolvePricingContext(shopId, phone);
  if (!ctx) return { ok: false, message: "Shop not found" };
  if (ctx.portfolioOnly || !ctx.canOrder) {
    return {
      ok: false,
      message: "This shop is portfolio-only — ordering is disabled",
    };
  }
  if (channel === "b2c" && !ctx.shopOffersB2c) {
    return { ok: false, message: "B2C is not open for this shop" };
  }
  if (channel === "b2b") {
    /**
     * Price lists On: wholesale only for attached list customers (list SKUs).
     * Qty unlock / legacy b2bAllowed must not bypass this.
     */
    if (ctx.priceListsEnabled) {
      if (ctx.priceListId) {
        return { ok: true, ctx };
      }
      if (ctx.priceListsPublicWholesale) {
        return { ok: true, ctx };
      }
      return {
        ok: false,
        message: "Wholesale is only for price-list customers",
        code: "wholesale_unavailable",
      };
    }
    /** Qty ≥ wholesaleMinQty unlocks wholesale without shop B2B listing / phone gate. */
    if (allowQtyWholesale) {
      return { ok: true, ctx };
    }
    if (!ctx.shopOffersB2b) {
      return { ok: false, message: "B2B is not open for this shop" };
    }
    if (requirePhoneB2bGate && !ctx.b2bEnabled) {
      return {
        ok: false,
        message: "This phone is not open for B2B at this shop",
      };
    }
  }
  return { ok: true, ctx };
}

async function resolveLines(
  shopId,
  channel,
  rawLines,
  sellWhere = { active: true },
  phone = null,
) {
  try {
    await ensureWholesaleMinQtyColumn();
  } catch {
    /* logged in ensure-schema */
  }
  try {
    await ensureOrderLinePriceMetaColumns();
  } catch {
    /* logged in ensure-schema */
  }
  const priceListState = await loadShopPriceListState(shopId, phone);
  const priced = [];
  for (const line of rawLines) {
    const qty = line.qty;
    const lineChannel =
      line.channel === "b2b" || line.channel === "b2c" ? line.channel : channel;
    if (line.productId) {
      const product = await prisma.product.findFirst({
        where: {
          id: line.productId,
          shopId,
          ...sellWhere,
        },
      });
      if (!product) {
        return {
          error: {
            status: 400,
            message: `Product not available for this channel: ${line.productId}`,
          },
        };
      }
      if (!sellWhenOutOfStockOf(product) && product.stock < qty) {
        const available = Math.max(0, Math.floor(Number(product.stock) || 0));
        return {
          error: {
            status: 400,
            message: insufficientStockMessage(product.name, available),
            code: "insufficient_stock",
            details: {
              productId: product.id,
              productName: product.name,
              available,
            },
          },
        };
      }
      const resolved = resolveUnitPriceWithPriceList(
        product,
        qty,
        lineChannel,
        priceListState,
      );
      if (resolved.unitKs == null) {
        return {
          error: {
            status: 400,
            message: `No price for ${product.name}`,
          },
        };
      }
      /**
       * Price lists On: B2B must come from a list line, or shared when
       * priceListsPublicWholesale is On for normal (non-list) buyers.
       */
      if (lineChannel === "b2b" && priceListState.enabled) {
        const okList = resolved.priceSource === "price_list";
        const okShared =
          priceListState.publicWholesale &&
          !priceListState.viewerListId &&
          resolved.priceSource === "shared";
        if (resolved.channel !== "b2b" || (!okList && !okShared)) {
          return {
            error: {
              status: 403,
              message: `Wholesale is unavailable for ${product.name} on your account`,
              code: "wholesale_unavailable",
            },
          };
        }
      }
      let attrs = {};
      if (typeof product.attributesJson === "string") {
        try {
          const o = JSON.parse(product.attributesJson || "{}");
          attrs = o && typeof o === "object" && !Array.isArray(o) ? o : {};
        } catch {
          attrs = {};
        }
      }
      const promo = readPromotionFromAttributes(attrs);
      const payQty = payableQty(qty, promo, resolved.channel);
      priced.push({
        productId: product.id,
        productName: product.name,
        qty,
        unitKs: resolved.unitKs,
        lineTotalKs: resolved.unitKs * payQty,
        channel: resolved.channel,
        byQty: Boolean(resolved.byQty),
        priceSource: resolved.priceSource || "none",
        priceListId: resolved.priceListId || null,
      });
    } else {
      if (line.unitKs == null || !line.productName) {
        return {
          error: {
            status: 400,
            message: "productId or (productName + unitKs) required per line",
          },
        };
      }
      priced.push({
        productId: null,
        productName: line.productName,
        qty,
        unitKs: line.unitKs,
        lineTotalKs: line.unitKs * qty,
        channel: lineChannel === "b2b" ? "b2b" : "b2c",
        byQty: false,
        priceSource: "none",
        priceListId: null,
      });
    }
  }
  return { lines: priced };
}

/** Map request + source → website | app | qr | instore */
function resolveClientSurface(req, source, bodySurface) {
  if (source === "pos") return "instore";
  if (source === "qr_guest") return "qr";
  if (
    bodySurface === "website" ||
    bodySurface === "app" ||
    bodySurface === "qr" ||
    bodySurface === "instore"
  ) {
    return bodySurface;
  }
  const h = String(req?.headers?.["x-qr-client"] || "").toLowerCase();
  if (h === "app" || h === "android" || h === "ios") return "app";
  if (h === "qr") return "qr";
  if (h === "web" || h === "website") return "website";
  if (source === "shop_view") return "website";
  return "website";
}

async function createOrderPayload(
  b,
  {
    buyerId,
    buyerPhone,
    source,
    requirePhoneB2bGate = false,
    clientSurface,
    profileAddress,
    profileTownshipId,
  },
) {
  const phone = normalizePhone(buyerPhone);
  const shop = await prisma.shop.findUnique({ where: { id: b.shopId } });
  if (!shop || shop.status !== "approved") {
    return { error: { status: 400, message: "Shop is not available for orders" } };
  }

  const isPos =
    String(source || "") === "pos" || String(clientSurface || "") === "instore";
  /**
   * Account Off → no public buy (mall / app / shop website).
   * POS / in-store still allowed.
   */
  if (!isPos && shop.websitePublished === false) {
    return {
      error: {
        status: 403,
        message: "This shop is closed — ordering is disabled",
      },
    };
  }

  const sellWhere = sellWhereForCheckout({ clientSurface, source });
  const pricedEarly = await resolveLines(
    b.shopId,
    b.channel,
    b.lines,
    sellWhere,
    phone,
  );
  if (pricedEarly.error) return { error: pricedEarly.error };
  const usedQtyWholesale = pricedEarly.lines.some((l) => l.byQty);
  const effectiveChannel = pricedEarly.lines.some((l) => l.channel === "b2b")
    ? "b2b"
    : "b2c";

  const channelCheck = await assertChannelAllowed(
    b.shopId,
    phone,
    effectiveChannel,
    {
      requirePhoneB2bGate,
      allowQtyWholesale: usedQtyWholesale,
    },
  );
  if (!channelCheck.ok) {
    return { error: { status: 403, message: channelCheck.message } };
  }

  const { isPlatformPaymentActive } = await import("../lib/platform-payments.js");
  /**
   * Pay at store (`cash`) is pickup-only.
   * If pickup + COD and the shop has Pay at store On, store as `cash`.
   */
  if (b.fulfillment === "pickup" && b.payment === "cod") {
    const cashOn =
      (await isPlatformPaymentActive("cash")) &&
      (await prisma.shopPaymentMethod.findFirst({
        where: { shopId: b.shopId, method: "cash", enabled: true },
      }));
    if (cashOn) b.payment = "cash";
  }
  if (b.payment === "cash" && b.fulfillment !== "pickup") {
    return {
      error: {
        status: 400,
        message: "Pay at store is only available for pickup orders",
      },
    };
  }
  if (!(await isPlatformPaymentActive(b.payment))) {
    return {
      error: { status: 400, message: `Payment ${b.payment} is not available` },
    };
  }
  const paymentOk = await prisma.shopPaymentMethod.findFirst({
    where: { shopId: b.shopId, method: b.payment, enabled: true },
  });
  // COD is always allowed if no payment rows configured yet
  const anyPayments = await prisma.shopPaymentMethod.count({
    where: { shopId: b.shopId },
  });
  /** POS / pickup cash still needs the method On once the shop has payment rows. */
  if (anyPayments > 0 && !paymentOk) {
    return {
      error: { status: 400, message: `Payment ${b.payment} is not enabled` },
    };
  }

  const payId = String(b.payment || "").toLowerCase();
  const slipUrl = String(b.paymentSlipUrl || "").trim() || null;
  if (isWalletPayment(payId) && !slipUrl) {
    return {
      error: {
        status: 400,
        message: "Upload a payment slip for this wallet method",
      },
    };
  }
  const paymentSlipUrl = isWalletPayment(payId) ? slipUrl : null;
  const buyerNote = String(b.buyerNote || "").trim().slice(0, 1000) || null;
  const preferredRaw = String(b.preferredDeliveryDate || "").trim();
  const preferredDeliveryDate = /^\d{4}-\d{2}-\d{2}$/.test(preferredRaw)
    ? preferredRaw
    : null;

  const profileAddressLine = String(profileAddress || "").trim();
  const profileTownship = String(profileTownshipId || "").trim() || null;

  let deliveryFeeKs = b.deliveryFeeKs ?? 0;
  let townshipId = b.townshipId ?? null;
  let townshipName = b.townshipName ?? null;
  let address = (b.address ?? "").trim();

  if (b.fulfillment === "delivery" || b.fulfillment === "express") {
    // Prefer cart township; else buyer's profile / default address township
    if (!townshipId && profileTownship) townshipId = profileTownship;
    if (!townshipId) {
      return {
        error: {
          status: 400,
          message:
            b.fulfillment === "express"
              ? "Express needs your township — update checkout location"
              : "Delivery needs your profile township — update Account → Addresses",
        },
      };
    }
    const township = await prisma.township.findUnique({ where: { id: townshipId } });
    if (!township?.active) {
      return { error: { status: 400, message: "Township is not published" } };
    }
    townshipName = townshipName || townshipLabel(township);
    const opts = await resolveDeliveryOptions(b.shopId, townshipId);
    if (b.fulfillment === "delivery") {
      if (!opts.canDelivery) {
        return {
          error: {
            status: 400,
            message: opts.contactShop
              ? "This township is outside the shop’s delivery zones — message the shop or choose pickup"
              : "This shop does not deliver to your area",
          },
        };
      }
      /** Server-authoritative — never trust client deliveryFeeKs. */
      deliveryFeeKs = opts.deliveryFeeKs ?? 0;
    } else {
      if (!opts.canExpress) {
        return {
          error: {
            status: 400,
            message: "Express is not available for this location",
          },
        };
      }
      /** Server-authoritative — never trust client deliveryFeeKs. */
      deliveryFeeKs = opts.expressFeeKs ?? 0;
    }
    if (!address) address = profileAddressLine;
  } else if (b.fulfillment === "pickup") {
    // Pickup: free, same-state only. Keep township for gate; stamp shop location on address.
    deliveryFeeKs = 0;
    if (!townshipId && profileTownship) townshipId = profileTownship;
    if (!townshipId) {
      return {
        error: {
          status: 400,
          message: "Pickup needs your township — update checkout location",
        },
      };
    }
    const township = await prisma.township.findUnique({ where: { id: townshipId } });
    if (!township?.active) {
      return { error: { status: 400, message: "Township is not published" } };
    }
    townshipName = townshipName || townshipLabel(township);
    const opts = await resolveDeliveryOptions(b.shopId, townshipId);
    if (!opts.canPickup) {
      return {
        error: {
          status: 400,
          message:
            opts.sameState === false
              ? "Pickup is only available in the shop’s state — choose delivery or express"
              : "Pickup is not available for this location",
        },
      };
    }
    const shopRow = await prisma.shop.findUnique({
      where: { id: b.shopId },
      select: { name: true, location: true, township: true },
    });
    const shopLine = [shopRow?.location, shopRow?.township]
      .map((x) => String(x || "").trim())
      .filter(Boolean)
      .join(", ");
    address =
      shopLine ||
      (shopRow?.name ? `Pickup at ${shopRow.name}` : null) ||
      "Pickup at shop";
  }

  const priced = pricedEarly;

  const subtotalKs = priced.lines.reduce((s, l) => s + l.lineTotalKs, 0);
  const totalKs = subtotalKs + deliveryFeeKs;

  const order = await prisma.$transaction(async (tx) => {
    for (const line of priced.lines) {
      if (!line.productId) continue;
      let row;
      try {
        row = await tx.product.findUnique({
          where: { id: line.productId },
          select: { name: true, stock: true, sellWhenOutOfStock: true },
        });
      } catch {
        /** Column missing before ensure-schema — treat as no sell-OOS. */
        row = await tx.product.findUnique({
          where: { id: line.productId },
          select: { name: true, stock: true },
        });
      }
      const allowOos = sellWhenOutOfStockOf(row);
      if (allowOos) {
        await tx.product.update({
          where: { id: line.productId },
          data: { stock: { decrement: line.qty } },
        });
        continue;
      }
      const updated = await tx.product.updateMany({
        where: { id: line.productId, stock: { gte: line.qty } },
        data: { stock: { decrement: line.qty } },
      });
      if (updated.count !== 1) {
        const name = row?.name || line.productName;
        const available = Math.max(0, Math.floor(Number(row?.stock) || 0));
        throw new Error(`STOCK:${line.productId}|${name}|${available}`);
      }
    }
    const code = await allocateOrderCode(tx, b.fulfillment);
    return tx.order.create({
      data: {
        code,
        shopId: b.shopId,
        buyerId,
        buyerName: b.buyerName.trim(),
        buyerPhone: phone,
        address,
        buyerNote,
        preferredDeliveryDate,
        channel: effectiveChannel,
        fulfillment: b.fulfillment,
        payment: b.payment,
        paymentSlipUrl,
        source: source ?? "marketplace",
        clientSurface: clientSurface ?? "website",
        stage: "request",
        townshipId,
        townshipName,
        deliveryFeeKs,
        subtotalKs,
        totalKs,
        lines: {
          create: priced.lines.map((l) => ({
            productId: l.productId,
            productName: l.productName,
            qty: l.qty,
            unitKs: l.unitKs,
            lineTotalKs: l.lineTotalKs,
            lineChannel: l.channel === "b2b" ? "b2b" : "b2c",
            priceSource: l.priceSource || null,
            priceListId: l.priceListId || null,
          })),
        },
      },
      include: { lines: true, shop: { select: { id: true, name: true } } },
    });
  });

  /**
   * Stock was reserved (decremented) in the transaction above.
   * Log the OUT move now so Inventory / Stock moves match Product.stock
   * without waiting for ready/complete (those stages must not decrement again).
   */
  try {
    const { recordOrderStockOut } = await import("../lib/stock-moves.js");
    await recordOrderStockOut(order, { adjustStock: false });
  } catch (e) {
    console.warn("order create stock move", e);
  }

  void recordOrderStageEvent({
    orderId: order.id,
    stage: order.stage || "request",
    actorType: "buyer",
    at: order.createdAt instanceof Date ? order.createdAt : new Date(),
  });

  publishOrderEvent(order, "created");
  notifyShopNewOrder(order);
  notifyBuyerOrderPlaced({
    buyerId: order.buyerId,
    buyerPhone: order.buyerPhone,
    orderId: order.id,
    orderCode: order.code,
    shopName: order.shop?.name,
  });
  void import("../lib/shop-activity.js")
    .then(({ logShopActivity }) =>
      logShopActivity({
        type: "order_received",
        shopId: order.shopId,
        shopName: order.shop?.name || null,
        title: `Order · ${order.code || order.id.slice(0, 8)}`,
        detail: `${order.buyerName || "Buyer"} · ${order.totalKs ?? 0} Ks · ${order.source || "marketplace"}`,
        actorName: order.buyerName || "Buyer",
        actorEmail: "",
        meta: { orderId: order.id, code: order.code || null },
      }),
    )
    .catch(() => {});
  return { order };
}

function canViewOrder(req, order) {
  if (req.authKind === "guest") {
    return (
      order.shopId === req.guest.shopId &&
      order.buyerPhone === normalizePhone(req.guest.phone) &&
      !order.buyerId
    );
  }
  const role = req.user.role;
  if (role === "buyer") return order.buyerId === req.user.sub;
  if (role === "merchant" || role === "staff") {
    return order.shopId === req.user.shopId;
  }
  if (role === "admin" || role === "super_admin") return true;
  return false;
}

/**
 * POST /api/checkout — Marketplace multi-shop cart
 * One Order per package (shop). Server prices + stock.
 */
router.post("/checkout", requireAuth, async (req, res) => {
  try {
    const parsed = checkoutSchema.safeParse(req.body);
    if (!parsed.success) return fail(res, 400, "Invalid checkout payload");

    let buyerId = null;
    let buyerPhone = null;
    let defaultAddress = null;
    let defaultTownshipId = null;
    let defaultName = parsed.data.buyerName;

    if (req.user.role === "buyer") {
      const user = await prisma.user.findUnique({
        where: { id: req.user.sub },
        include: { addresses: { orderBy: [{ isDefault: "desc" }, { createdAt: "asc" }] } },
      });
      if (!user) return fail(res, 404, "User not found");
      buyerId = user.id;
      buyerPhone = user.phone;
      const defAddr = user.addresses.find((a) => a.isDefault) ?? user.addresses[0];
      defaultAddress = defAddr?.location || user.address || null;
      defaultTownshipId = defAddr?.townshipId || user.townshipId || null;
      defaultName = defaultName || user.name;
    }
    if (!buyerPhone) return fail(res, 400, "Buyer phone required — sign in as buyer");
    if (!defaultName) return fail(res, 400, "buyerName required");

    const created = [];
    for (const pkg of parsed.data.packages) {
      const src = pkg.source ?? "marketplace";
      try {
        const result = await createOrderPayload(
          {
            ...pkg,
            buyerName: pkg.buyerName || defaultName,
            address: pkg.address || defaultAddress || "",
            townshipId: pkg.townshipId || defaultTownshipId || undefined,
          },
          {
            buyerId,
            buyerPhone,
            source: src,
            clientSurface: resolveClientSurface(req, src, pkg.clientSurface),
            profileAddress: defaultAddress,
            profileTownshipId: defaultTownshipId,
          },
        );
        if (result.error) {
          throw Object.assign(new Error(result.error.message), {
            status: result.error.status,
            softFail: true,
            code: result.error.code,
            details: result.error.details,
          });
        }
        created.push(result.order);
      } catch (pkgErr) {
        /** Roll back earlier packages so multi-shop checkout stays atomic. */
        for (const o of created) {
          try {
            const full = await prisma.order.findUnique({
              where: { id: o.id },
              include: { lines: true },
            });
            if (!full || full.stage === "cancelled") continue;
            await prisma.order.update({
              where: { id: full.id },
              data: { stage: "cancelled" },
            });
            for (const line of full.lines || []) {
              const qty = Math.max(0, Math.floor(Number(line.qty) || 0));
              if (!line.productId || qty <= 0) continue;
              await prisma.product.updateMany({
                where: { id: line.productId, shopId: full.shopId },
                data: { stock: { increment: qty } },
              });
            }
            try {
              const { recordOrderStockCancelIn } = await import(
                "../lib/stock-moves.js"
              );
              await recordOrderStockCancelIn(full);
            } catch (e) {
              console.warn("checkout rollback stock in", e);
            }
          } catch (rb) {
            console.warn("checkout rollback", rb);
          }
        }
        if (pkgErr?.softFail) {
          return respondOrderError(res, {
            status: pkgErr.status || 400,
            message: pkgErr.message,
            code: pkgErr.code,
            details: pkgErr.details,
          });
        }
        throw pkgErr;
      }
    }

    return ok(
      res,
      {
        orders: created,
        orderIds: created.map((o) => o.id),
        totalKs: created.reduce((s, o) => s + o.totalKs, 0),
      },
      { created: true },
    );
  } catch (err) {
    if (String(err.message || "").startsWith("STOCK:")) {
      return respondStockError(res, err.message);
    }
    console.error("checkout", err);
    return fail(res, 500, "Checkout failed", "db_error");
  }
});

/**
 * POST /api/orders/guest — one-time buyer (guest JWT from QR)
 */
router.post("/guest", requireGuest, async (req, res) => {
  try {
    const parsed = placeSchema.safeParse({
      ...req.body,
      shopId: req.body.shopId || req.guest.shopId,
    });
    if (!parsed.success) return fail(res, 400, "Invalid guest order payload");

    if (parsed.data.shopId !== req.guest.shopId) {
      return fail(res, 403, "Guest session is for a different shop");
    }

    const src = parsed.data.source ?? "qr_guest";
    /** Guests have no User profile — township must come from the place payload. */
    const guestTownshipId = parsed.data.townshipId || null;
    const result = await createOrderPayload(parsed.data, {
      buyerId: null,
      buyerPhone: req.guest.phone,
      source: src,
      clientSurface: resolveClientSurface(req, src, parsed.data.clientSurface),
      requirePhoneB2bGate: true,
      profileAddress: parsed.data.address || null,
      profileTownshipId: guestTownshipId,
    });
    if (result.error) {
      return respondOrderError(res, result.error);
    }
    return ok(res, withNormalizedStage(result.order), { created: true, guest: true });
  } catch (err) {
    if (String(err.message || "").startsWith("STOCK:")) {
      return respondStockError(res, err.message);
    }
    console.error("guest order", err);
    return fail(res, 500, "Could not place guest order", "db_error");
  }
});

/**
 * POST /api/orders — registered buyer only (single shop).
 * Guests use POST /api/orders/guest. Merchants/staff/admin cannot place marketplace orders here.
 */
router.post("/", requireAuth, requireRole("buyer"), async (req, res) => {
  try {
    const parsed = placeSchema.safeParse(req.body);
    if (!parsed.success) return fail(res, 400, "Invalid order payload");

    let buyerPhone = parsed.data.buyerPhone;
    let buyerId = null;
    let address = parsed.data.address;
    let profileAddress = null;
    let profileTownshipId = null;

    const user = await prisma.user.findUnique({
      where: { id: req.user.sub },
      include: { addresses: { orderBy: [{ isDefault: "desc" }, { createdAt: "asc" }] } },
    });
    if (!user) return fail(res, 404, "User not found");
    buyerId = user.id;
    buyerPhone = user.phone || buyerPhone;
    const defAddr = user.addresses.find((a) => a.isDefault) ?? user.addresses[0];
    profileAddress = defAddr?.location || user.address || null;
    profileTownshipId = defAddr?.townshipId || user.townshipId || null;
    if (!address) address = profileAddress;

    if (!buyerPhone) return fail(res, 400, "buyerPhone required");

    const src = parsed.data.source ?? "marketplace";
    const result = await createOrderPayload(
      {
        ...parsed.data,
        address,
        townshipId: parsed.data.townshipId || profileTownshipId || undefined,
      },
      {
        buyerId,
        buyerPhone,
        source: src,
        clientSurface: resolveClientSurface(req, src, parsed.data.clientSurface),
        profileAddress,
        profileTownshipId,
      },
    );
    if (result.error) {
      return respondOrderError(res, result.error);
    }
    return ok(res, withNormalizedStage(result.order), { created: true });
  } catch (err) {
    if (String(err.message || "").startsWith("STOCK:")) {
      return respondStockError(res, err.message);
    }
    console.error("place order", err);
    return fail(res, 500, "Could not place order", "db_error");
  }
});

const trackPhoneSchema = z.object({
  phone: z.string().min(6),
});

function publicTrackOrder(order) {
  const lines = order.lines ?? [];
  const itemCount = lines.reduce((s, l) => s + (l.qty || 0), 0) || 1;
  const productName =
    lines.map((l) => l.productName).filter(Boolean).join(", ") || "Order items";
  return withNormalizedStage({
    id: order.id,
    code: order.code,
    shopId: order.shopId,
    shop: order.shop
      ? { id: order.shop.id, name: order.shop.name }
      : undefined,
    buyerName: order.buyerName,
    buyerPhone: order.buyerPhone,
    address: order.address,
    buyerNote: order.buyerNote || null,
    preferredDeliveryDate: order.preferredDeliveryDate || null,
    fulfillment: order.fulfillment,
    payment: order.payment,
    stage: order.stage,
    subtotalKs: order.subtotalKs,
    deliveryFeeKs: order.deliveryFeeKs,
    totalKs: order.totalKs,
    createdAt: order.createdAt,
    updatedAt: order.updatedAt,
    lines: lines.map((l) => ({
      productId: l.productId,
      productName: l.productName,
      qty: l.qty,
      unitKs: l.unitKs,
      lineTotalKs: l.lineTotalKs,
      channel: l.lineChannel || null,
      priceSource: l.priceSource || null,
      priceListId: l.priceListId || null,
    })),
    itemCount,
    productName,
  });
}

/**
 * POST /api/orders/track — public lookup by buyer phone (Marketplace Track order).
 * Must stay before /:id so "track" is not treated as an order id.
 */
router.post("/track", async (req, res) => {
  try {
    const parsed = trackPhoneSchema.safeParse(req.body);
    if (!parsed.success) return fail(res, 400, "Enter a valid phone number");
    const phone = normalizePhone(parsed.data.phone);
    if (phone.length < 6) return fail(res, 400, "Enter a valid phone number");

    const orders = await prisma.order.findMany({
      where: { buyerPhone: phone },
      include: {
        lines: true,
        shop: { select: { id: true, name: true } },
      },
      orderBy: { createdAt: "desc" },
      take: 40,
    });
    return ok(res, orders.map(publicTrackOrder));
  } catch (err) {
    console.error("track orders by phone", err);
    return fail(res, 500, "Could not look up orders", "db_error");
  }
});

/**
 * POST /api/orders/track/:id — public order detail when phone matches the order.
 */
router.post("/track/:id", async (req, res) => {
  try {
    const parsed = trackPhoneSchema.safeParse(req.body);
    if (!parsed.success) return fail(res, 400, "Enter a valid phone number");
    const phone = normalizePhone(parsed.data.phone);
    const key = String(req.params.id || "").trim();
    if (!key) return fail(res, 404, "Order not found");

    const include = {
      lines: true,
      shop: { select: { id: true, name: true, slug: true } },
    };
    let order = await prisma.order.findUnique({ where: { id: key }, include });
    if (!order && looksLikeOrderCode(key)) {
      order = await prisma.order.findUnique({
        where: { code: key.toLowerCase() },
        include,
      });
    }
    if (!order) return fail(res, 404, "Order not found");
    if (normalizePhone(order.buyerPhone) !== phone) {
      return fail(res, 403, "Phone does not match this order");
    }
    return ok(res, publicTrackOrder(order));
  } catch (err) {
    console.error("track order detail", err);
    return fail(res, 500, "Could not load order", "db_error");
  }
});

/** GET /api/orders — list by role */
router.get("/", requireUserOrGuest, async (req, res) => {
  try {
    if (req.authKind === "guest") {
      const orders = await prisma.order.findMany({
        where: {
          shopId: req.guest.shopId,
          buyerPhone: normalizePhone(req.guest.phone),
          buyerId: null,
        },
        include: { lines: true, shop: { select: { id: true, name: true } } },
        orderBy: { createdAt: "desc" },
        take: 50,
      });
      return ok(res, orders.map(withNormalizedStage));
    }

    const { shopId, stage, source } = req.query;
    const where = {};

    if (req.user.role === "merchant" || req.user.role === "staff") {
      if (!req.user.shopId) return fail(res, 403, "No shop on account");
      if (!(await assertStaffPermission(req, res, "orders", "overview", "pos"))) return;
      where.shopId = req.user.shopId;
    } else if (req.user.role === "buyer") {
      where.buyerId = req.user.sub;
    } else if (
      (req.user.role === "admin" || req.user.role === "super_admin") &&
      shopId
    ) {
      where.shopId = String(shopId);
    }

    const stageFilter = expandStageFilter(stage);
    if (stageFilter) where.stage = stageFilter;
    if (source) where.source = String(source);

    const orders = await prisma.order.findMany({
      where,
      include: { lines: true, shop: { select: { id: true, name: true } } },
      orderBy: { createdAt: "desc" },
      take: 200,
    });
    return ok(res, orders.map(withNormalizedStage));
  } catch (err) {
    console.error("list orders", err);
    return fail(res, 500, "Could not list orders", "db_error");
  }
});

/**
 * POST /api/orders/mark-read — merchant/staff mark orders opened (bulk).
 * Body: { ids: string[] }
 */
router.post(
  "/mark-read",
  requireAuth,
  requireRole("merchant", "staff"),
  async (req, res) => {
    if (!(await assertStaffPermission(req, res, "orders"))) return;
    try {
      await ensureOrderMerchantLastReadColumn().catch(() => {});
      const shopId = req.user.shopId;
      if (!shopId) return fail(res, 403, "No shop on account");
      const ids = Array.isArray(req.body?.ids)
        ? req.body.ids.map((x) => String(x || "").trim()).filter(Boolean)
        : [];
      if (ids.length === 0) return fail(res, 400, "ids required");
      const now = new Date();
      const result = await prisma.order.updateMany({
        where: { shopId, id: { in: ids.slice(0, 200) } },
        data: { merchantLastReadAt: now },
      });
      return ok(res, { updated: result.count });
    } catch (err) {
      console.error("orders mark-read", err);
      return fail(res, 500, "Could not mark orders read", "db_error");
    }
  },
);

/** GET /api/orders/:id — order detail by cuid or short code (d1214 / p12431) */
router.get("/:id", requireUserOrGuest, async (req, res) => {
  try {
    if (
      req.params.id === "checkout" ||
      req.params.id === "guest" ||
      req.params.id === "track" ||
      req.params.id === "mark-read"
    ) {
      return fail(res, 404, "Not found");
    }
    const key = String(req.params.id || "").trim();
    const include = {
      lines: true,
      shop: { select: { id: true, name: true, slug: true } },
    };
    let order = await prisma.order.findUnique({
      where: { id: key },
      include,
    });
    if (!order && looksLikeOrderCode(key)) {
      order = await prisma.order.findUnique({
        where: { code: key.toLowerCase() },
        include,
      });
    }
    if (!order) return fail(res, 404, "Order not found");
    if (!canViewOrder(req, order)) {
      return fail(res, 403, "Not allowed to view this order");
    }
    if (
      req.user?.role === "staff" &&
      !(await assertStaffPermission(req, res, "orders", "overview", "pos"))
    ) {
      return;
    }

    const isMerchantSide =
      req.authKind !== "guest" &&
      (req.user?.role === "merchant" || req.user?.role === "staff") &&
      order.shopId === req.user?.shopId;
    if (isMerchantSide) {
      await ensureOrderMerchantLastReadColumn().catch(() => {});
      order = await prisma.order.update({
        where: { id: order.id },
        data: { merchantLastReadAt: new Date() },
        include,
      });
    }

    const payload = await withStageEvents(withNormalizedStage(order));
    return ok(res, payload);
  } catch (err) {
    console.error("get order", err);
    return fail(res, 500, "Could not load order", "db_error");
  }
});

router.patch(
  "/:id/stage",
  requireAuth,
  requireRole("merchant", "staff", "admin"),
  async (req, res) => {
    if (!(await assertStaffPermission(req, res, "orders"))) return;
    const { recordOrderStockOut } = await import("../lib/stock-moves.js");
    const order = await prisma.order.findUnique({
      where: { id: req.params.id },
      include: { lines: true },
    });
    if (!order) return fail(res, 404, "Order not found");
    if (
      req.user.role !== "admin" &&
      req.user.role !== "super_admin" &&
      order.shopId !== req.user.shopId
    ) {
      return fail(res, 403, "Not your shop order");
    }

    const action = String(req.body.action || "").toLowerCase();
    const data = {};

    /** Approve / Deny on new requests — does not change fulfillment */
    if (action === "accept" || action === "approve") {
      if (order.stage === "cancelled" || order.stage === "completed") {
        return fail(res, 400, "Order already closed");
      }
      data.stage = "approved";
    } else if (action === "deny") {
      data.stage = "cancelled";
    } else {
      let stage = req.body.stage ? String(req.body.stage) : null;
      if (stage && !WRITABLE_STAGES.has(stage)) {
        return fail(res, 400, `Invalid stage: ${stage}`);
      }
      /** Legacy client aliases → current pipeline */
      if (stage === "delivery" || stage === "invoiced") stage = "out_for_delivery";
      if (stage === "pickup") stage = "ready_pickup";

      if (stage) data.stage = stage;

      if (req.body.pickupReserved != null) {
        data.pickupReserved = Boolean(req.body.pickupReserved);
        if (data.pickupReserved && !stage) data.stage = "ready_pickup";
      }
      if (data.stage === "ready_pickup") {
        data.pickupReserved = true;
      }
    }

    if (
      req.user.role === "merchant" ||
      req.user.role === "staff"
    ) {
      await ensureOrderMerchantLastReadColumn().catch(() => {});
      data.merchantLastReadAt = new Date();
    }

    if (Object.keys(data).length === 0) {
      return fail(res, 400, "Nothing to update");
    }

    const updated = await prisma.order.update({
      where: { id: order.id },
      data,
      include: { lines: true, shop: { select: { name: true } } },
    });

    const prevStage = normalizeOrderStage(order.stage);
    const nextStage = normalizeOrderStage(updated.stage);
    if (nextStage !== prevStage) {
      const actorType =
        req.user.role === "admin" || req.user.role === "super_admin"
          ? "admin"
          : req.user.role === "staff"
            ? "staff"
            : "merchant";
      await recordOrderStageEvent({
        orderId: updated.id,
        stage: nextStage,
        actorType,
        at: updated.updatedAt instanceof Date ? updated.updatedAt : new Date(),
      });
    }

    /** Stock OUT when order leaves approved into out/ready/complete — not on Approve alone */
    const shouldOut =
      shouldStockOutForStage(updated.stage, action) ||
      (updated.pickupReserved === true &&
        normalizeOrderStage(updated.stage) === "ready_pickup");
    /**
     * Marketplace create already decrements Product.stock — only log the OUT move.
     * POS uses adjustStock:false at create and may still need ledger here.
     */
    if (shouldOut && updated.stage !== "cancelled") {
      try {
        const alreadyTakenAtCreate =
          updated.source !== "pos" && updated.source !== "instore";
        await recordOrderStockOut(updated, {
          adjustStock: !alreadyTakenAtCreate,
        });
      } catch (e) {
        console.warn("stock out", e);
      }
    }

    /** Restore stock reserved at create when merchant denies / cancels. */
    const becameCancelled =
      updated.stage === "cancelled" && order.stage !== "cancelled";
    if (becameCancelled && updated.source !== "pos" && updated.source !== "instore") {
      try {
        for (const line of updated.lines || []) {
          const qty = Math.max(0, Math.floor(Number(line.qty) || 0));
          if (!line.productId || qty <= 0) continue;
          await prisma.product.updateMany({
            where: { id: line.productId, shopId: updated.shopId },
            data: { stock: { increment: qty } },
          });
        }
        const { recordOrderStockCancelIn } = await import(
          "../lib/stock-moves.js"
        );
        await recordOrderStockCancelIn(updated);
      } catch (e) {
        console.warn("stock restore on cancel", e);
      }
    }

    /** Buyer push when merchant newly confirms (approve) the order */
    const becameApproved =
      normalizeOrderStage(updated.stage) === "approved" &&
      normalizeOrderStage(order.stage) !== "approved";
    if (becameApproved) {
      notifyBuyerOrderConfirmed({
        buyerId: updated.buyerId,
        buyerPhone: updated.buyerPhone,
        orderId: updated.id,
        orderCode: updated.code,
        shopName: updated.shop?.name,
      });
    }

    publishOrderEvent(updated, "updated");
    const payload = await withStageEvents(withNormalizedStage(updated));
    return ok(res, payload);
  },
);

export default router;
