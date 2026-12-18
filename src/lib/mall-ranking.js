/**
 * Mall listing ranker — Normal / Balance / Full priority.
 * Shop-scoped lists skip this and stay updatedAt desc.
 */
import { prisma } from "./prisma.js";
import { ensureMallRankingSchema } from "./ensure-schema.js";
import {
  findBuyerProducts,
  sellChannelWhere,
  buyerStockWhere,
} from "./merchant-product.js";

export const MALL_RANK_MODES = ["normal", "balanced", "full"];
const RANK_FETCH_CAP = 5000;

export function normalizeMallRankMode(raw) {
  const m = String(raw || "")
    .trim()
    .toLowerCase();
  if (m === "balanced" || m === "balance") return "balanced";
  if (m === "full" || m === "full_priority" || m === "full-priority") {
    return "full";
  }
  return "normal";
}

export function clampPct(n, fallback) {
  const v = Math.floor(Number(n));
  if (!Number.isFinite(v)) return fallback;
  return Math.min(100, Math.max(0, v));
}

export function normalizeRankPercents(input = {}) {
  let qr = clampPct(input.qrPct ?? input.mallRankQrPct, 30);
  let sponsored = clampPct(
    input.sponsoredPct ?? input.mallRankSponsoredPct,
    20,
  );
  let organic = clampPct(input.organicPct ?? input.mallRankOrganicPct, 50);
  const sum = qr + sponsored + organic;
  if (sum !== 100) {
    qr = 30;
    sponsored = 20;
    organic = 50;
  }
  return { qrPct: qr, sponsoredPct: sponsored, organicPct: organic };
}

function truthyFlag(v) {
  return v === true || v === 1 || v === "1";
}

/** Bucket for a buyer product row (shop flags + mallSponsored). */
export function mallRankBucket(product, mode) {
  const shop = product?.shop || {};
  if (truthyFlag(shop.mallQrShop) || truthyFlag(product?.mallQrShop)) {
    return "qr";
  }
  if (
    mode === "full" &&
    (truthyFlag(shop.mallSupported) || truthyFlag(product?.mallSupported))
  ) {
    return "supported";
  }
  if (truthyFlag(product?.mallSponsored)) return "sponsored";
  return "organic";
}

function updatedAtMs(p) {
  const t = p?.updatedAt ? new Date(p.updatedAt).getTime() : 0;
  return Number.isFinite(t) ? t : 0;
}

function sortFresh(list) {
  return [...list].sort((a, b) => {
    const d = updatedAtMs(b) - updatedAtMs(a);
    if (d) return d;
    return String(a.id || "").localeCompare(String(b.id || ""));
  });
}

function hashStr(s) {
  let h = 2166136261;
  const str = String(s || "");
  for (let i = 0; i < str.length; i += 1) {
    h ^= str.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return h >>> 0;
}

function daySeed() {
  const d = new Date();
  return `${d.getUTCFullYear()}-${d.getUTCMonth() + 1}-${d.getUTCDate()}`;
}

/** Date-stable rotate so pagination stays consistent within a UTC day. */
function rotateStable(list, seed) {
  if (!Array.isArray(list) || list.length <= 1) return list || [];
  const n = hashStr(seed) % list.length;
  if (!n) return list;
  return list.slice(n).concat(list.slice(0, n));
}

function splitBuckets(products, mode) {
  const buckets = {
    qr: [],
    supported: [],
    sponsored: [],
    organic: [],
  };
  for (const p of products) {
    const b = mallRankBucket(p, mode);
    buckets[b].push(p);
  }
  buckets.qr = sortFresh(buckets.qr);
  buckets.supported = sortFresh(buckets.supported);
  buckets.sponsored = sortFresh(buckets.sponsored);
  buckets.organic = sortFresh(buckets.organic);
  return buckets;
}

function redistributeWeights(pcts, queues) {
  const keys = ["qr", "sponsored", "organic"];
  const live = keys.filter((k) => queues[k].length > 0);
  const raw = {
    qr: pcts.qrPct,
    sponsored: pcts.sponsoredPct,
    organic: pcts.organicPct,
  };
  if (!live.length) return { qr: 0, sponsored: 0, organic: 0 };
  const liveSum = live.reduce((s, k) => s + raw[k], 0);
  const out = { qr: 0, sponsored: 0, organic: 0 };
  if (liveSum <= 0) {
    const even = 100 / live.length;
    for (const k of live) out[k] = even;
    return out;
  }
  for (const k of live) out[k] = (raw[k] / liveSum) * 100;
  return out;
}

export function rankBalanced(products, pcts, seed = daySeed()) {
  const buckets = splitBuckets(products, "balanced");
  const queues = {
    qr: rotateStable(buckets.qr, `${seed}:qr`),
    sponsored: rotateStable(buckets.sponsored, `${seed}:sponsored`),
    organic: rotateStable(buckets.organic, `${seed}:organic`),
  };
  const out = [];
  if (queues.qr.length) out.push(queues.qr.shift());

  const keys = ["qr", "sponsored", "organic"];
  const acc = { qr: 0, sponsored: 0, organic: 0 };
  while (queues.qr.length || queues.sponsored.length || queues.organic.length) {
    const weights = redistributeWeights(pcts, queues);
    let pick = null;
    let best = -Infinity;
    for (const k of keys) {
      if (!queues[k].length) continue;
      acc[k] += weights[k];
      if (acc[k] > best) {
        best = acc[k];
        pick = k;
      }
    }
    if (!pick) break;
    acc[pick] -= 100;
    out.push(queues[pick].shift());
  }
  return out;
}

export function rankFull(products) {
  const buckets = splitBuckets(products, "full");
  return [
    ...buckets.qr,
    ...buckets.supported,
    ...buckets.sponsored,
    ...buckets.organic,
  ];
}

export function rankMallProducts(products, config) {
  const mode = normalizeMallRankMode(config?.mode);
  const list = Array.isArray(products) ? products : [];
  if (mode === "balanced") {
    return rankBalanced(list, normalizeRankPercents(config));
  }
  if (mode === "full") return rankFull(list);
  return sortFresh(list);
}

export async function loadMallRankingConfig(override = null) {
  await ensureMallRankingSchema().catch(() => {});
  let row = null;
  try {
    row = await prisma.platformSettings.findUnique({
      where: { id: "default" },
    });
  } catch {
    row = null;
  }
  const saved = {
    mode: normalizeMallRankMode(row?.mallRankingMode),
    ...normalizeRankPercents({
      qrPct: row?.mallRankQrPct,
      sponsoredPct: row?.mallRankSponsoredPct,
      organicPct: row?.mallRankOrganicPct,
    }),
  };
  if (!override || typeof override !== "object") return saved;
  const mode =
    override.mode != null ? normalizeMallRankMode(override.mode) : saved.mode;
  const pcts = normalizeRankPercents({
    qrPct: override.qrPct ?? override.mallRankQrPct ?? saved.qrPct,
    sponsoredPct:
      override.sponsoredPct ??
      override.mallRankSponsoredPct ??
      saved.sponsoredPct,
    organicPct:
      override.organicPct ?? override.mallRankOrganicPct ?? saved.organicPct,
  });
  return { mode, ...pcts };
}

/**
 * Rank mall-wide buyer products then slice a page.
 * Caller keeps the existing Normal skip/take + App diversify path.
 */
const mallShopGate = {
  status: "approved",
  listed: true,
  websitePublished: true,
  OR: [
    { features: null },
    { features: { listingMode: { not: "portfolio" } } },
  ],
};

/** Same buyer gates as mall / App catalog lists (no shop/search/deal filters). */
export function mallBuyerCatalogWhere(channel) {
  const ch = channel === "app" ? "app" : "marketplace";
  return {
    AND: [
      { ...sellChannelWhere(ch) },
      buyerStockWhere(),
      {
        AND: [{ categoryId: { not: null } }, { categoryId: { not: "" } }],
      },
      { shop: mallShopGate },
    ],
  };
}

export function applyMallRankDraft(products, draft) {
  if (!draft || typeof draft !== "object") return products;
  const qrIds = Array.isArray(draft.qrShopIds)
    ? new Set(draft.qrShopIds.map((id) => String(id)))
    : null;
  const supportedIds = Array.isArray(draft.supportedShopIds)
    ? new Set(draft.supportedShopIds.map((id) => String(id)))
    : null;
  const sponsoredIds = Array.isArray(draft.sponsoredProductIds)
    ? new Set(draft.sponsoredProductIds.map((id) => String(id)))
    : null;
  if (!qrIds && !supportedIds && !sponsoredIds) return products;
  return products.map((p) => {
    const shopId = String(p.shopId || p.shop?.id || "");
    const qr = qrIds ? qrIds.has(shopId) : truthyFlag(p.shop?.mallQrShop);
    const supported = qr
      ? false
      : supportedIds
        ? supportedIds.has(shopId)
        : truthyFlag(p.shop?.mallSupported);
    const sponsored = sponsoredIds
      ? sponsoredIds.has(String(p.id))
      : truthyFlag(p.mallSponsored);
    return {
      ...p,
      mallSponsored: sponsored,
      shop: {
        ...(p.shop || {}),
        mallQrShop: qr,
        mallSupported: supported,
      },
    };
  });
}

export async function fetchRankedBuyerPage({
  where,
  skip,
  limit,
  config,
}) {
  const cfg = config || (await loadMallRankingConfig());
  const products = await findBuyerProducts({
    where,
    orderBy: { updatedAt: "desc" },
    take: RANK_FETCH_CAP,
  });
  const ranked = rankMallProducts(products, cfg);
  const pageRows = ranked.slice(skip, skip + limit);
  return {
    config: cfg,
    products: pageRows,
    rankedTotal: ranked.length,
    capped: products.length >= RANK_FETCH_CAP,
  };
}
