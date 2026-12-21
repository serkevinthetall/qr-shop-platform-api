/**
 * Map Prisma Product → Marketplace mall catalog row
 * (matches shared-mall-catalog / GET /api/catalog shape).
 */
import { mallPricesForProduct } from "./pricing-context.js";
import { publicShopChannels } from "./shop-channels.js";
import { foodInfoForBuyer } from "./food-info.js";
import {
  badgeFromPromotionAttributes,
  publicPromotionPayload,
  readPromotionFromAttributes,
  payableQty,
} from "./product-promotion.js";
import {
  sellWhenOutOfStockOf,
  stockAllowsOrder,
} from "./merchant-product.js";
import { wholesaleDisplayForProduct } from "./price-list.js";
import { publicProductMedia } from "./product-media.js";

function parseProductAttributes(p) {
  if (typeof p.attributesJson === "string") {
    try {
      const o = JSON.parse(p.attributesJson || "{}");
      return o && typeof o === "object" && !Array.isArray(o) ? o : {};
    } catch {
      return {};
    }
  }
  if (p.attributes && typeof p.attributes === "object" && !Array.isArray(p.attributes)) {
    return p.attributes;
  }
  return {};
}

export { payableQty, readPromotionFromAttributes };

/**
 * @param {object} p Prisma product (+ shop.features)
 * @param {import("./price-list.js").ShopPriceListState|null} [priceListState]
 */
export function toMallProduct(p, priceListState = null) {
  const priced = mallPricesForProduct(p, p.shop?.features);
  const channels = publicShopChannels(p.shop?.features);
  const attributes = parseProductAttributes(p);
  const ws = wholesaleDisplayForProduct(
    {
      id: p.id,
      priceB2bKs: priced.priceB2bKs ?? p.priceB2bKs,
      attributesJson: p.attributesJson,
      attributes,
    },
    priceListState,
  );
  const priceB2cKs = priced.priceB2cKs ?? null;
  const priceB2bKs = ws.priceB2bKs;
  const priceKs = priceB2cKs ?? priceB2bKs ?? p.priceKs;
  const listingMode =
    priceB2cKs != null && priceB2bKs != null
      ? "both"
      : priceB2bKs != null && priceB2cKs == null
        ? "b2b"
        : priceB2cKs != null
          ? "b2c"
          : priced.listingMode || channels.listingMode;
  const showBoth =
    priceB2cKs != null &&
    priceB2bKs != null &&
    Number(priceB2cKs) > 0 &&
    Number(priceB2bKs) > 0;
  const priceB2bNum =
    priceB2bKs != null && Number(priceB2bKs) > 0
      ? Math.floor(Number(priceB2bKs))
      : null;
  const compareCandidates = [
    Number(ws.compareAtB2bKs),
    Number(p.compareAtB2bKs),
    Number(attributes.__compareAtB2bKs),
    Number(attributes.__listWholesaleKs),
  ].filter(
    (n) =>
      Number.isFinite(n) &&
      n > 0 &&
      (priceB2bNum == null || n > priceB2bNum),
  );
  const compareAtB2bKs = compareCandidates.length
    ? Math.floor(Math.max(...compareCandidates))
    : undefined;
  const compareAtKs =
    p.compareAtKs != null && Number(p.compareAtKs) > 0
      ? Math.floor(Number(p.compareAtKs))
      : undefined;
  return {
    id: `${p.shopId}__${p.id}`,
    productId: p.id,
    shopId: p.shopId,
    shopName: p.shop?.name ?? "",
    shopSlug: p.shop?.slug ?? undefined,
    name: p.name,
    barcode: p.barcode ? String(p.barcode).trim() || undefined : undefined,
    priceB2cKs,
    priceB2bKs,
    wholesaleUnavailable: ws.wholesaleUnavailable,
    wholesalePriceSource: ws.priceSource,
    onPriceList: ws.onPriceList,
    wholesaleMinQty:
      priceB2bKs != null &&
      p.wholesaleMinQty != null &&
      Number(p.wholesaleMinQty) > 0
        ? Math.floor(Number(p.wholesaleMinQty))
        : null,
    priceKs,
    price: `${Number(priceKs).toLocaleString()} Ks`,
    compareAtKs,
    compareAt:
      compareAtKs != null ? `${compareAtKs.toLocaleString()} Ks` : undefined,
    compareAtB2bKs,
    compareAtB2b:
      compareAtB2bKs != null
        ? `${compareAtB2bKs.toLocaleString()} Ks`
        : undefined,
    brand: p.shop?.name ?? "",
    categoryId: p.categoryId ?? "essentials",
    badge: p.badge || badgeFromPromotionAttributes(attributes) || undefined,
    promotion: publicPromotionPayload(attributes),
    imageUrl: p.imageUrl ?? "",
    ...publicProductMedia(p),
    stock: Math.max(0, Math.floor(Number(p.stock) || 0)),
    sellWhenOutOfStock: sellWhenOutOfStockOf(p),
    templateId: p.templateId ? String(p.templateId) : undefined,
    attributes,
    ...(() => {
      const foodInfo = foodInfoForBuyer(p);
      return foodInfo ? { foodInfo } : {};
    })(),
    active: p.active,
    /** Buyer surfaces re-check these; list routes already filter by channel. */
    sellOnMarketplace: p.sellOnMarketplace === true || p.sellOnMarketplace === 1,
    sellOnApp: p.sellOnApp === true || p.sellOnApp === 1,
    sellOnOwnPage: p.sellOnOwnPage !== false && p.sellOnOwnPage !== 0 && p.sellOnOwnPage !== "0",
    source: "mall",
    listingMode,
    portfolioOnly: channels.portfolioOnly,
    canOrder:
      channels.canOrder &&
      !channels.portfolioOnly &&
      (p.sellOnMarketplace === true || p.sellOnMarketplace === 1) &&
      stockAllowsOrder(p),
    channels: {
      b2cEnabled: channels.b2cEnabled || showBoth || priceB2cKs != null,
      b2bEnabled:
        channels.b2bEnabled || showBoth || priceB2bKs != null || ws.wholesaleUnavailable,
      showBoth: showBoth || (priceB2cKs != null && ws.wholesaleUnavailable),
    },
    displayOnly: Boolean(priced.displayOnly),
    updatedAt: p.updatedAt?.toISOString?.() ?? p.updatedAt,
    createdAt: p.createdAt?.toISOString?.() ?? p.createdAt,
  };
}

/** Parse composite mall id `shopId__productId` or plain product id */
export function parseMallProductId(raw) {
  const id = String(raw || "").trim();
  if (!id) return { shopId: null, productId: null };
  const idx = id.indexOf("__");
  if (idx > 0) {
    return { shopId: id.slice(0, idx), productId: id.slice(idx + 2) };
  }
  return { shopId: null, productId: id };
}

export function unitPriceForChannel(product, channel) {
  if (channel === "b2b") {
    if (product.priceB2bKs == null) return null;
    return product.priceB2bKs;
  }
  return product.priceKs;
}

/**
 * Plan A: qty ≥ wholesaleMinQty unlocks wholesale for anyone.
 * Below min (or no min) → retail, unless legacy channel=b2b with no min qty.
 */
export function resolveUnitPrice(product, qty, requestedChannel = "b2c") {
  const q = Math.max(1, Math.floor(Number(qty) || 1));
  const retail =
    product.priceKs != null && Number(product.priceKs) > 0
      ? Math.floor(Number(product.priceKs))
      : null;
  const wholesale =
    product.priceB2bKs != null && Number(product.priceB2bKs) > 0
      ? Math.floor(Number(product.priceB2bKs))
      : null;
  const minQty =
    product.wholesaleMinQty != null && Number(product.wholesaleMinQty) > 0
      ? Math.floor(Number(product.wholesaleMinQty))
      : null;

  if (wholesale != null && minQty != null && q >= minQty) {
    return { unitKs: wholesale, channel: "b2b", byQty: true };
  }

  if (requestedChannel === "b2b" && wholesale != null && minQty == null) {
    return { unitKs: wholesale, channel: "b2b", byQty: false };
  }

  if (requestedChannel === "b2b" && wholesale != null && minQty != null && q < minQty) {
    if (retail == null) return { unitKs: null, channel: "b2c", byQty: false };
    return { unitKs: retail, channel: "b2c", byQty: false };
  }

  if (requestedChannel === "b2b" && wholesale != null) {
    return { unitKs: wholesale, channel: "b2b", byQty: false };
  }

  if (retail == null && wholesale != null) {
    return { unitKs: wholesale, channel: "b2b", byQty: false };
  }

  return {
    unitKs: retail,
    channel: "b2c",
    byQty: false,
  };
}
