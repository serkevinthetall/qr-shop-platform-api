/**
 * Login devices / AuthSession — server-side revoke for JWTs with jti.
 */
import crypto from "crypto";
import { prisma } from "./prisma.js";
import { ensureAuthSessionTable } from "./ensure-schema.js";

function clientIp(req) {
  const xf = String(req.headers["x-forwarded-for"] || "").split(",")[0].trim();
  return xf || String(req.socket?.remoteAddress || "").slice(0, 64) || null;
}

export function deviceLabelFromRequest(req, clientLabel) {
  const custom = String(clientLabel || "").trim().slice(0, 120);
  if (custom) return custom;
  const ua = String(req.headers["user-agent"] || "");
  if (!ua) return "Unknown device";
  if (/iPhone|iPad/i.test(ua)) return "Apple device";
  if (/Android/i.test(ua)) return "Android device";
  if (/Macintosh|Mac OS/i.test(ua)) return "Mac browser";
  if (/Windows/i.test(ua)) return "Windows browser";
  if (/Linux/i.test(ua)) return "Linux browser";
  return ua.slice(0, 80);
}

/** Create a session row and return its id (JWT jti). */
export async function createAuthSession(req, userId, clientLabel) {
  await ensureAuthSessionTable();
  const id = crypto.randomBytes(16).toString("hex");
  const ua = String(req.headers["user-agent"] || "").slice(0, 500) || null;
  const ip = clientIp(req);
  const deviceLabel = deviceLabelFromRequest(req, clientLabel);
  const now = new Date();
  await prisma.$executeRawUnsafe(
    `INSERT INTO \`AuthSession\`
      (\`id\`, \`userId\`, \`deviceLabel\`, \`userAgent\`, \`ip\`, \`createdAt\`, \`lastSeenAt\`, \`revokedAt\`)
     VALUES (?, ?, ?, ?, ?, ?, ?, NULL)`,
    id,
    userId,
    deviceLabel,
    ua,
    ip,
    now,
    now,
  );
  return { id, deviceLabel };
}

/**
 * Lookup JWT jti in AuthSession.
 * - active: row exists, not revoked
 * - revoked: row exists with revokedAt
 * - missing: no row (never treat as logout — heal or fail-open)
 */
export async function getAuthSessionStatus(jti) {
  if (!jti) return "missing";
  await ensureAuthSessionTable();
  const rows = await prisma.$queryRawUnsafe(
    `SELECT \`revokedAt\` FROM \`AuthSession\` WHERE \`id\` = ? LIMIT 1`,
    String(jti),
  );
  if (!Array.isArray(rows) || rows.length === 0) return "missing";
  return rows[0].revokedAt == null ? "active" : "revoked";
}

/** @deprecated prefer getAuthSessionStatus — missing row is not "inactive". */
export async function isAuthSessionActive(jti) {
  return (await getAuthSessionStatus(jti)) === "active";
}

/**
 * Re-insert a lost AuthSession row for a still-valid JWT jti.
 * Prevents mid-work kickouts after DB restore / table recreate.
 */
export async function healAuthSession(req, jti, userId) {
  if (!jti || !userId) return;
  await ensureAuthSessionTable();
  const ua = String(req?.headers?.["user-agent"] || "").slice(0, 500) || null;
  const ip = req ? clientIp(req) : null;
  const deviceLabel = req
    ? deviceLabelFromRequest(req)
    : "Restored session";
  const now = new Date();
  await prisma.$executeRawUnsafe(
    `INSERT INTO \`AuthSession\`
      (\`id\`, \`userId\`, \`deviceLabel\`, \`userAgent\`, \`ip\`, \`createdAt\`, \`lastSeenAt\`, \`revokedAt\`)
     VALUES (?, ?, ?, ?, ?, ?, ?, NULL)
     ON DUPLICATE KEY UPDATE
       \`revokedAt\` = IF(\`revokedAt\` IS NULL, \`revokedAt\`, NULL),
       \`lastSeenAt\` = VALUES(\`lastSeenAt\`)`,
    String(jti),
    String(userId),
    deviceLabel,
    ua,
    ip,
    now,
    now,
  );
}

const touchThrottle = new Map();

export async function touchAuthSession(jti) {
  if (!jti) return;
  const key = String(jti);
  const now = Date.now();
  const last = touchThrottle.get(key) || 0;
  if (now - last < 60_000) return;
  touchThrottle.set(key, now);
  try {
    await ensureAuthSessionTable();
    await prisma.$executeRawUnsafe(
      `UPDATE \`AuthSession\` SET \`lastSeenAt\` = CURRENT_TIMESTAMP(3)
       WHERE \`id\` = ? AND \`revokedAt\` IS NULL`,
      key,
    );
  } catch {
    /* ignore */
  }
}

/** End every device session for this account (staff remove / deactivate). */
export async function revokeAllUserAuthSessions(userId) {
  const id = String(userId || "").trim();
  if (!id) return;
  await ensureAuthSessionTable();
  await prisma.$executeRawUnsafe(
    `UPDATE \`AuthSession\` SET \`revokedAt\` = CURRENT_TIMESTAMP(3)
     WHERE \`userId\` = ? AND \`revokedAt\` IS NULL`,
    id,
  );
}

export async function revokeAuthSession(id, { userId } = {}) {
  await ensureAuthSessionTable();
  if (userId) {
    await prisma.$executeRawUnsafe(
      `UPDATE \`AuthSession\` SET \`revokedAt\` = CURRENT_TIMESTAMP(3)
       WHERE \`id\` = ? AND \`userId\` = ? AND \`revokedAt\` IS NULL`,
      String(id),
      String(userId),
    );
  } else {
    await prisma.$executeRawUnsafe(
      `UPDATE \`AuthSession\` SET \`revokedAt\` = CURRENT_TIMESTAMP(3)
       WHERE \`id\` = ? AND \`revokedAt\` IS NULL`,
      String(id),
    );
  }
}

function mapRow(row, currentJti) {
  return {
    id: row.id,
    userId: row.userId,
    userName: row.userName || null,
    userEmail: row.userEmail || null,
    userRole: row.userRole || null,
    deviceLabel: row.deviceLabel || "Device",
    ip: row.ip || null,
    createdAt:
      row.createdAt instanceof Date
        ? row.createdAt.toISOString()
        : String(row.createdAt),
    lastSeenAt:
      row.lastSeenAt instanceof Date
        ? row.lastSeenAt.toISOString()
        : String(row.lastSeenAt),
    current: Boolean(currentJti && row.id === currentJti),
  };
}

/** Active sessions for one user. */
export async function listUserAuthSessions(userId, currentJti) {
  await ensureAuthSessionTable();
  const rows = await prisma.$queryRawUnsafe(
    `SELECT \`id\`, \`userId\`, \`deviceLabel\`, \`ip\`, \`createdAt\`, \`lastSeenAt\`
     FROM \`AuthSession\`
     WHERE \`userId\` = ? AND \`revokedAt\` IS NULL
     ORDER BY \`lastSeenAt\` DESC
     LIMIT 50`,
    String(userId),
  );
  return (Array.isArray(rows) ? rows : []).map((r) => mapRow(r, currentJti));
}

/** Active sessions for admin / super_admin accounts (Admin portal devices). */
export async function listAdminAuthSessions(currentJti) {
  await ensureAuthSessionTable();
  const rows = await prisma.$queryRawUnsafe(
    `SELECT s.\`id\`, s.\`userId\`, s.\`deviceLabel\`, s.\`ip\`, s.\`createdAt\`, s.\`lastSeenAt\`,
            u.\`name\` AS userName, u.\`email\` AS userEmail, u.\`role\` AS userRole
     FROM \`AuthSession\` s
     INNER JOIN \`User\` u ON u.\`id\` = s.\`userId\`
     WHERE s.\`revokedAt\` IS NULL
       AND u.\`role\` IN ('admin', 'super_admin')
     ORDER BY s.\`lastSeenAt\` DESC
     LIMIT 100`,
  );
  return (Array.isArray(rows) ? rows : []).map((r) => mapRow(r, currentJti));
}
