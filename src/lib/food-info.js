/**
 * Optional per-SKU additional info sheet (food fields or custom sections).
 * Stored as Product.foodInfoJson — omitted from buyer payloads when disabled.
 */

function trimStr(v) {
  return String(v ?? "").trim();
}

function parseSections(raw) {
  if (!Array.isArray(raw)) return [];
  return raw
    .slice(0, 12)
    .map((row) => {
      if (!row || typeof row !== "object") return null;
      const title = trimStr(row.title);
      const body = trimStr(row.body);
      if (!title && !body) return null;
      return { title, body };
    })
    .filter(Boolean);
}

/**
 * @param {unknown} raw
 */
export function parseFoodInfo(raw) {
  let o = raw;
  if (typeof raw === "string" && raw.trim()) {
    try {
      o = JSON.parse(raw);
    } catch {
      o = null;
    }
  }
  if (!o || typeof o !== "object" || Array.isArray(o)) {
    return {
      enabled: false,
      kind: "food",
      ingredientsEn: "",
      ingredientsMy: "",
      allergen: "",
      nutritionServing: "",
      nutritionEnergy: "",
      nutritionFat: "",
      nutritionSodium: "",
      storage: "",
      sections: [],
    };
  }
  const sections = parseSections(o.sections);
  const kind =
    o.kind === "custom" || (sections.length > 0 && o.kind !== "food")
      ? "custom"
      : "food";
  return {
    enabled: o.enabled === true,
    kind,
    ingredientsEn: trimStr(o.ingredientsEn),
    ingredientsMy: trimStr(o.ingredientsMy),
    allergen: trimStr(o.allergen),
    nutritionServing: trimStr(o.nutritionServing),
    nutritionEnergy: trimStr(o.nutritionEnergy),
    nutritionFat: trimStr(o.nutritionFat),
    nutritionSodium: trimStr(o.nutritionSodium),
    storage: trimStr(o.storage),
    sections,
  };
}

function hasFoodContent(info) {
  return Boolean(
    info.ingredientsEn ||
      info.ingredientsMy ||
      info.allergen ||
      info.nutritionServing ||
      info.nutritionEnergy ||
      info.nutritionFat ||
      info.nutritionSodium ||
      info.storage,
  );
}

function hasCustomContent(info) {
  return (info.sections || []).some((s) => s.title || s.body);
}

/** Merchant API / editor: always return the object (enabled may be false). */
export function foodInfoForMerchant(p) {
  return parseFoodInfo(p?.foodInfoJson ?? p?.foodInfo);
}

/**
 * Buyer surfaces: only when enabled and at least one field has text.
 * @returns {object|undefined}
 */
export function foodInfoForBuyer(p) {
  const info = parseFoodInfo(p?.foodInfoJson ?? p?.foodInfo);
  if (!info.enabled) return undefined;
  if (info.kind === "custom") {
    if (!hasCustomContent(info)) return undefined;
    return {
      enabled: true,
      kind: "custom",
      sections: info.sections,
    };
  }
  if (!hasFoodContent(info)) return undefined;
  return {
    enabled: true,
    kind: "food",
    ingredientsEn: info.ingredientsEn,
    ingredientsMy: info.ingredientsMy,
    allergen: info.allergen,
    nutritionServing: info.nutritionServing,
    nutritionEnergy: info.nutritionEnergy,
    nutritionFat: info.nutritionFat,
    nutritionSodium: info.nutritionSodium,
    storage: info.storage,
  };
}

/** Never persist NULL — Hostinger Prisma P2032 on foodInfoJson. */
const OFF_JSON = JSON.stringify({ enabled: false });

/** Normalize body.foodInfo → foodInfoJson string for Prisma write. */
export function foodInfoWriteJson(bodyFoodInfo) {
  if (bodyFoodInfo === undefined) return undefined;
  if (bodyFoodInfo == null) return OFF_JSON;
  const info = parseFoodInfo(bodyFoodInfo);
  if (!info.enabled) return OFF_JSON;
  if (info.kind === "custom") {
    if (!hasCustomContent(info)) return OFF_JSON;
    return JSON.stringify({
      enabled: true,
      kind: "custom",
      sections: info.sections,
    });
  }
  if (!hasFoodContent(info)) return OFF_JSON;
  return JSON.stringify({
    enabled: true,
    kind: "food",
    ingredientsEn: info.ingredientsEn,
    ingredientsMy: info.ingredientsMy,
    allergen: info.allergen,
    nutritionServing: info.nutritionServing,
    nutritionEnergy: info.nutritionEnergy,
    nutritionFat: info.nutritionFat,
    nutritionSodium: info.nutritionSodium,
    storage: info.storage,
  });
}
