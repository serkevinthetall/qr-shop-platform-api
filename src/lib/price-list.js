/**
 * Shop price lists — gated wholesale per product/variant when ShopFeatures.priceListsEnabled.
 */
import { prisma } from "./prisma.js";
import { normalizePhone } from "./phone.js";
import { resolveUnitPrice } from "./mall-product.js";
import { ensurePriceListsSchema } from "./ensure-schema.js";
import { applyWholesalePromoToListBase } from "./product-promotion.js";

/**
 * @typedef {{
 *   enabled: boolean,
 *   publicWholesale: boolean,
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
    publicWholesale: false,
    viewerListId: null,
    itemsByProductId: new Map(),
    productIdsOnAnyList: new Set(),
  };
  if (!shopId) return empty;

  let features;
  try {
    features = await prisma.shopFeatures.findUnique({
      where: { shopId },
      select: {
        priceListsEnabled: true,
        priceListsPublicWholesale: true,
      },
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

  const publicWholesale = Boolean(features?.priceListsPublicWholesale);

  let listedRows = [];
  try {
    /** Active variants only — soft-deleted / missing SKUs do not gate wholesale. */
    listedRows = await prisma.priceListItem.findMany({
      where: {
        priceList: { shopId },
        product: { active: true },
      },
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
          where: {
            priceListId: viewerListId,
            product: { active: true },
          },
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
    publicWholesale,
    viewerListId,
    itemsByProductId,
    productIdsOnAnyList,
  };
}

/**
 * Unit price with price-list gating.
 * - Feature Off → same as resolveUnitPrice (shared wholesale as today)
 * - Feature On + SKU on viewer's list → list wholesale
 * - Feature On + list customer, SKU not on list → retail only
 * - Feature On + normal buyer + publicWholesale On → shared wholesale
 * - Feature On + normal buyer + publicWholesale Off → retail only (pay);
 *   catalog still flags wholesaleUnavailable so the WS box shows “unavailable”
 * @returns {{ unitKs: number|null, channel: string, byQty: boolean, priceSource: string, priceListId: string|null }}
 */
export function resolveUnitPriceWithPriceList(
  product,
  qty,
  requestedChannel = "b2c",
  state,
) {
  const withMeta = (resolved, priceSource, priceListId = null) => ({
    ...resolved,
    priceSource,
    priceListId,
  });

  if (!state?.enabled) {
    const resolved = resolveUnitPrice(product, qty, requestedChannel);
    const source =
      resolved.channel === "b2b"
        ? "shared"
        : resolved.unitKs != null
          ? "retail"
          : "none";
    return withMeta(resolved, source, null);
  }

  const listKs = state.itemsByProductId.get(product.id);
  if (listKs != null && listKs > 0) {
    /** Live wholesale promo applies on list base (shared WS is already baked). */
    const { saleKs } = applyWholesalePromoToListBase(product, listKs);
    const resolved = resolveUnitPrice(
      { ...product, priceB2bKs: saleKs > 0 ? saleKs : listKs },
      qty,
      requestedChannel,
    );
    const source =
      resolved.channel === "b2b"
        ? "price_list"
        : resolved.unitKs != null
          ? "retail"
          : "none";
    return withMeta(resolved, source, state.viewerListId || null);
  }

  const hasViewerList = Boolean(state.viewerListId);
  /** Normal buyers may still use shared wholesale when the public toggle is On. */
  if (!hasViewerList && state.publicWholesale) {
    const resolved = resolveUnitPrice(product, qty, requestedChannel);
    const source =
      resolved.channel === "b2b"
        ? "shared"
        : resolved.unitKs != null
          ? "retail"
          : "none";
    return withMeta(resolved, source, null);
  }

  /** List customer missing a line, or public wholesale Off — retail only. */
  const resolved = resolveUnitPrice(
    { ...product, priceB2bKs: null, wholesaleMinQty: null },
    qty,
    requestedChannel === "b2b" ? "b2c" : requestedChannel,
  );
  return withMeta(
    resolved,
    resolved.unitKs != null ? "retail" : "none",
    null,
  );
}

/**
 * Batch load price-list state keyed by shopId (one query set per shop).
 * @param {string[]} shopIds
 * @param {string|null} phone
 * @returns {Promise<Map<string, ShopPriceListState>>}
 */
export async function loadPriceListStatesByShopIds(shopIds, phone) {
  /** @type {Map<string, ShopPriceListState>} */
  const map = new Map();
  const unique = [...new Set((shopIds || []).filter(Boolean))];
  await Promise.all(
    unique.map(async (id) => {
      map.set(id, await loadShopPriceListState(id, phone));
    }),
  );
  return map;
}

/**
 * Drop list lines for inactive / missing products in a shop (or one SKU).
 */
export async function purgeOrphanPriceListItems(shopId, productId = null) {
  if (!shopId) return 0;
  await ensurePriceListsSchema().catch(() => {});
  try {
    const result = await prisma.priceListItem.deleteMany({
      where: {
        priceList: { shopId },
        ...(productId
          ? { productId }
          : {
              product: { active: false },
            }),
      },
    });
    return result.count || 0;
  } catch (err) {
    console.warn(
      "price-list: purge orphans",
      String(err?.message || err).slice(0, 160),
    );
    return 0;
  }
}

/**
 * Catalog/UI helper: what wholesale to show for this product + viewer.
 * When Price lists On:
 * - Normal buyer + publicWholesale Off → no WS price; wholesaleUnavailable
 *   (same box as list customer missing a line — do not hide the column)
 * - Normal buyer + publicWholesale On → shared shop wholesale
 * - List customer + SKU on their list → list wholesale
 * - List customer + SKU not on their list → wholesaleUnavailable
 * @returns {{
 *   priceB2bKs: number | null,
 *   compareAtB2bKs: number | null,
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
      compareAtB2bKs: null,
      wholesaleUnavailable: false,
      priceSource: shared != null ? "shared" : "none",
      onPriceList: false,
    };
  }

  const onPriceList = state.productIdsOnAnyList.has(product.id);
  const hasViewerList = Boolean(state.viewerListId);

  if (!hasViewerList) {
    if (state.publicWholesale) {
      return {
        priceB2bKs: shared,
        compareAtB2bKs: null,
        wholesaleUnavailable: false,
        priceSource: shared != null ? "shared" : "none",
        onPriceList,
      };
    }
    /**
     * Invisible On: still show the wholesale column as unavailable
     * (same UX as a list customer without this SKU on their list).
     * Only when the SKU has shared WS or sits on any list — avoid a
     * empty “unavailable” column on pure retail SKUs.
     */
    const showUnavailableBox = shared != null || onPriceList;
    return {
      priceB2bKs: null,
      compareAtB2bKs: null,
      wholesaleUnavailable: showUnavailableBox,
      priceSource: "none",
      onPriceList,
    };
  }

  const listKs = state.itemsByProductId.get(product.id);
  if (listKs != null && listKs > 0) {
    const applied = applyWholesalePromoToListBase(product, listKs);
    return {
      priceB2bKs: applied.saleKs > 0 ? applied.saleKs : listKs,
      compareAtB2bKs: applied.compareAtKs,
      wholesaleUnavailable: false,
      priceSource: "price_list",
      onPriceList: true,
    };
  }

  /** List customer, but this SKU has no line on their list. */
  return {
    priceB2bKs: null,
    compareAtB2bKs: null,
    wholesaleUnavailable: true,
    priceSource: "none",
    onPriceList,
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
