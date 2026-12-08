/**
 * Shop price lists — gated wholesale per product/variant when ShopFeatures.priceListsEnabled.
 */
import { prisma } from "./prisma.js";
import { normalizePhone } from "./phone.js";
import { resolveUnitPrice } from "./mall-product.js";
import { ensurePriceListsSchema } from "./ensure-schema.js";

/**
 * @typedef {{
 *   enabled: boolean,
 *   viewerListId: string | null,
 *   itemsByProductId: Map<string, number>,
 *   productIdsOnAnyList: Set<string>,
 * }} ShopPriceListState
 */

/**
 * Load price-list state for a shop + optional buyer phone.
 * @returns {Promise<ShopPriceListState>}
 */
export async function loadShopPriceListState(shopId, phone) {
  await ensurePriceListsSchema().catch(() => {});

  const empty = {
    enabled: false,
    viewerListId: null,
    itemsByProductId: new Map(),
    productIdsOnAnyList: new Set(),
  };
  if (!shopId) return empty;

  let features;
  try {
    features = await prisma.shopFeatures.findUnique({
      where: { shopId },
      select: { priceListsEnabled: true },
    });
  } catch (err) {
    /** Column missing before ensure — treat as Off. */
    console.warn(
      "price-list: features",
      String(err?.message || err).slice(0, 160),
    );
    return empty;
  }

  const enabled = Boolean(features?.priceListsEnabled);
  if (!enabled) return empty;

  let listedRows = [];
  try {
    listedRows = await prisma.priceListItem.findMany({
      where: { priceList: { shopId } },
      select: { productId: true },
      distinct: ["productId"],
    });
  } catch (err) {
    console.warn(
      "price-list: listed products",
      String(err?.message || err).slice(0, 160),
    );
    return empty;
  }

  const productIdsOnAnyList = new Set(listedRows.map((r) => r.productId));

  const normalized = phone ? normalizePhone(phone) : null;
  let viewerListId = null;
  /** @type {Map<string, number>} */
  const itemsByProductId = new Map();

  if (normalized) {
    try {
      const access = await prisma.guestPhoneAccess.findUnique({
        where: { shopId_phone: { shopId, phone: normalized } },
        select: { priceListId: true },
      });
      viewerListId = access?.priceListId || null;
      if (viewerListId) {
        const items = await prisma.priceListItem.findMany({
          where: { priceListId: viewerListId },
          select: { productId: true, priceKs: true },
        });
        for (const it of items) {
          const ks = Math.floor(Number(it.priceKs) || 0);
          if (ks > 0) itemsByProductId.set(it.productId, ks);
        }
      }
    } catch (err) {
      console.warn(
        "price-list: viewer items",
        String(err?.message || err).slice(0, 160),
      );
    }
  }

  return {
    enabled: true,
    viewerListId,
    itemsByProductId,
    productIdsOnAnyList,
  };
}

/**
 * Unit price with price-list gating.
 * - Feature Off → same as resolveUnitPrice
 * - SKU on any list + viewer has list line → that Ks as wholesale
 * - SKU on any list + no list line → retail only (shared B2B / qty unlock blocked)
 * - SKU not on any list → shared priceB2bKs as today
 */
export function resolveUnitPriceWithPriceList(
  product,
  qty,
  requestedChannel = "b2c",
  state,
) {
  if (!state?.enabled) {
    return resolveUnitPrice(product, qty, requestedChannel);
  }

  const onAnyList = state.productIdsOnAnyList.has(product.id);
  if (!onAnyList) {
    return resolveUnitPrice(product, qty, requestedChannel);
  }

  const listKs = state.itemsByProductId.get(product.id);
  if (listKs != null && listKs > 0) {
    return resolveUnitPrice(
      { ...product, priceB2bKs: listKs },
      qty,
      requestedChannel,
    );
  }

  /** Gated SKU without access: never expose shared wholesale. */
  return resolveUnitPrice(
    { ...product, priceB2bKs: null, wholesaleMinQty: null },
    qty,
    requestedChannel === "b2b" ? "b2c" : requestedChannel,
  );
}

/**
 * Catalog/UI helper: what wholesale to show for this product + viewer.
 * @returns {{
 *   priceB2bKs: number | null,
 *   wholesaleUnavailable: boolean,
 *   priceSource: 'shared' | 'price_list' | 'none',
 *   onPriceList: boolean,
 * }}
 */
export function wholesaleDisplayForProduct(product, state) {
  const shared =
    product.priceB2bKs != null && Number(product.priceB2bKs) > 0
      ? Math.floor(Number(product.priceB2bKs))
      : null;

  if (!state?.enabled) {
    return {
      priceB2bKs: shared,
      wholesaleUnavailable: false,
      priceSource: shared != null ? "shared" : "none",
      onPriceList: false,
    };
  }

  const onPriceList = state.productIdsOnAnyList.has(product.id);
  if (!onPriceList) {
    return {
      priceB2bKs: shared,
      wholesaleUnavailable: false,
      priceSource: shared != null ? "shared" : "none",
      onPriceList: false,
    };
  }

  const listKs = state.itemsByProductId.get(product.id);
  if (listKs != null && listKs > 0) {
    return {
      priceB2bKs: listKs,
      wholesaleUnavailable: false,
      priceSource: "price_list",
      onPriceList: true,
    };
  }

  return {
    priceB2bKs: null,
    wholesaleUnavailable: true,
    priceSource: "none",
    onPriceList: true,
  };
}

/** Serialize list row for merchant APIs */
export function serializePriceList(row, { itemCount = 0, customerCount = 0 } = {}) {
  return {
    id: row.id,
    shopId: row.shopId,
    name: row.name,
    itemCount,
    customerCount,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  };
}
