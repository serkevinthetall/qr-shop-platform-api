import { prisma } from "./prisma.js";
import { townshipLabel } from "./township.js";

/**
 * Unpack ShopDelivery.zonesJson (legacy array or { zones, expressStates }).
 */
export function unpackZonesJson(zonesJson) {
  if (Array.isArray(zonesJson)) {
    return { zones: zonesJson.filter(Boolean), expressStates: [] };
  }
  if (zonesJson && typeof zonesJson === "object") {
    const zones = Array.isArray(zonesJson.zones) ? zonesJson.zones.filter(Boolean) : [];
    const expressStates = Array.isArray(zonesJson.expressStates)
      ? zonesJson.expressStates.filter(Boolean)
      : [];
    return { zones, expressStates };
  }
  return { zones: [], expressStates: [] };
}

/** Pack for DB write — always object shape so Express states survive. */
export function packZonesJson(zones, expressStates) {
  return {
    zones: Array.isArray(zones) ? zones : [],
    expressStates: Array.isArray(expressStates) ? expressStates : [],
  };
}

/**
 * Merchant zone fee for a published township.
 * Same rule as Marketplace getDeliveryFeeForTownship().
 */
export async function getDeliveryFeeForTownship(shopId, townshipId) {
  if (!shopId || !townshipId) return null;
  const delivery = await prisma.shopDelivery.findUnique({ where: { shopId } });
  if (!delivery?.deliveryEnabled) return null;
  const { zones } = unpackZonesJson(delivery.zonesJson);
  const hit = zones.find((z) => z && z.townshipId === townshipId);
  if (!hit) return null;
  const township = await prisma.township.findUnique({ where: { id: townshipId } });
  if (!township?.active) return null;
  return Math.max(0, Math.floor(Number(hit.feeKs) || 0));
}

export async function enrichZones(zonesOrJson) {
  const zones = Array.isArray(zonesOrJson)
    ? zonesOrJson
    : unpackZonesJson(zonesOrJson).zones;
  const ids = [
    ...new Set(zones.map((z) => z?.townshipId).filter(Boolean)),
  ];
  const found = ids.length
    ? await prisma.township.findMany({ where: { id: { in: ids } } })
    : [];
  const byId = new Map(found.map((t) => [t.id, t]));
  const out = [];
  for (const z of zones) {
    if (!z?.townshipId) continue;
    const t = byId.get(z.townshipId);
    out.push({
      townshipId: z.townshipId,
      feeKs: Math.max(0, Math.floor(Number(z.feeKs) || 0)),
      name: t ? townshipLabel(t) : z.townshipId,
      nameMm: t?.nameMm || undefined,
      state: t?.state || undefined,
      postalCode: t?.postalCode || undefined,
      active: Boolean(t?.active),
    });
  }
  return out;
}

function normalizeStateKey(state) {
  return String(state || "")
    .trim()
    .toLowerCase()
    .replace(/\s*\(mm\)\s*$/i, "")
    .replace(/\s+/g, " ");
}

export function statesMatch(a, b) {
  const na = normalizeStateKey(a);
  const nb = normalizeStateKey(b);
  if (!na || !nb) return false;
  return na === nb;
}

/**
 * Resolve CRM state from shop.township tip and/or location line.
 * Location examples: "XYZ Road · Ahmar, Ayeyarwady" / "…, Hlaing, Yangon"
 */
async function resolveStateFromShopCrm(shop) {
  const tip = String(shop?.township || "").trim();
  const location = String(shop?.location || "").trim();

  const all = await prisma.township.findMany({
    where: { active: true },
    select: { id: true, state: true, name: true, nameEn: true, nameMm: true },
    take: 800,
  });

  const matchTip = (raw) => {
    const tipNorm = normalizeStateKey(raw);
    if (!tipNorm) return null;
    const byId = all.find((t) => t.id === raw);
    if (byId?.state) return byId.state;
    for (const t of all) {
      if (statesMatch(t.state, raw)) return t.state;
      const names = [t.name, t.nameEn, t.nameMm].filter(Boolean);
      if (names.some((n) => normalizeStateKey(n) === tipNorm)) return t.state;
    }
    return null;
  };

  if (tip) {
    const fromTip = matchTip(tip);
    if (fromTip) return fromTip;
  }

  if (location) {
    /** Prefer trailing ", State" (strip postal digits). */
    const tail = location.split("·").pop() || location;
    const m = tail.match(/,\s*([^,]+?)(?:\s+\d{3,6})?\s*$/);
    if (m?.[1]) {
      const fromLoc = matchTip(m[1].trim());
      if (fromLoc) return fromLoc;
    }
    /** Distinct states — match any state label present in the location. */
    const seen = new Set();
    for (const t of all) {
      const key = normalizeStateKey(t.state);
      if (!key || seen.has(key)) continue;
      seen.add(key);
      const label = normalizeStateKey(String(t.state).replace(/\s*\(MM\)\s*$/i, ""));
      if (label.length >= 4 && normalizeStateKey(location).includes(label)) {
        return t.state;
      }
    }
  }
  return null;
}

function majorityZoneState(zonesWithState) {
  const counts = new Map();
  for (const state of zonesWithState) {
    if (!state) continue;
    counts.set(state, (counts.get(state) || 0) + 1);
  }
  let best = null;
  let bestN = -1;
  for (const [state, n] of counts) {
    if (n > bestN) {
      best = state;
      bestN = n;
    }
  }
  return best;
}

/**
 * Shop "home" state for same-state pickup:
 * 1) Shop CRM address (township / location) — authoritative
 * 2) Else majority state among delivery zones (legacy fallback)
 * 3) Else null
 */
export async function getShopHomeState(shopId) {
  if (!shopId) return null;
  const shop = await prisma.shop.findUnique({
    where: { id: shopId },
    include: { delivery: true },
  });
  if (!shop) return null;

  const crm = await resolveStateFromShopCrm(shop);
  if (crm) return crm;

  const { zones } = unpackZonesJson(shop.delivery?.zonesJson);
  const zoneStates = [];
  for (const z of zones) {
    if (!z?.townshipId) continue;
    const t = await prisma.township.findUnique({ where: { id: z.townshipId } });
    if (t?.state) zoneStates.push(t.state);
  }
  return majorityZoneState(zoneStates);
}

/** Normalize Express state rows: [{ state, feeKs }]. */
export function parseExpressStates(rows) {
  const list = Array.isArray(rows) ? rows : [];
  const out = [];
  const seen = new Set();
  for (const row of list) {
    const state = String(row?.state || "").trim();
    if (!state) continue;
    const key = normalizeStateKey(state);
    if (!key || seen.has(key)) continue;
    seen.add(key);
    out.push({
      state,
      feeKs: Math.max(0, Math.floor(Number(row.feeKs) || 0)),
    });
  }
  return out;
}

/**
 * Express fee by buyer state (merchant must add that CRM state).
 */
export async function getExpressFeeForState(shopId, buyerState) {
  if (!shopId || !buyerState) return null;
  const delivery = await prisma.shopDelivery.findUnique({ where: { shopId } });
  if (!delivery?.expressEnabled) return null;
  const { expressStates } = unpackZonesJson(delivery.zonesJson);
  const states = parseExpressStates(expressStates);
  const hit = states.find((s) => statesMatch(s.state, buyerState));
  if (!hit) return null;
  return hit.feeKs;
}

/**
 * Resolve what Marketplace / QR App may offer for a buyer township.
 *
 * - Delivery: township is in the shop’s local zones.
 * - Express: only when Delivery does NOT cover this township, and buyer
 *   state is on the shop’s express list.
 * - Pickup: same CRM state as shop home only (not merely in local zones).
 * - contactShop: township known but no Delivery / Express / Pickup.
 */
export async function resolveDeliveryOptions(shopId, buyerTownshipId) {
  const delivery = await prisma.shopDelivery.findUnique({ where: { shopId } });
  const pickupEnabled = delivery?.pickupEnabled !== false;
  const deliveryEnabled = Boolean(delivery?.deliveryEnabled);
  const expressEnabled = Boolean(delivery?.expressEnabled);
  const homeState = await getShopHomeState(shopId);

  let buyerState = null;
  if (buyerTownshipId) {
    const t = await prisma.township.findUnique({ where: { id: buyerTownshipId } });
    buyerState = t?.state || null;
  }

  const sameState =
    homeState && buyerState ? statesMatch(homeState, buyerState) : null;
  const zoneFee =
    deliveryEnabled && buyerTownshipId
      ? await getDeliveryFeeForTownship(shopId, buyerTownshipId)
      : null;
  const inZone = zoneFee != null;
  const expressFee =
    expressEnabled && buyerState
      ? await getExpressFeeForState(shopId, buyerState)
      : null;
  const inExpressState = expressFee != null;

  const canDelivery = deliveryEnabled && inZone;
  /** Express fills gaps — never alongside Delivery for the same township. */
  const canExpress = expressEnabled && inExpressState && !inZone;
  /**
   * Pickup only when buyer state matches shop home state.
   * In-zone alone is not enough (e.g. Yangon zone ≠ Ayeyarwady/Shan shop).
   */
  const canPickup = pickupEnabled && sameState === true;

  const contactShop = Boolean(buyerTownshipId) && !canDelivery && !canExpress && !canPickup;

  return {
    homeState,
    buyerState,
    sameState,
    inZone,
    inExpressState,
    pickupEnabled,
    deliveryEnabled,
    expressEnabled,
    canPickup,
    canDelivery,
    canExpress,
    deliveryFeeKs: canDelivery ? zoneFee : null,
    expressFeeKs: canExpress ? expressFee : null,
    contactShop,
  };
}
