/**
 * Product gallery (max 5 photos) + optional video.
 * Cover stays on Product.imageUrl so old apps keep working.
 */

export const MAX_PRODUCT_PHOTOS = 5;
export const MAX_PRODUCT_VIDEO_BYTES = 30 * 1024 * 1024;

export function isPersistableMediaUrl(url) {
  const s = String(url || "").trim();
  if (!s) return false;
  if (/^(blob:|data:|file:)/i.test(s)) return false;
  return /^(https?:\/\/|\/uploads\/)/i.test(s);
}

export function normalizeImageUrls(raw) {
  const list = Array.isArray(raw) ? raw : [];
  const out = [];
  const seen = new Set();
  for (const item of list) {
    const u = String(item || "").trim();
    if (!isPersistableMediaUrl(u) || seen.has(u)) continue;
    seen.add(u);
    out.push(u);
    if (out.length >= MAX_PRODUCT_PHOTOS) break;
  }
  return out;
}

export function parseGalleryJson(raw) {
  if (Array.isArray(raw)) return normalizeImageUrls(raw);
  const s = String(raw || "").trim();
  if (!s || s === "null") return [];
  try {
    return normalizeImageUrls(JSON.parse(s));
  } catch {
    return [];
  }
}

/** Buyer/merchant payload. Old solo products fall back to the single cover photo. */
export function publicImageUrls(p) {
  const stored = parseGalleryJson(p?.galleryJson);
  if (stored.length) return stored;
  const cover = String(p?.imageUrl || "").trim();
  if (!String(p?.templateId || "").trim() && isPersistableMediaUrl(cover)) {
    return [cover];
  }
  return [];
}

export function publicVideoUrl(p) {
  const u = String(p?.videoUrl || "").trim();
  return isPersistableMediaUrl(u) ? u : "";
}

export function publicProductMedia(p) {
  const imageUrls = publicImageUrls(p);
  const videoUrl = publicVideoUrl(p);
  return {
    ...(imageUrls.length ? { imageUrls } : { imageUrls: [] }),
    ...(videoUrl ? { videoUrl } : { videoUrl: "" }),
  };
}

function coverOf(existing) {
  const gallery = parseGalleryJson(existing?.galleryJson);
  if (gallery[0]) return gallery[0];
  return String(existing?.imageUrl || "").trim();
}

function createdMs(row) {
  const raw = row?.createdAt;
  const t = raw instanceof Date ? raw.getTime() : Date.parse(String(raw || ""));
  return Number.isFinite(t) ? t : NaN;
}

function skuIdOf(row) {
  return String(row?.id || row?.productId || "").trim();
}

function isPrismaCuid(id) {
  return /^c[a-z0-9]{24}$/.test(id);
}

function retailOf(row) {
  const n = Number(row?.priceB2cKs ?? row?.priceKs ?? NaN);
  return Number.isFinite(n) && n > 0 ? n : Number.POSITIVE_INFINITY;
}

/** Older / original first. A newly saved variant stays later. */
function compareFamilyAge(a, b) {
  const ta = createdMs(a);
  const tb = createdMs(b);
  if (Number.isFinite(ta) && Number.isFinite(tb) && ta !== tb) return ta - tb;
  if (Number.isFinite(ta) && !Number.isFinite(tb)) return -1;
  if (!Number.isFinite(ta) && Number.isFinite(tb)) return 1;
  const ia = skuIdOf(a);
  const ib = skuIdOf(b);
  const aCuid = isPrismaCuid(ia);
  const bCuid = isPrismaCuid(ib);
  if (aCuid && bCuid && ia !== ib) return ia.localeCompare(ib);
  if (aCuid !== bCuid) return aCuid ? 1 : -1;
  return 0;
}

/** Original / main SKU of a variant family — never a later saved sibling. */
export function familyOriginalMember(members) {
  const list = Array.isArray(members) ? members.filter(Boolean) : [];
  if (!list.length) return null;
  const tid = String(
    list.find((m) => String(m?.templateId || "").trim())?.templateId || "",
  ).trim();
  if (tid.startsWith("tmpl-")) {
    const originId = tid.slice("tmpl-".length);
    const hit = list.find((m) => skuIdOf(m) === originId);
    if (hit) return hit;
  }
  const ranked = [...list].sort(compareFamilyAge);
  const best = ranked[0];
  const tied = ranked.filter((m) => compareFamilyAge(m, best) === 0);
  if (tied.length <= 1) return best;
  /** Same-time seed SKUs use random ids — keep the original listing, not a later pack. */
  return [...tied].sort((a, b) => retailOf(a) - retailOf(b))[0];
}

export function sortFamilyMembersOriginalFirst(members) {
  const list = Array.isArray(members) ? [...members] : [];
  const original = familyOriginalMember(list);
  if (!original) return list;
  const rest = list
    .filter((m) => m !== original)
    .sort(compareFamilyAge);
  return [original, ...rest];
}

/** Shared family cover: original/main gallery first, else the photo most variants still use. */
export function familySharedCover(members) {
  const list = sortFamilyMembersOriginalFirst(members);
  const original = familyOriginalMember(list);
  const originalGallery = parseGalleryJson(original?.galleryJson);
  if (originalGallery[0]) return originalGallery[0];
  const originalUrls = Array.isArray(original?.imageUrls)
    ? normalizeImageUrls(original.imageUrls)
    : [];
  if (originalUrls[0]) return originalUrls[0];
  for (const row of list) {
    const gallery = parseGalleryJson(row?.galleryJson);
    if (gallery[0]) return gallery[0];
    const urls = Array.isArray(row?.imageUrls) ? normalizeImageUrls(row.imageUrls) : [];
    if (urls[0]) return urls[0];
  }
  const photos = list
    .map((row) => String(row?.imageUrl || "").trim())
    .filter((u) => isPersistableMediaUrl(u));
  if (!photos.length) return "";
  const counts = new Map();
  for (const u of photos) counts.set(u, (counts.get(u) || 0) + 1);
  let best = photos[0];
  let bestN = 0;
  for (const [u, n] of counts) {
    if (n > bestN) {
      best = u;
      bestN = n;
    }
  }
  if (bestN > 1) return best;
  const originalPhoto = String(original?.imageUrl || "").trim();
  if (isPersistableMediaUrl(originalPhoto)) return originalPhoto;
  return photos[0];
}

/**
 * Merge gallery / video writes.
 * Old apps send only imageUrl — never wipe extra photos or video.
 */
export function applyProductMediaWrite(existing, body, data) {
  if (!data || typeof data !== "object") return data;
  const src = body && typeof body === "object" ? body : {};
  const hasGallery = Object.prototype.hasOwnProperty.call(src, "imageUrls");
  const hasVideo = Object.prototype.hasOwnProperty.call(src, "videoUrl");
  const hasImage = Object.prototype.hasOwnProperty.call(src, "imageUrl");
  const isFamily = Boolean(
    String(existing?.templateId || src.templateId || data.templateId || "").trim(),
  );

  if (hasGallery) {
    const urls = normalizeImageUrls(src.imageUrls);
    data.galleryJson = JSON.stringify(urls);
    const explicitImage = hasImage
      ? String(src.imageUrl || "").trim()
      : "";
    if (!isFamily) {
      /**
       * Solo cover stays Photo 1. An empty gallery must not wipe a sent
       * imageUrl — create/save can still carry the product photo there.
       */
      if (urls[0]) data.imageUrl = urls[0];
      else if (explicitImage) data.imageUrl = explicitImage;
      else if (!hasImage) data.imageUrl = data.imageUrl ?? null;
    } else if (explicitImage) {
      /** Family SKU keeps its own variant photo. */
      data.imageUrl = explicitImage;
    } else if (!hasImage && !existing) {
      data.imageUrl = urls[0] || null;
    }
  } else if (hasImage && existing && !isFamily) {
    const nextCover = String(src.imageUrl || "").trim() || null;
    const existingGallery = parseGalleryJson(existing.galleryJson);
    if (existingGallery.length) {
      const rest = existingGallery.slice(1).filter((u) => u !== nextCover);
      const nextGallery = nextCover
        ? [nextCover, ...rest].slice(0, MAX_PRODUCT_PHOTOS)
        : rest;
      data.galleryJson = JSON.stringify(nextGallery);
      data.imageUrl = nextGallery[0] || nextCover;
    }
  }

  if (hasVideo) {
    const v = String(src.videoUrl || "").trim();
    data.videoUrl = v && isPersistableMediaUrl(v) ? v : null;
  }

  return data;
}

export function familyMediaPatch(existing, body) {
  const src = body && typeof body === "object" ? body : {};
  const patch = {};
  if (Object.prototype.hasOwnProperty.call(src, "imageUrls")) {
    patch.galleryJson = JSON.stringify(normalizeImageUrls(src.imageUrls));
  }
  if (Object.prototype.hasOwnProperty.call(src, "videoUrl")) {
    const v = String(src.videoUrl || "").trim();
    patch.videoUrl = v && isPersistableMediaUrl(v) ? v : null;
  }
  return {
    patch,
    previousCover: coverOf(existing),
    nextCover: Object.prototype.hasOwnProperty.call(src, "imageUrls")
      ? normalizeImageUrls(src.imageUrls)[0] || ""
      : coverOf(existing),
  };
}

export function familyPreviousCover(existing, members) {
  const gallery = parseGalleryJson(existing?.galleryJson);
  if (gallery[0]) return gallery[0];
  return familySharedCover(members) || coverOf(existing);
}
