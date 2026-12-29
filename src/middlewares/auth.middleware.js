import jwt from "jsonwebtoken";
import { fail } from "../lib/response.js";
import { prisma } from "../lib/prisma.js";
import {
  STAFF_SUBSCRIPTION_DUE_MESSAGE,
  shopStaffPeriodActive,
} from "../lib/staff-limit.js";
import {
  getAuthSessionStatus,
  healAuthSession,
  touchAuthSession,
} from "../lib/auth-sessions.js";

export function signToken(payload, options = {}) {
  const secret = process.env.JWT_SECRET;
  if (!secret) throw new Error("JWT_SECRET is not set");
  return jwt.sign(payload, secret, {
    expiresIn: options.expiresIn || process.env.JWT_EXPIRES_IN || "7d",
  });
}

function readBearer(req) {
  const header = String(req.headers.authorization || "");
  if (header.startsWith("Bearer ")) return header.slice(7).trim();
  // EventSource cannot set Authorization — allow query token for SSE
  return String(req.query?.access_token || req.query?.token || "").trim();
}

export async function requireAuth(req, res, next) {
  const token = readBearer(req);
  if (!token) return fail(res, 401, "Sign in required", "unauthorized");

  try {
    const secret = process.env.JWT_SECRET;
    if (!secret) return fail(res, 500, "Server auth not configured");
    const payload = jwt.verify(token, secret);
    if (payload.kind === "guest") {
      return fail(res, 403, "Registered account required", "guest_not_allowed");
    }
    // New logins carry jti — only kick when the device was explicitly revoked.
    // Missing AuthSession row: heal (or fail-open) so DB glitches do not wipe mid-work.
    if (payload.jti) {
      try {
        const status = await getAuthSessionStatus(payload.jti);
        if (status === "revoked") {
          return fail(res, 401, "Session ended — sign in again", "session_revoked");
        }
        if (status === "missing" && payload.sub) {
          try {
            await healAuthSession(req, payload.jti, payload.sub);
          } catch (healErr) {
            console.warn(
              "auth session heal",
              String(healErr?.message || healErr).slice(0, 160),
            );
          }
        } else if (status === "active") {
          void touchAuthSession(payload.jti);
        }
      } catch (err) {
        console.warn("auth session check", String(err?.message || err).slice(0, 160));
      }
    }
    if (payload.role === "staff" && payload.sub) {
      const staff = await prisma.user.findUnique({
        where: { id: payload.sub },
        select: { role: true, active: true, shopId: true },
      });
      if (!staff || staff.role !== "staff" || staff.active === false) {
        return fail(res, 401, "Session ended — sign in again", "session_revoked");
      }
      if (!(await shopStaffPeriodActive(staff.shopId))) {
        return fail(
          res,
          401,
          STAFF_SUBSCRIPTION_DUE_MESSAGE,
          "staff_subscription_due",
        );
      }
    }
    req.user = payload;
    req.authKind = "user";
    return next();
  } catch {
    return fail(res, 401, "Invalid or expired token", "unauthorized");
  }
}

/** Attach req.user when Bearer is a registered user; never 401 (public routes). */
export function optionalAuth(req, _res, next) {
  const token = readBearer(req);
  if (!token) return next();
  try {
    const secret = process.env.JWT_SECRET;
    if (!secret) return next();
    const payload = jwt.verify(token, secret);
    if (payload.kind !== "guest") {
      req.user = payload;
      req.authKind = "user";
    }
  } catch {
    /* ignore bad token on public catalog */
  }
  return next();
}

/** Registered user OR one-time guest JWT */
export function requireUserOrGuest(req, res, next) {
  const token = readBearer(req);
  if (!token) return fail(res, 401, "Sign in required", "unauthorized");

  try {
    const secret = process.env.JWT_SECRET;
    if (!secret) return fail(res, 500, "Server auth not configured");
    const payload = jwt.verify(token, secret);
    if (payload.kind === "guest") {
      req.guest = payload;
      req.authKind = "guest";
      return next();
    }
    req.user = payload;
    req.authKind = "user";
    return next();
  } catch {
    return fail(res, 401, "Invalid or expired token", "unauthorized");
  }
}

export function requireGuest(req, res, next) {
  const token = readBearer(req);
  if (!token) return fail(res, 401, "Guest session required", "unauthorized");

  try {
    const secret = process.env.JWT_SECRET;
    if (!secret) return fail(res, 500, "Server auth not configured");
    const payload = jwt.verify(token, secret);
    if (payload.kind !== "guest") {
      return fail(res, 403, "Guest QR session required", "not_guest");
    }
    req.guest = payload;
    req.authKind = "guest";
    return next();
  } catch {
    return fail(res, 401, "Invalid or expired guest token", "unauthorized");
  }
}

export function requireRole(...roles) {
  return (req, res, next) => {
    if (!req.user) return fail(res, 401, "Sign in required", "unauthorized");
    const role = req.user.role;
    // Admin portal: "admin" gate also allows super_admin
    const expanded = roles.includes("admin")
      ? [...new Set([...roles, "super_admin"])]
      : roles;
    if (!expanded.includes(role)) {
      return fail(res, 403, "Not allowed for this role", "forbidden");
    }
    return next();
  };
}
