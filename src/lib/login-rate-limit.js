/**
 * In-memory login rate limits — protect Admin (and optionally other portals)
 * from password spraying. Resets on process restart; fine for a single Node host.
 *
 * Env (optional):
 *   LOGIN_RATE_ADMIN_MAX=5          failed attempts per login id / window
 *   LOGIN_RATE_ADMIN_IP_MAX=30      admin login POSTs per IP / window
 *   LOGIN_RATE_ADMIN_WINDOW_MS=900000   15 minutes
 */

function envInt(name, fallback) {
  const n = Number(process.env[name]);
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : fallback;
}

const ADMIN_MAX_FAILS = () => envInt("LOGIN_RATE_ADMIN_MAX", 5);
const ADMIN_IP_MAX = () => envInt("LOGIN_RATE_ADMIN_IP_MAX", 30);
const ADMIN_WINDOW_MS = () => envInt("LOGIN_RATE_ADMIN_WINDOW_MS", 15 * 60 * 1000);

/** @type {Map<string, { count: number, resetAt: number }>} */
const buckets = new Map();

let lastSweep = 0;

function sweep(now) {
  if (now - lastSweep < 60_000) return;
  lastSweep = now;
  for (const [k, v] of buckets) {
    if (v.resetAt <= now) buckets.delete(k);
  }
}

function touch(key, windowMs) {
  const now = Date.now();
  sweep(now);
  let row = buckets.get(key);
  if (!row || row.resetAt <= now) {
    row = { count: 0, resetAt: now + windowMs };
    buckets.set(key, row);
  }
  return row;
}

export function clientIp(req) {
  const xf = String(req.headers["x-forwarded-for"] || "")
    .split(",")[0]
    .trim();
  return xf || String(req.socket?.remoteAddress || "").slice(0, 64) || "unknown";
}

export function isAdminLoginRole(role) {
  const r = String(role || "").trim();
  return r === "admin" || r === "super_admin";
}

function loginKey(login) {
  return String(login || "")
    .trim()
    .toLowerCase()
    .slice(0, 120);
}

/**
 * Call before checking password when role is admin.
 * @returns {{ ok: true } | { ok: false, retryAfterSec: number, message: string }}
 */
export function checkAdminLoginRateLimit(req, login) {
  const windowMs = ADMIN_WINDOW_MS();
  const ip = clientIp(req);
  const id = loginKey(login);

  const ipRow = touch(`admin:ip:${ip}`, windowMs);
  if (ipRow.count >= ADMIN_IP_MAX()) {
    const retryAfterSec = Math.max(
      1,
      Math.ceil((ipRow.resetAt - Date.now()) / 1000),
    );
    return {
      ok: false,
      retryAfterSec,
      message: `Too many Admin sign-in attempts from this network. Try again in ${retryAfterSec}s.`,
    };
  }

  if (id) {
    const failRow = touch(`admin:fail:${id}`, windowMs);
    if (failRow.count >= ADMIN_MAX_FAILS()) {
      const retryAfterSec = Math.max(
        1,
        Math.ceil((failRow.resetAt - Date.now()) / 1000),
      );
      return {
        ok: false,
        retryAfterSec,
        message: `Too many failed Admin sign-ins for this account. Try again in ${retryAfterSec}s.`,
      };
    }
  }

  return { ok: true };
}

/** Count every Admin login POST toward the IP budget (success or fail). */
export function recordAdminLoginAttempt(req) {
  const windowMs = ADMIN_WINDOW_MS();
  const ip = clientIp(req);
  const row = touch(`admin:ip:${ip}`, windowMs);
  row.count += 1;
}

/** Failed password / wrong role / inactive — lock the login id. */
export function recordAdminLoginFailure(login) {
  const id = loginKey(login);
  if (!id) return;
  const row = touch(`admin:fail:${id}`, ADMIN_WINDOW_MS());
  row.count += 1;
}

/** Clear failure bucket after a successful Admin sign-in. */
export function clearAdminLoginFailures(login) {
  const id = loginKey(login);
  if (!id) return;
  buckets.delete(`admin:fail:${id}`);
}
