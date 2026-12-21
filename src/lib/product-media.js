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

/** Shared family cover: gallery first, else the photo most variants still use. */
export function familySharedCover(members) {
  const list = Array.isArray(members) ? members : [];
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
  return bestN > 1 ? best : photos[0];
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
