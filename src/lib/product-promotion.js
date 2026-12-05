/**
 * Buyer-facing deal helpers (mirrors Merchant lib/product-promotion.ts).
 * Source of truth on products: attributesJson.__promotion + baked sale/compareAt.
 */

function parseScheduleMs(raw) {
  if (!raw || typeof raw !== "string" || !raw.trim()) return null;
  const t = Date.parse(raw.trim());
  return Number.isFinite(t) ? t : null;
}

export function parsePromotion(raw) {
  if (!raw) return { kind: "none" };
  let promo = raw;
  if (typeof raw === "string") {
    try {
      promo = JSON.parse(raw);
    } catch {
      return { kind: "none" };
    }
  }
  if (!promo || typeof promo !== "object" || promo.kind === "none") {
    return { kind: "none" };
  }
  if (promo.kind === "percent_off") {
    return {
      kind: "percent_off",
      percent: Number(promo.percent) || undefined,
      percentRetail: Number(promo.percentRetail) || undefined,
      percentWholesale: Number(promo.percentWholesale) || undefined,
      channels: promo.channels,
      startsAt: promo.startsAt,
      endsAt: promo.endsAt,
    };
  }
  if (promo.kind === "amount_off") {
    return {
      kind: "amount_off",
      amountKs: Number(promo.amountKs) || undefined,
      amountRetailKs: Number(promo.amountRetailKs) || undefined,
      amountWholesaleKs: Number(promo.amountWholesaleKs) || undefined,
      channels: promo.channels,
      startsAt: promo.startsAt,
      endsAt: promo.endsAt,
    };
  }
  if (promo.kind === "bogo") {
    return {
      kind: "bogo",
      buyQty: Math.max(1, Math.floor(Number(promo.buyQty) || 1)),
      getQty: Math.max(1, Math.floor(Number(promo.getQty) || 1)),
      startsAt: promo.startsAt,
      endsAt: promo.endsAt,
    };
  }
  return { kind: "none" };
}

export function readPromotionFromAttributes(attributes) {
  if (!attributes || typeof attributes !== "object") return { kind: "none" };
  return parsePromotion(attributes.__promotion);
}

export function isPromotionLive(promo, now = new Date()) {
  const p = parsePromotion(promo);
  if (p.kind === "none") return false;
  const startMs = parseScheduleMs(p.startsAt);
  const endMs = parseScheduleMs(p.endsAt);
  if (startMs == null && endMs == null) return true;
  const t = now.getTime();
  if (startMs != null && t < startMs) return false;
  if (endMs != null && t > endMs) return false;
  return true;
}

/** Display ribbon from a live deal (Admin badge takes priority elsewhere). */
export function promotionBadge(promo) {
  const p = parsePromotion(promo);
  if (p.kind === "none" || !isPromotionLive(p)) return undefined;
  if (p.kind === "percent_off") {
    const r = Math.floor(Number(p.percentRetail ?? p.percent) || 0);
    const w = Math.floor(Number(p.percentWholesale) || 0);
    if (r >= 1 && w >= 1 && r !== w) return `${r}% / ${w}% OFF`;
    if (r >= 1 || w >= 1) return `${r >= 1 ? r : w}% OFF`;
    return undefined;
  }
  if (p.kind === "amount_off") {
    const r = Math.floor(Number(p.amountRetailKs ?? p.amountKs) || 0);
    const w = Math.floor(Number(p.amountWholesaleKs) || 0);
    if (r >= 1 && w >= 1 && r !== w) {
      return `${r.toLocaleString()} / ${w.toLocaleString()} Ks OFF`;
    }
    const one = r >= 1 ? r : w;
    if (one >= 1) return `${one.toLocaleString()} Ks OFF`;
    return undefined;
  }
  if (p.kind === "bogo") {
    return `Buy ${p.buyQty} Get ${p.getQty}`;
  }
  return undefined;
}

export function badgeFromPromotionAttributes(attributes) {
  return promotionBadge(readPromotionFromAttributes(attributes));
}

/**
 * How many units the buyer pays for under Buy X Get Y (retail only).
 * Buy 2 Get 1 (get < buy): every 2 units, 1 is free → qty 2 pay 1; qty 4 pay 2.
 * Buy 1 Get 1 (get >= buy): extra free units → qty 2 pay 1; qty 4 pay 2.
 */
export function payableQty(qty, promo, channel = "b2c") {
  const n = Math.max(0, Math.floor(Number(qty) || 0));
  const p = parsePromotion(promo);
  if (p.kind !== "bogo" || !isPromotionLive(p)) return n;
  if (channel === "b2b") return n;
  const buy = Math.max(1, p.buyQty ?? 1);
  const get = Math.max(1, p.getQty ?? 1);
  if (get < buy) {
    const free = Math.floor(n / buy) * get;
    return Math.max(0, n - free);
  }
  const cycle = buy + get;
  const fullCycles = Math.floor(n / cycle);
  const rem = n % cycle;
  return fullCycles * buy + Math.min(rem, buy);
}

/** Compact promo for app/mall clients (BOGO qty math + badge fallback). */
export function publicPromotionPayload(attributes) {
  const p = readPromotionFromAttributes(attributes);
  if (p.kind === "none" || !isPromotionLive(p)) return undefined;
  if (p.kind === "bogo") {
    return {
      kind: "bogo",
      buyQty: p.buyQty,
      getQty: p.getQty,
      startsAt: p.startsAt || undefined,
      endsAt: p.endsAt || undefined,
    };
  }
  if (p.kind === "percent_off") {
    return {
      kind: "percent_off",
      percentRetail: p.percentRetail || p.percent,
      percentWholesale: p.percentWholesale,
      startsAt: p.startsAt || undefined,
      endsAt: p.endsAt || undefined,
    };
  }
  if (p.kind === "amount_off") {
    return {
      kind: "amount_off",
      amountRetailKs: p.amountRetailKs || p.amountKs,
      amountWholesaleKs: p.amountWholesaleKs,
      startsAt: p.startsAt || undefined,
      endsAt: p.endsAt || undefined,
    };
  }
  return undefined;
}
