/**
 * QR App catalog row.
 * Default: retail only.
 * When viewer has shop wholesale access: list_price uses B2B when set.
 * Qty-gated wholesale still returns retail + WS so the app can switch unit price.
 * Price lists (when On): only list-attached buyers get wholesale, and only for
 * SKUs on their list; shared B2B / b2bAllowed is ignored.
 */
import { mallPricesForProduct } from "./pricing-context.js";
import { publicShopChannels } from "./shop-channels.js";
import { foodInfoForBuyer } from "./food-info.js";
import {
  badgeFromPromotionAttributes,
  publicPromotionPayload,
} from "./product-promotion.js";
import {
  sellWhenOutOfStockOf,
  stockAllowsOrder,
} from "./merchant-product.js";
import { wholesaleDisplayForProduct } from "./price-list.js";
import { publicProductMedia } from "./product-media.js";

function parseAttributes(p) {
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

/** Wholesale list for strikethrough (column or promo attributes). */
function resolveCompareAtB2bKs(p, wholesaleSale) {
  if (wholesaleSale == null || wholesaleSale <= 0) return undefined;
  const attrs = parseAttributes(p);
  const candidates = [
    Number(p.compareAtB2bKs),
    Number(attrs.__compareAtB2bKs),
    Number(attrs.__listWholesaleKs),
  ].filter((n) => Number.isFinite(n) && n > wholesaleSale);
  if (!candidates.length) return undefined;
  return Math.floor(Math.max(...candidates));
}

/** Retail unit in kyats, or null when SKU has no B2C price. */
export function appRetailKs(p, features) {
  const priced = mallPricesForProduct(p, features ?? p.shop?.features);
  if (priced.priceB2cKs != null && Number(priced.priceB2cKs) > 0) {
    return Math.floor(Number(priced.priceB2cKs));
  }
  /** B2B-only listingMode must not fall through priceKs into the app. */
  if (priced.listingMode === "b2b" || priced.portfolioOnly) return null;
  if (p.priceKs != null && Number(p.priceKs) > 0) {
    return Math.floor(Number(p.priceKs));
  }
  return null;
}

function appWholesaleKs(p, features) {
  const priced = mallPricesForProduct(p, features ?? p.shop?.features);
  if (priced.priceB2bKs != null && Number(priced.priceB2bKs) > 0) {
    return Math.floor(Number(priced.priceB2bKs));
  }
  if (p.priceB2bKs != null && Number(p.priceB2bKs) > 0) {
    return Math.floor(Number(p.priceB2bKs));
  }
  return null;
}

/**
 * @param {object} p Prisma product (+ shop.features)
 * @param {{
 *   wholesaleShopIds?: Set<string>,
 *   priceListState?: import("./price-list.js").ShopPriceListState|null,
 * }} [viewer]
 */
export function toAppCatalogProduct(p, viewer = {}) {
  const channels = publicShopChannels(p.shop?.features);
  if (channels.portfolioOnly) return null;

  const retail = appRetailKs(p);
  const sharedWholesale = appWholesaleKs(p);
  const attributes = parseAttributes(p);
  const ws = wholesaleDisplayForProduct(
    {
      id: p.id,
      priceB2bKs: sharedWholesale,
      attributesJson: p.attributesJson,
      attributes,
    },
    viewer.priceListState || null,
  );

  let wholesale = null;
  let wholesaleUnavailable = false;
  let allowWs = false;

  if (viewer.priceListState?.enabled) {
    /** Price lists On: list lines, or shared when publicWholesale for normal buyers. */
    wholesaleUnavailable = ws.wholesaleUnavailable;
    wholesale = ws.priceB2bKs;
    allowWs = wholesale != null && wholesale > 0;
  } else if (ws.onPriceList) {
    wholesaleUnavailable = ws.wholesaleUnavailable;
    wholesale = ws.priceB2bKs;
    allowWs = wholesale != null && wholesale > 0;
  } else {
    allowWs =
      Boolean(viewer.wholesaleShopIds?.has?.(p.shopId)) &&
      sharedWholesale != null;
    wholesale = allowWs ? sharedWholesale : null;
  }

  /** Hide SKU when neither price is usable for this viewer. */
  if (!allowWs && (retail == null || retail <= 0) && !wholesaleUnavailable) {
    return null;
  }
  if (
    allowWs &&
    wholesale == null &&
    (retail == null || retail <= 0) &&
    !wholesaleUnavailable
  ) {
    return null;
  }
  if (wholesaleUnavailable && (retail == null || retail <= 0)) {
    return null;
  }

  const activeKs = allowWs ? wholesale : retail;
  if (activeKs == null || activeKs <= 0) return null;

  const stock = Math.max(0, Math.floor(Number(p.stock) || 0));
  const compareAtKs =
    retail != null &&
    p.compareAtKs != null &&
    Number(p.compareAtKs) > retail
      ? Math.floor(Number(p.compareAtKs))
      : undefined;
  const compareAtB2bKs = allowWs
    ? ws.compareAtB2bKs != null &&
      wholesale != null &&
      ws.compareAtB2bKs > wholesale
      ? Math.floor(Number(ws.compareAtB2bKs))
      : resolveCompareAtB2bKs(p, wholesale)
    : undefined;

  const minQty =
    allowWs && p.wholesaleMinQty != null && Number(p.wholesaleMinQty) > 1
      ? Math.floor(Number(p.wholesaleMinQty))
      : null;

  const promotion = publicPromotionPayload(attributes);

  return {
    id: `${p.shopId}__${p.id}`,
    productId: p.id,
    shopId: p.shopId,
    shopName: p.shop?.name ?? "",
    shopSlug: p.shop?.slug ?? undefined,
    name: p.name,
    barcode: p.barcode ? String(p.barcode).trim() || undefined : undefined,
    /** Active unit price for QR App (`list_price` maps from this). */
    priceKs: activeKs,
    priceB2cKs: retail,
    price: `${activeKs.toLocaleString()} Ks`,
    priceB2bKs: allowWs ? wholesale : null,
    wholesaleUnavailable,
    wholesalePriceSource: ws.priceSource,
    onPriceList: ws.onPriceList,
    wholesaleMinQty: minQty,
    pricingChannel: allowWs ? "b2b" : "b2c",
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
    promotion,
    templateId: p.templateId ? String(p.templateId) : undefined,
    /** Buyer option chips (size / pack / …) — same field as Marketplace mall. */
    attributes:
      attributes && Object.keys(attributes).length
        ? Object.fromEntries(
            Object.entries(attributes).filter(
              ([k, v]) => !String(k).startsWith("__") && v != null && String(v).trim(),
            ),
          )
        : undefined,
    imageUrl: p.imageUrl ?? "",
    ...publicProductMedia(p),
    stock,
    sellWhenOutOfStock: sellWhenOutOfStockOf(p),
    ...(() => {
      const foodInfo = foodInfoForBuyer(p);
      return foodInfo ? { foodInfo } : {};
    })(),
    active: p.active,
    listingMode: allowWs ? "b2b" : "b2c",
    portfolioOnly: false,
    canOrder:
      channels.canOrder &&
      (p.sellOnApp === true ||
        p.sellOnApp === 1 ||
        p.sellOnMarketplace === true ||
        p.sellOnMarketplace === 1) &&
      stockAllowsOrder(p),
    channels: {
      b2cEnabled: retail != null,
      b2bEnabled: allowWs || wholesaleUnavailable,
      showBoth: Boolean(retail != null && (allowWs || wholesaleUnavailable)),
    },
    updatedAt: p.updatedAt?.toISOString?.() ?? p.updatedAt,
    createdAt: p.createdAt?.toISOString?.() ?? p.createdAt,
  };
}
