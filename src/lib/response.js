export function ok(res, data = null, meta = undefined) {
  return res.json({ ok: true, data, ...(meta ? { meta } : {}) });
}

export function fail(res, status, message, code = undefined, details = undefined) {
  return res.status(status).json({
    ok: false,
    error: {
      message,
      ...(code ? { code } : {}),
      ...(details && typeof details === "object" ? { details } : {}),
    },
  });
}

/** Stable English stock copy — clients localize via code / parse. */
export function insufficientStockMessage(productName, available) {
  const name = String(productName || "item").trim() || "item";
  const n = Math.max(0, Math.floor(Number(available) || 0));
  return `Not enough stock for ${name}. You can order up to ${n}.`;
}

export function failInsufficientStock(res, productName, available, productId) {
  const name = String(productName || "item").trim() || "item";
  const n = Math.max(0, Math.floor(Number(available) || 0));
  const id = productId != null ? String(productId).trim() : "";
  return fail(res, 400, insufficientStockMessage(name, n), "insufficient_stock", {
    productName: name,
    available: n,
    ...(id ? { productId: id } : {}),
  });
}
