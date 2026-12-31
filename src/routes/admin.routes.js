/**
 * QR Shop Admin portal API — overview, merchants, announcements, ads, guides.
 */
import { Router } from "express";
import bcrypt from "bcryptjs";
import { z } from "zod";
import { prisma } from "../lib/prisma.js";
import { ok, fail } from "../lib/response.js";
import { requireAuth, requireRole } from "../middlewares/auth.middleware.js";
import { normalizePhone } from "../lib/phone.js";
import {
  publicAnnouncement,
  toDbFields,
} from "../lib/announcement.js";
import { notifyAnnouncementPublished } from "../lib/announce-notify.js";
import {
  ensureBuiltinPlatformPayments,
  listPlatformPayments,
  mapPlatformPayment,
} from "../lib/platform-payments.js";
import { ensureCategoriesSeeded } from "../lib/categories.js";
import {
  applySystemBadges,
  ensureProductBadgesSeeded,
  invalidateShopBadgeCache,
  normalizeBadgeRule,
} from "../lib/product-badges.js";
import {
  hasViewAccess,
  issueViewAccountOtp,
  listAccountsForAdmin,
  loadAccountDetail,
  otpStatus,
  verifyViewAccountOtp,
} from "../lib/admin-view-otp.js";
import { findAdminProducts, findBuyerProducts } from "../lib/merchant-product.js";
import {
  attachStaffPermissionsList,
  parseStaffPermissions,
} from "../lib/staff-access.js";
import {
  STAFF_LIMIT_MAX,
  countActiveStaff,
  parseStaffLimit,
  readShopStaffLimit,
} from "../lib/staff-limit.js";
import { logShopActivity } from "../lib/shop-activity.js";
import {
  ensureShopStaffLimitColumn,
  ensureStaffPermissionsColumn,
} from "../lib/ensure-schema.js";
import {
  applyMallRankDraft,
  loadMallRankingConfig,
  mallBuyerCatalogWhere,
  mallRankBucket,
  normalizeMallRankMode,
  normalizeRankPercents,
  rankMallProducts,
} from "../lib/mall-ranking.js";
import { ensureMallRankingSchema } from "../lib/ensure-schema.js";
import { toMallProduct } from "../lib/mall-product.js";
import {
  activateSubscriptionData,
  addMonthsIso,
  approvalSubscriptionData,
  needsApprovalSubscriptionHeal,
  normalizePlan,
  patchSubscriptionData,
  resolveSubscription,
  SUB_PERIOD_MONTHS,
  subscriptionPayload,
} from "../lib/shop-subscription.js";
import {
  listAdminAuthSessions,
  revokeAuthSession,
  touchAuthSession,
} from "../lib/auth-sessions.js";

const router = Router();

async function withSubscription(shop) {
  if (shop?.users) await attachStaffPermissionsList(shop.users);
  if (!shop || typeof shop !== "object") return shop;
  const users = Array.isArray(shop.users) ? shop.users : [];
  const owner =
    users.find((u) => u.role === "merchant") ||
    users.find((u) => u.role !== "staff") ||
    null;
  const staff = users
    .filter((u) => u.role === "staff")
    .map((u) => ({
      id: u.id,
      name: u.name,
      email: u.email,
      phone: u.phone,
      active: u.active !== false,
      permissions: parseStaffPermissions(u.staffPermissionsJson),
    }));
  const staffLimitRaw = Number(shop.staffLimit);
  const staffLimit =
    Number.isInteger(staffLimitRaw) && staffLimitRaw >= 0 ? staffLimitRaw : 0;
  const staffCount = staff.filter((u) => u.active !== false).length;
  const subscription = subscriptionPayload(shop);
  const staffPeriodActive = subscription.status === "active";
  return {
    ...shop,
    users: owner
      ? [
          {
            id: owner.id,
            name: owner.name,
            email: owner.email,
            phone: owner.phone,
          },
        ]
      : [],
    staff,
    staffLimit,
    staffCount,
    staffPeriodActive,
    staffPeriodStatus: subscription.status,
    staffDaysLeft: subscription.daysLeft,
    staffExpiresAt: subscription.expiresAt,
    canCreateStaff: staffCount < staffLimit && staffPeriodActive,
    subscription,
  };
}

router.use(requireAuth, requireRole("admin"));

/** GET /api/admin/login-devices — which devices are signed into Admin */
router.get("/login-devices", async (req, res) => {
  try {
    void touchAuthSession(req.user.jti);
    const sessions = await listAdminAuthSessions(req.user.jti);
    return ok(res, { sessions });
  } catch (err) {
    console.error("admin login-devices", err);
    return fail(res, 500, "Could not load login devices", "db_error");
  }
});

/** DELETE /api/admin/login-devices/:id — end an Admin session */
router.delete("/login-devices/:id", async (req, res) => {
  try {
    const id = String(req.params.id || "").trim();
    if (!id) return fail(res, 400, "Missing session id");
    const sessions = await listAdminAuthSessions(req.user.jti);
    if (!sessions.some((s) => s.id === id)) {
      return fail(res, 404, "Device session not found");
    }
    await revokeAuthSession(id);
    return ok(res, { ok: true, revokedId: id });
  } catch (err) {
    console.error("admin revoke login-device", err);
    return fail(res, 500, "Could not revoke device", "db_error");
  }
});

/** GET /api/admin/overview */
router.get("/overview", async (_req, res) => {
  try {
    const [
      shops,
      opened,
      pending,
      closed,
      orders,
      reviews,
      announcements,
      unpublished,
    ] = await Promise.all([
      prisma.shop.count(),
      prisma.shop.count({ where: { status: "approved" } }),
      prisma.shop.count({ where: { status: "pending" } }),
      prisma.shop.count({
        where: { status: { in: ["suspended", "rejected"] } },
      }),
      prisma.order.count(),
      prisma.review.count(),
      prisma.announcement.count(),
      prisma.announcement.count({ where: { published: false } }),
    ]);
    return ok(res, {
      shops,
      opened,
      pending,
      closed,
      orders,
      reviews,
      announcements,
      unpublishedAnnouncements: unpublished,
    });
  } catch (err) {
    console.error("admin overview", err);
    return fail(res, 500, "Could not load overview", "db_error");
  }
});

/**
 * GET /api/admin/activity
 * Live shop ops (product creates, orders). Optional ?shopId= · ?type= · ?take=
 */
router.get("/activity", async (req, res) => {
  try {
    const { listShopActivity } = await import("../lib/shop-activity.js");
    const shopId = String(req.query.shopId || "").trim();
    const type = String(req.query.type || "").trim();
    const take = Number(req.query.take) || 100;
    const rows = await listShopActivity({
      shopId: shopId || undefined,
      type: type || undefined,
      take,
    });
    return ok(res, rows);
  } catch (err) {
    console.error("admin activity", err);
    return fail(res, 500, "Could not load activity", "db_error");
  }
});

/** GET /api/admin/merchants — all shops for review */
router.get("/merchants", async (_req, res) => {
  try {
    await ensureStaffPermissionsColumn().catch(() => {});
    await ensureShopStaffLimitColumn().catch(() => {});
    const shops = await prisma.shop.findMany({
      orderBy: { createdAt: "desc" },
      include: {
        users: {
          where: { role: { in: ["merchant", "staff"] } },
          select: {
            id: true,
            name: true,
            email: true,
            phone: true,
            role: true,
            active: true,
          },
        },
        _count: { select: { products: true, orders: true } },
      },
    });
    /** Backfill approved shops that never got Premium / Active from join. */
    const healed = await Promise.all(
      shops.map(async (shop) => {
        if (!needsApprovalSubscriptionHeal(shop)) return shop;
        try {
          return await prisma.shop.update({
            where: { id: shop.id },
            data: approvalSubscriptionData(shop),
            include: {
              users: {
                where: { role: { in: ["merchant", "staff"] } },
                select: {
                  id: true,
                  name: true,
                  email: true,
                  phone: true,
                  role: true,
                  active: true,
                },
              },
              _count: { select: { products: true, orders: true } },
            },
          });
        } catch (e) {
          console.warn("heal approval subscription", shop.id, e?.message || e);
          return shop;
        }
      }),
    );
    return ok(res, await Promise.all(healed.map(withSubscription)));
  } catch (err) {
    console.error("admin merchants", err);
    return fail(res, 500, "Could not load merchants", "db_error");
  }
});

/** Required: name, phone, shopName, address(location), password (Admin sets it). Email optional. */
const requiredTrimmed = (min, message) =>
  z.preprocess(
    (v) => (v == null ? "" : v),
    z.string().trim().min(min, message),
  );

const createMerchantSchema = z.object({
  name: requiredTrimmed(2, "Owner name must be at least 2 characters"),
  email: z
    .union([
      z.literal(""),
      z.string().trim().email("Enter a valid email, or leave blank"),
    ])
    .optional(),
  phone: requiredTrimmed(6, "Enter a valid phone number"),
  shopName: requiredTrimmed(2, "Shop name must be at least 2 characters"),
  location: z.string().optional(),
  password: requiredTrimmed(4, "Password must be at least 4 characters"),
  /** Approved shops are Premium; plan optional (forced premium on create). */
  plan: z.enum(["trial", "premium"]).optional(),
});

/** POST /api/admin/merchants — Admin creates an approved shop + owner */
router.post("/merchants", async (req, res) => {
  try {
    const parsed = createMerchantSchema.safeParse(req.body);
    if (!parsed.success) {
      const first = parsed.error.issues[0]?.message || "Invalid shop details";
      return fail(res, 400, first, "validation_error");
    }

    const phone = normalizePhone(parsed.data.phone);
    const phoneDigits = phone.replace(/\D/g, "");
    if (phoneDigits.length < 8) {
      return fail(res, 400, "Enter a valid phone (at least 8 digits)", "validation_error");
    }

    const emailRaw = (parsed.data.email || "").trim().toLowerCase();
    const email =
      emailRaw || `${phoneDigits || "shop"}@merchant.qrshop.local`;

    const emailTaken = await prisma.user.findFirst({ where: { email } });
    if (emailTaken) {
      return fail(res, 409, "This email is already registered", "email_taken");
    }
    const phoneTaken = await prisma.user.findFirst({ where: { phone } });
    if (phoneTaken) {
      return fail(res, 409, "This phone is already registered", "phone_taken");
    }

    const slugBase = parsed.data.shopName
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, "-")
      .replace(/^-|-$/g, "")
      .slice(0, 40);
    const slug = `${slugBase || "shop"}-${Date.now().toString(36)}`;
    const passwordHash = await bcrypt.hash(parsed.data.password, 10);

    const joinAt = new Date();
    const shop = await prisma.shop.create({
      data: {
        slug,
        name: parsed.data.shopName.trim(),
        phone,
        email,
        location: parsed.data.location?.trim() || "Online",
        status: "approved",
        listed: true,
        subPlan: "premium",
        subStatus: "active",
        subSignedUpAt: joinAt,
        subExpiresAt: new Date(addMonthsIso(joinAt, SUB_PERIOD_MONTHS)),
        features: {
          create: {
            listingMode: "b2c",
            b2cEnabled: true,
            b2bEnabled: false,
          },
        },
        delivery: { create: {} },
        users: {
          create: {
            role: "merchant",
            name: parsed.data.name.trim(),
            phone,
            email,
            passwordHash,
          },
        },
      },
      include: {
        users: {
          where: { role: { in: ["merchant", "staff"] } },
          select: {
            id: true,
            name: true,
            email: true,
            phone: true,
            role: true,
            active: true,
          },
        },
        _count: { select: { products: true, orders: true } },
      },
    });

    return ok(res, await withSubscription(shop), { created: true });
  } catch (err) {
    console.error("admin create merchant", err);
    const code = err?.code || "";
    const msg = String(err?.message || "");
    if (code === "P2002") {
      return fail(res, 409, "Email, phone, or shop slug already exists", "conflict");
    }
    if (msg.includes("openingHoursJson") || msg.includes("Unknown column")) {
      return fail(
        res,
        500,
        "Database is missing a required column — run prisma db push on the API host",
        "schema_mismatch",
      );
    }
    return fail(res, 500, "Could not create shop", "db_error");
  }
});

const updateMerchantSchema = z.object({
  name: requiredTrimmed(2, "Owner name must be at least 2 characters"),
  email: z
    .union([
      z.literal(""),
      z.string().trim().email("Enter a valid email, or leave blank"),
    ])
    .optional(),
  phone: requiredTrimmed(6, "Enter a valid phone number"),
  shopName: requiredTrimmed(2, "Shop name must be at least 2 characters"),
  location: z.string().optional(),
});

/**
 * PATCH /api/admin/merchants/:shopId
 * Admin edits shop + owner contact details (name, phone, email, shop name, location).
 */
router.patch("/merchants/:shopId", async (req, res) => {
  try {
    const shopId = String(req.params.shopId || "").trim();
    if (!shopId) return fail(res, 400, "shopId required");

    const parsed = updateMerchantSchema.safeParse(req.body);
    if (!parsed.success) {
      const first = parsed.error.issues[0]?.message || "Invalid shop details";
      return fail(res, 400, first, "validation_error");
    }

    const shop = await prisma.shop.findUnique({ where: { id: shopId } });
    if (!shop) return fail(res, 404, "Shop not found");

    const owner = await prisma.user.findFirst({
      where: { shopId, role: "merchant" },
      orderBy: { createdAt: "asc" },
    });
    if (!owner) return fail(res, 404, "Shop owner account not found");

    const phone = normalizePhone(parsed.data.phone);
    const phoneDigits = phone.replace(/\D/g, "");
    if (phoneDigits.length < 8) {
      return fail(res, 400, "Enter a valid phone (at least 8 digits)", "validation_error");
    }

    const emailRaw = (parsed.data.email || "").trim().toLowerCase();
    const email =
      emailRaw ||
      owner.email ||
      `${phoneDigits || "shop"}@merchant.qrshop.local`;

    const emailTaken = await prisma.user.findFirst({
      where: { email, NOT: { id: owner.id } },
    });
    if (emailTaken) {
      return fail(res, 409, "This email is already registered", "email_taken");
    }
    const phoneTaken = await prisma.user.findFirst({
      where: { phone, NOT: { id: owner.id } },
    });
    if (phoneTaken) {
      return fail(res, 409, "This phone is already registered", "phone_taken");
    }

    const shopName = parsed.data.shopName.trim();
    const location = parsed.data.location?.trim() || shop.location || "Online";
    const ownerName = parsed.data.name.trim();

    const [, updatedShop] = await prisma.$transaction([
      prisma.user.update({
        where: { id: owner.id },
        data: {
          name: ownerName,
          phone,
          email,
        },
      }),
      prisma.shop.update({
        where: { id: shopId },
        data: {
          name: shopName,
          phone,
          email,
          location,
        },
        include: {
          users: {
            where: { role: "merchant" },
            select: { id: true, name: true, email: true, phone: true },
          },
          _count: { select: { products: true, orders: true } },
        },
      }),
    ]);

    return ok(res, await withSubscription(updatedShop));
  } catch (err) {
    console.error("admin update merchant", err);
    const code = err?.code || "";
    if (code === "P2002") {
      return fail(res, 409, "Email or phone already exists", "conflict");
    }
    return fail(res, 500, "Could not update shop", "db_error");
  }
});

const subscriptionPatchSchema = z.object({
  plan: z.enum(["trial", "premium"]).nullable().optional(),
  status: z.enum(["none", "active", "due", "canceled"]).optional(),
  expiresAt: z.string().nullable().optional(),
});

/**
 * PATCH /api/admin/merchants/:shopId/staff-limit
 * Set how many active staff this shop may have. Default for new shops is 0.
 */
router.patch("/merchants/:shopId/staff-limit", async (req, res) => {
  try {
    const shopId = String(req.params.shopId || "").trim();
    if (!shopId) return fail(res, 400, "shopId required");
    const staffLimit = parseStaffLimit(req.body?.staffLimit);
    if (staffLimit == null) {
      return fail(
        res,
        400,
        `Staff limit must be a whole number from 0 to ${STAFF_LIMIT_MAX}`,
        "validation_error",
      );
    }
    const shop = await prisma.shop.findUnique({ where: { id: shopId } });
    if (!shop) return fail(res, 404, "Shop not found");

    const previous = await readShopStaffLimit(shopId);
    const updated = await prisma.shop.update({
      where: { id: shopId },
      data: { staffLimit },
      include: {
        users: {
          where: { role: { in: ["merchant", "staff"] } },
          select: {
            id: true,
            name: true,
            email: true,
            phone: true,
            role: true,
            active: true,
          },
        },
        _count: { select: { products: true, orders: true } },
      },
    });
    const staffCount = await countActiveStaff(shopId);
    void logShopActivity({
      type: "staff_limit",
      shopId,
      shopName: updated.name,
      title: "Staff limit updated",
      detail: `Staff limit ${previous} → ${staffLimit} (${staffCount} active staff)`,
      actorName: req.user?.name || "Admin",
      actorEmail: req.user?.email || null,
      meta: { previous, staffLimit, staffCount },
    });
    return ok(res, await withSubscription(updated));
  } catch (err) {
    console.error("admin patch staff limit", err);
    return fail(res, 500, "Could not update staff limit", "db_error");
  }
});

/**
 * PATCH /api/admin/merchants/:shopId/subscription
 * Set plan / status. Does not change join date (subSignedUpAt).
 */
router.patch("/merchants/:shopId/subscription", async (req, res) => {
  try {
    const shopId = String(req.params.shopId || "").trim();
    if (!shopId) return fail(res, 400, "shopId required");
    const parsed = subscriptionPatchSchema.safeParse(req.body || {});
    if (!parsed.success) {
      return fail(res, 400, "Invalid subscription", "validation_error");
    }
    const shop = await prisma.shop.findUnique({ where: { id: shopId } });
    if (!shop) return fail(res, 404, "Shop not found");

    const data = patchSubscriptionData(shop, parsed.data);
    const updated = await prisma.shop.update({
      where: { id: shopId },
      data,
      include: {
        users: {
          where: { role: { in: ["merchant", "staff"] } },
          select: {
            id: true,
            name: true,
            email: true,
            phone: true,
            role: true,
            active: true,
          },
        },
        _count: { select: { products: true, orders: true } },
      },
    });
    return ok(res, await withSubscription(updated));
  } catch (err) {
    console.error("admin patch subscription", err);
    return fail(res, 500, "Could not update subscription", "db_error");
  }
});

/**
 * POST /api/admin/merchants/:shopId/subscription/activate
 * Renew 12-month period when Due. Keeps join date. Approval already activates.
 */
router.post("/merchants/:shopId/subscription/activate", async (req, res) => {
  try {
    const shopId = String(req.params.shopId || "").trim();
    if (!shopId) return fail(res, 400, "shopId required");
    const shop = await prisma.shop.findUnique({ where: { id: shopId } });
    if (!shop) return fail(res, 404, "Shop not found");

    const live = resolveSubscription(shop);
    if (!live.canActivate) {
      return fail(
        res,
        400,
        "Activate is only available when subscription is due",
        "not_activatable",
      );
    }

    const plan =
      normalizePlan(req.body?.plan) ||
      live.plan ||
      (String(shop.status).toLowerCase() === "approved" ? "premium" : "trial");
    const data = activateSubscriptionData(shop, { plan });
    const updated = await prisma.shop.update({
      where: { id: shopId },
      data,
      include: {
        users: {
          where: { role: { in: ["merchant", "staff"] } },
          select: {
            id: true,
            name: true,
            email: true,
            phone: true,
            role: true,
            active: true,
          },
        },
        _count: { select: { products: true, orders: true } },
      },
    });
    return ok(res, await withSubscription(updated));
  } catch (err) {
    console.error("admin activate subscription", err);
    return fail(res, 500, "Could not activate subscription", "db_error");
  }
});

const resetPasswordSchema = z.object({
  password: z.string().min(4),
});

/**
 * PATCH /api/admin/merchants/:shopId/password
 * Set / reset the shop owner's login password (Merchant app).
 */
router.patch("/merchants/:shopId/password", async (req, res) => {
  try {
    const shopId = String(req.params.shopId || "").trim();
    if (!shopId) return fail(res, 400, "shopId required");
    const parsed = resetPasswordSchema.safeParse(req.body);
    if (!parsed.success) return fail(res, 400, "Password must be at least 4 characters");

    const shop = await prisma.shop.findUnique({ where: { id: shopId } });
    if (!shop) return fail(res, 404, "Shop not found");

    const owner = await prisma.user.findFirst({
      where: { shopId, role: "merchant" },
      orderBy: { createdAt: "asc" },
    });
    if (!owner) return fail(res, 404, "Shop owner account not found");

    const passwordHash = await bcrypt.hash(parsed.data.password, 10);
    await prisma.user.update({
      where: { id: owner.id },
      data: { passwordHash },
    });

    return ok(res, {
      shopId,
      userId: owner.id,
      email: owner.email,
      phone: owner.phone,
      updated: true,
    });
  } catch (err) {
    console.error("admin reset merchant password", err);
    return fail(res, 500, "Could not reset password", "db_error");
  }
});

const deleteShopSchema = z.object({
  merchantPassword: z.string().min(1),
  adminPassword: z.string().min(1),
});

/**
 * DELETE /api/admin/merchants/:shopId
 * Permanently delete a shop. Requires both:
 * - merchantPassword — shop owner's current Merchant-app login password
 * - adminPassword — signed-in admin's current password
 * Removes the shop, owner/staff users, orders, products, and cascaded shop data.
 */
router.delete("/merchants/:shopId", async (req, res) => {
  try {
    const shopId = String(req.params.shopId || "").trim();
    if (!shopId) return fail(res, 400, "shopId required");

    const parsed = deleteShopSchema.safeParse(req.body || {});
    if (!parsed.success) {
      return fail(res, 400, "Merchant password and admin password are required");
    }

    const shop = await prisma.shop.findUnique({ where: { id: shopId } });
    if (!shop) return fail(res, 404, "Shop not found");

    const owner = await prisma.user.findFirst({
      where: { shopId, role: "merchant" },
      orderBy: { createdAt: "asc" },
    });
    if (!owner) return fail(res, 404, "Shop owner account not found");

    const adminId = String(req.user?.sub || "").trim();
    if (!adminId) return fail(res, 401, "Sign in required", "unauthorized");
    const admin = await prisma.user.findUnique({ where: { id: adminId } });
    if (
      !admin ||
      (admin.role !== "admin" && admin.role !== "super_admin") ||
      admin.active === false
    ) {
      return fail(res, 403, "Admin account required");
    }

    const merchantOk = await bcrypt.compare(
      parsed.data.merchantPassword,
      owner.passwordHash,
    );
    if (!merchantOk) {
      return fail(res, 403, "Merchant password is incorrect", "bad_merchant_password");
    }

    const adminOk = await bcrypt.compare(
      parsed.data.adminPassword,
      admin.passwordHash,
    );
    if (!adminOk) {
      return fail(res, 403, "Admin password is incorrect", "bad_admin_password");
    }

    const shopName = shop.name;
    const ownerIds = (
      await prisma.user.findMany({
        where: { shopId },
        select: { id: true },
      })
    ).map((u) => u.id);

    await prisma.$transaction(async (tx) => {
      /** Orders (and lines) first — Order.shopId / OrderLine.product block shop delete. */
      await tx.order.deleteMany({ where: { shopId } });

      if (ownerIds.length) {
        await tx.guestQr.updateMany({
          where: { createdById: { in: ownerIds } },
          data: { createdById: null },
        });
      }

      await tx.user.deleteMany({ where: { shopId } });
      await tx.shop.delete({ where: { id: shopId } });
    });

    return ok(res, { deleted: true, shopId, shopName });
  } catch (err) {
    console.error("admin delete shop", err);
    return fail(res, 500, "Could not delete shop", "db_error");
  }
});

/* ─── Announcements (Admin → Marketplace / Merchant) ─── */

const announcementBody = z.object({
  id: z.string().min(1).optional(),
  title: z.string().min(1),
  body: z.string().default(""),
  sendToCustomers: z.boolean().optional(),
  merchantScope: z.enum(["all", "selected", "none"]).optional(),
  merchantIds: z.array(z.string()).optional(),
  published: z.boolean().optional(),
  authorName: z.string().optional(),
});

/** GET /api/admin/announcements — full list for Admin UI */
router.get("/announcements", async (_req, res) => {
  try {
    const rows = await prisma.announcement.findMany({
      orderBy: { createdAt: "desc" },
      take: 200,
    });
    return ok(res, rows.map(publicAnnouncement));
  } catch (err) {
    console.error("admin announcements list", err);
    return fail(res, 500, "Could not load announcements", "db_error");
  }
});

/** GET /api/admin/announcements/:id */
router.get("/announcements/:id", async (req, res) => {
  try {
    const row = await prisma.announcement.findUnique({
      where: { id: req.params.id },
    });
    if (!row) return fail(res, 404, "Announcement not found");
    return ok(res, publicAnnouncement(row));
  } catch (err) {
    console.error("admin announcement get", err);
    return fail(res, 500, "Could not load announcement", "db_error");
  }
});

/**
 * POST /api/admin/announcements — create (or upsert if id provided)
 * Body matches Admin Draft / PlatformAnnouncement.
 */
router.post("/announcements", async (req, res) => {
  try {
    const parsed = announcementBody.safeParse(req.body);
    if (!parsed.success) return fail(res, 400, "Invalid announcement");

    const b = parsed.data;
    const authorName =
      b.authorName?.trim() ||
      req.user.name ||
      "QR Shop Admin";
    const fields = toDbFields(
      { ...b, authorName },
      { forCreate: true },
    );
    if (!fields.title) return fail(res, 400, "title required");

    if (b.id) {
      const existing = await prisma.announcement.findUnique({
        where: { id: b.id },
      });
      const row = await prisma.announcement.upsert({
        where: { id: b.id },
        create: { id: b.id, ...fields, authorName },
        update: { ...fields, authorName },
      });
      notifyAnnouncementPublished(row, {
        wasPublished: Boolean(existing?.published),
      });
      return ok(res, publicAnnouncement(row), { created: true });
    }

    const row = await prisma.announcement.create({
      data: { ...fields, authorName },
    });
    notifyAnnouncementPublished(row, { wasPublished: false });
    return ok(res, publicAnnouncement(row), { created: true });
  } catch (err) {
    console.error("admin announcement create", err);
    return fail(res, 500, "Could not save announcement", "db_error");
  }
});

/** PUT /api/admin/announcements/:id — full update */
router.put("/announcements/:id", async (req, res) => {
  try {
    const existing = await prisma.announcement.findUnique({
      where: { id: req.params.id },
    });
    if (!existing) return fail(res, 404, "Announcement not found");

    let existingIds = [];
    try {
      existingIds = JSON.parse(existing.merchantIdsJson || "[]");
    } catch {
      existingIds = [];
    }

    const fields = toDbFields({
      title: req.body.title ?? existing.title,
      body: req.body.body ?? existing.body,
      sendToCustomers:
        req.body.sendToCustomers != null
          ? req.body.sendToCustomers
          : existing.sendToCustomers,
      merchantScope: req.body.merchantScope ?? existing.merchantScope,
      merchantIds: req.body.merchantIds ?? existingIds,
      published:
        req.body.published != null ? req.body.published : existing.published,
      authorName: req.body.authorName ?? existing.authorName,
    });
    if (!fields.title) return fail(res, 400, "title required");

    const row = await prisma.announcement.update({
      where: { id: existing.id },
      data: fields,
    });
    notifyAnnouncementPublished(row, {
      wasPublished: Boolean(existing.published),
    });
    return ok(res, publicAnnouncement(row));
  } catch (err) {
    console.error("admin announcement update", err);
    return fail(res, 500, "Could not update announcement", "db_error");
  }
});

/** PATCH /api/admin/announcements/:id/publish — toggle published */
router.patch("/announcements/:id/publish", async (req, res) => {
  try {
    const existing = await prisma.announcement.findUnique({
      where: { id: req.params.id },
    });
    if (!existing) return fail(res, 404, "Announcement not found");
    const published =
      typeof req.body.published === "boolean"
        ? req.body.published
        : !existing.published;
    const row = await prisma.announcement.update({
      where: { id: existing.id },
      data: { published },
    });
    notifyAnnouncementPublished(row, {
      wasPublished: Boolean(existing.published),
    });
    return ok(res, publicAnnouncement(row));
  } catch (err) {
    console.error("admin announcement publish", err);
    return fail(res, 500, "Could not update publish state", "db_error");
  }
});

/** DELETE /api/admin/announcements/:id */
router.delete("/announcements/:id", async (req, res) => {
  try {
    await prisma.announcement.delete({ where: { id: req.params.id } });
    return ok(res, { deleted: true, id: req.params.id });
  } catch (err) {
    if (err?.code === "P2025") return fail(res, 404, "Announcement not found");
    console.error("admin announcement delete", err);
    return fail(res, 500, "Could not delete announcement", "db_error");
  }
});

/* ─── Ads (Admin mall banners) ─── */

function mapAdRow(a) {
  return {
    id: a.id,
    title: a.title,
    subtitle: a.subtitle,
    cta: a.cta,
    imageUrl: a.imageUrl,
    linkHref: a.href ?? "/products",
    active: a.active,
    startsAt: a.startsAt ? a.startsAt.toISOString() : null,
    endsAt: a.endsAt ? a.endsAt.toISOString() : null,
    sortOrder: a.sortOrder,
    createdAt: a.createdAt.toISOString(),
    updatedAt: a.updatedAt.toISOString(),
  };
}

function parseOptionalDate(value) {
  if (value === null) return null;
  if (value === undefined) return undefined;
  const s = String(value).trim();
  if (!s) return null;
  const d = new Date(s);
  if (Number.isNaN(d.getTime())) return undefined;
  return d;
}

router.get("/ads", async (_req, res) => {
  try {
    const ads = await prisma.ad.findMany({
      orderBy: [{ sortOrder: "asc" }, { createdAt: "desc" }],
    });
    return ok(res, ads.map(mapAdRow));
  } catch (err) {
    console.error("admin ads", err);
    return fail(res, 500, "Could not load ads", "db_error");
  }
});

router.post("/ads", async (req, res) => {
  const title = String(req.body.title || "").trim();
  const imageUrl = String(req.body.imageUrl || "").trim();
  if (!title || !imageUrl) return fail(res, 400, "title and imageUrl required");
  /** Missing schedule → null (paused until Go live). Only reject bad date strings. */
  const startsAt = parseOptionalDate(
    "startsAt" in req.body ? req.body.startsAt : null,
  );
  const endsAt = parseOptionalDate(
    "endsAt" in req.body ? req.body.endsAt : null,
  );
  if (startsAt === undefined || endsAt === undefined) {
    return fail(res, 400, "Invalid startsAt or endsAt");
  }
  const row = await prisma.ad.create({
    data: {
      title,
      subtitle: String(req.body.subtitle || ""),
      cta: String(req.body.cta || "Shop"),
      imageUrl,
      href: req.body.linkHref || req.body.href || null,
      active: req.body.active !== false,
      startsAt: startsAt ?? null,
      endsAt: endsAt ?? null,
      sortOrder: Number(req.body.sortOrder) || 0,
    },
  });
  return ok(res, mapAdRow(row), { created: true });
});

router.patch("/ads/:id", async (req, res) => {
  try {
    const data = {};
    if (req.body.title != null) data.title = String(req.body.title).trim();
    if (req.body.subtitle != null) data.subtitle = String(req.body.subtitle);
    if (req.body.cta != null) data.cta = String(req.body.cta);
    if (req.body.imageUrl != null) data.imageUrl = String(req.body.imageUrl).trim();
    if (req.body.linkHref != null || req.body.href != null) {
      data.href = req.body.linkHref || req.body.href || null;
    }
    if (typeof req.body.active === "boolean") data.active = req.body.active;
    if (req.body.sortOrder != null) data.sortOrder = Number(req.body.sortOrder) || 0;
    if ("startsAt" in req.body) {
      const startsAt = parseOptionalDate(req.body.startsAt);
      if (startsAt === undefined) return fail(res, 400, "Invalid startsAt");
      data.startsAt = startsAt;
    }
    if ("endsAt" in req.body) {
      const endsAt = parseOptionalDate(req.body.endsAt);
      if (endsAt === undefined) return fail(res, 400, "Invalid endsAt");
      data.endsAt = endsAt;
    }
    const row = await prisma.ad.update({ where: { id: req.params.id }, data });
    return ok(res, mapAdRow(row));
  } catch (err) {
    if (err?.code === "P2025") return fail(res, 404, "Ad not found");
    return fail(res, 500, "Could not update ad", "db_error");
  }
});

router.delete("/ads/:id", async (req, res) => {
  try {
    await prisma.ad.delete({ where: { id: req.params.id } });
    return ok(res, { deleted: true });
  } catch (err) {
    if (err?.code === "P2025") return fail(res, 404, "Ad not found");
    return fail(res, 500, "Could not delete ad", "db_error");
  }
});

/* ─── Guides ─── */

router.get("/guides", async (_req, res) => {
  return ok(res, await prisma.guide.findMany({ orderBy: { updatedAt: "desc" } }));
});

router.post("/guides", async (req, res) => {
  const title = String(req.body.title || "").trim();
  const body = String(req.body.body || "");
  if (!title) return fail(res, 400, "title required");
  const row = await prisma.guide.create({
    data: { title, body, published: Boolean(req.body.published) },
  });
  return ok(res, row, { created: true });
});

router.patch("/guides/:id", async (req, res) => {
  try {
    const data = {};
    if (req.body.title != null) data.title = String(req.body.title).trim();
    if (req.body.body != null) data.body = String(req.body.body);
    if (typeof req.body.published === "boolean") data.published = req.body.published;
    const row = await prisma.guide.update({ where: { id: req.params.id }, data });
    return ok(res, row);
  } catch (err) {
    if (err?.code === "P2025") return fail(res, 404, "Guide not found");
    return fail(res, 500, "Could not update guide", "db_error");
  }
});

router.delete("/guides/:id", async (req, res) => {
  try {
    await prisma.guide.delete({ where: { id: req.params.id } });
    return ok(res, { deleted: true, id: req.params.id });
  } catch (err) {
    if (err?.code === "P2025") return fail(res, 404, "Guide not found");
    return fail(res, 500, "Could not delete guide", "db_error");
  }
});

/**
 * Merchant Modules hub toggles (ShopFeatures).
 * Staff + POS are not offered (platform holds them back) — Purchases retired.
 * Delivery pricing + Buy 1 Get 1 are always on — not modules.
 */
const MODULE_DEFS = [
  { key: "barcodeTrackingEnabled", id: "barcode", label: "Barcode" },
  { key: "memberPointsEnabled", id: "points", label: "Member points" },
  { key: "couponCodesEnabled", id: "coupons", label: "Coupon codes" },
];

/**
 * GET /api/admin/modules
 * How many shops have each Merchant module On vs Off.
 */
router.get("/modules", async (_req, res) => {
  try {
    const shops = await prisma.shop.findMany({
      select: {
        id: true,
        name: true,
        status: true,
        features: true,
      },
      orderBy: { name: "asc" },
    });

    const shopCount = shops.length;
    const modules = MODULE_DEFS.map((def) => {
      const onShops = [];
      const offShops = [];
      for (const shop of shops) {
        const on = Boolean(shop.features?.[def.key]);
        const row = { id: shop.id, name: shop.name, status: shop.status };
        if (on) onShops.push(row);
        else offShops.push(row);
      }
      return {
        id: def.id,
        key: def.key,
        label: def.label,
        on: onShops.length,
        off: offShops.length,
        onShops,
        offShops,
      };
    });

    const shopRows = shops.map((shop) => {
      const flags = {};
      for (const def of MODULE_DEFS) {
        flags[def.id] = Boolean(shop.features?.[def.key]);
      }
      return {
        id: shop.id,
        name: shop.name,
        status: shop.status,
        modules: flags,
        modulesOn: Object.values(flags).filter(Boolean).length,
      };
    });

    return ok(res, { shopCount, modules, shops: shopRows });
  } catch (err) {
    console.error("admin modules", err);
    return fail(res, 500, "Could not load modules", "db_error");
  }
});

/**
 * GET /api/admin/products
 * All shops’ SKUs with view counts + units/revenue sold (non-cancelled orders).
 * Optional ?shopId= · ?q=
 */
router.get("/products", async (req, res) => {
  try {
    const shopId = String(req.query.shopId || "").trim();
    const q = String(req.query.q || "").trim().toLowerCase();

    /** Explicit select + fallback — full findMany dies if foodInfoJson/description missing. */
    const products = await findAdminProducts({ shopId, take: 2000 });

    const sales = await prisma.orderLine.groupBy({
      by: ["productId"],
      where: {
        productId: { not: null },
        order: {
          stage: { not: "cancelled" },
          ...(shopId ? { shopId } : {}),
        },
      },
      _sum: { qty: true, lineTotalKs: true },
    });

    const salesMap = new Map(
      sales
        .filter((s) => s.productId)
        .map((s) => [
          s.productId,
          {
            soldQty: s._sum.qty || 0,
            soldKs: s._sum.lineTotalKs || 0,
          },
        ]),
    );

    let rows = products.map((p) => {
      const sold = salesMap.get(p.id) || { soldQty: 0, soldKs: 0 };
      const viewsWebsite = p.viewsWebsite || 0;
      const viewsApp = p.viewsApp || 0;
      const viewsQr = p.viewsQr || 0;
      return {
        id: p.id,
        name: p.name,
        imageUrl: p.imageUrl || null,
        priceKs: p.priceKs,
        stock: p.stock,
        sellWhenOutOfStock:
          p.sellWhenOutOfStock === true ||
          p.sellWhenOutOfStock === 1 ||
          p.sellWhenOutOfStock === "1",
        active: p.active,
        barcode: p.barcode || null,
        shopId: p.shopId,
        shopName: p.shop?.name || p.shopId,
        shopStatus: p.shop?.status || null,
        viewsWebsite,
        viewsApp,
        viewsQr,
        viewsTotal: viewsWebsite + viewsApp + viewsQr,
        soldQty: sold.soldQty,
        soldKs: sold.soldKs,
        updatedAt: p.updatedAt.toISOString(),
        createdAt: p.createdAt.toISOString(),
      };
    });

    if (q) {
      rows = rows.filter((r) =>
        [r.name, r.shopName, r.barcode || "", r.id]
          .join(" ")
          .toLowerCase()
          .includes(q),
      );
    }

    rows.sort((a, b) => b.soldKs - a.soldKs || b.viewsTotal - a.viewsTotal);

    return ok(res, rows);
  } catch (err) {
    console.error("admin products", err);
    return fail(res, 500, "Could not load products", "db_error");
  }
});

/* ─── Categories (mall chips) ─── */

function mapCategory(c) {
  return {
    id: c.id,
    name: c.name,
    nameMy: c.nameMy ?? "",
    icon: c.icon ?? "",
    imageUrl: c.imageUrl ?? "",
    sortOrder: c.sortOrder ?? 0,
    active: c.active !== false,
  };
}

router.get("/categories", async (_req, res) => {
  try {
    await ensureCategoriesSeeded();
    const rows = await prisma.category.findMany({
      orderBy: [{ sortOrder: "asc" }, { name: "asc" }],
    });
    return ok(res, rows.map(mapCategory));
  } catch (err) {
    console.error("admin categories", err);
    return fail(res, 500, "Could not load categories", "db_error");
  }
});

router.post("/categories", async (req, res) => {
  try {
    const id = String(req.body.id || "")
      .trim()
      .toLowerCase()
      .replace(/[^a-z0-9_-]/g, "")
      .slice(0, 40);
    const name = String(req.body.name || "").trim();
    if (!id || id.length < 2) return fail(res, 400, "Id must be 2+ letters/numbers");
    if (!name) return fail(res, 400, "Name required");
    const existing = await prisma.category.findUnique({ where: { id } });
    if (existing) return fail(res, 409, "Category id already exists");
    const maxSort = await prisma.category.aggregate({ _max: { sortOrder: true } });
    const row = await prisma.category.create({
      data: {
        id,
        name,
        nameMy: String(req.body.nameMy || "").trim() || null,
        icon: String(req.body.icon || "").trim() || null,
        imageUrl: String(req.body.imageUrl || "").trim() || null,
        sortOrder:
          req.body.sortOrder != null
            ? Number(req.body.sortOrder) || 0
            : (maxSort._max.sortOrder ?? 0) + 10,
        active: req.body.active !== false,
      },
    });
    return ok(res, mapCategory(row), { created: true });
  } catch (err) {
    console.error("admin category create", err);
    return fail(res, 500, "Could not create category", "db_error");
  }
});

router.patch("/categories/:id", async (req, res) => {
  try {
    const data = {};
    if (req.body.name != null) data.name = String(req.body.name).trim();
    if (req.body.nameMy != null) data.nameMy = String(req.body.nameMy).trim() || null;
    if (req.body.icon != null) data.icon = String(req.body.icon).trim() || null;
    if (req.body.imageUrl != null) data.imageUrl = String(req.body.imageUrl).trim() || null;
    if (req.body.sortOrder != null) data.sortOrder = Number(req.body.sortOrder) || 0;
    if (typeof req.body.active === "boolean") data.active = req.body.active;
    if (data.name === "") return fail(res, 400, "Name required");
    const row = await prisma.category.update({
      where: { id: req.params.id },
      data,
    });
    return ok(res, mapCategory(row));
  } catch (err) {
    if (err?.code === "P2025") return fail(res, 404, "Category not found");
    return fail(res, 500, "Could not update category", "db_error");
  }
});

router.delete("/categories/:id", async (req, res) => {
  try {
    const inUse = await prisma.product.count({
      where: { categoryId: req.params.id },
    });
    if (inUse > 0) {
      return fail(
        res,
        400,
        `Category is used by ${inUse} product(s) — turn it Off instead of deleting`,
        "category_in_use",
      );
    }
    await prisma.category.delete({ where: { id: req.params.id } });
    return ok(res, { deleted: true });
  } catch (err) {
    if (err?.code === "P2025") return fail(res, 404, "Category not found");
    return fail(res, 500, "Could not delete category", "db_error");
  }
});

/* ─── Product badges (ribbons) ─── */

function mapBadge(b) {
  return {
    id: b.id,
    name: b.name,
    nameMy: b.nameMy ?? "",
    sortOrder: b.sortOrder ?? 0,
    active: b.active !== false,
    rule: normalizeBadgeRule(b.rule),
  };
}

async function badgeRuleTaken(rule, exceptId) {
  if (!rule) return false;
  const rows = await prisma.productBadge.findMany({
    where: {
      rule,
      ...(exceptId ? { NOT: { id: exceptId } } : {}),
    },
    select: { id: true },
  });
  return rows.length > 0;
}

router.get("/badges", async (_req, res) => {
  try {
    await ensureProductBadgesSeeded();
    const rows = await prisma.productBadge.findMany({
      orderBy: [{ sortOrder: "asc" }, { name: "asc" }],
    });
    return ok(res, rows.map(mapBadge));
  } catch (err) {
    console.error("admin badges", err);
    return fail(res, 500, "Could not load badges", "db_error");
  }
});

router.post("/badges", async (req, res) => {
  try {
    const name = String(req.body.name || "").trim();
    if (!name) return fail(res, 400, "Name required");
    const rule = normalizeBadgeRule(req.body.rule);
    if (!rule) {
      return fail(
        res,
        400,
        "Pick a system rule: bestseller, popular, or new",
        "rule_required",
      );
    }
    if (await badgeRuleTaken(rule)) {
      return fail(res, 409, "That system rule already has a badge", "rule_in_use");
    }
    const idRaw = String(req.body.id || "")
      .trim()
      .toLowerCase()
      .replace(/[^a-z0-9_-]/g, "")
      .slice(0, 40);
    const id =
      idRaw.length >= 2
        ? idRaw
        : name
            .toLowerCase()
            .replace(/[^a-z0-9]+/g, "-")
            .replace(/^-|-$/g, "")
            .slice(0, 40) || `badge-${Date.now().toString(36)}`;
    const allNames = await prisma.productBadge.findMany({ select: { name: true } });
    if (
      allNames.some((b) => b.name.trim().toLowerCase() === name.toLowerCase())
    ) {
      return fail(res, 409, "Badge name already exists");
    }
    const existing = await prisma.productBadge.findUnique({ where: { id } });
    if (existing) return fail(res, 409, "Badge id already exists");
    const maxSort = await prisma.productBadge.aggregate({ _max: { sortOrder: true } });
    const row = await prisma.productBadge.create({
      data: {
        id,
        name,
        nameMy: String(req.body.nameMy || "").trim() || null,
        sortOrder:
          req.body.sortOrder != null
            ? Number(req.body.sortOrder) || 0
            : (maxSort._max.sortOrder ?? 0) + 10,
        active: req.body.active !== false,
        rule,
      },
    });
    invalidateShopBadgeCache();
    return ok(res, mapBadge(row), { created: true });
  } catch (err) {
    console.error("admin badge create", err);
    if (err?.code === "P2002") return fail(res, 409, "Badge already exists");
    return fail(res, 500, "Could not create badge", "db_error");
  }
});

router.patch("/badges/:id", async (req, res) => {
  try {
    const existing = await prisma.productBadge.findUnique({
      where: { id: req.params.id },
    });
    if (!existing) return fail(res, 404, "Badge not found");

    const data = {};
    if (req.body.name != null) data.name = String(req.body.name).trim();
    if (req.body.nameMy != null) data.nameMy = String(req.body.nameMy).trim() || null;
    if (req.body.sortOrder != null) data.sortOrder = Number(req.body.sortOrder) || 0;
    if (typeof req.body.active === "boolean") data.active = req.body.active;
    if (req.body.rule !== undefined) {
      const rule = normalizeBadgeRule(req.body.rule);
      if (req.body.rule && !rule) {
        return fail(
          res,
          400,
          "Pick a system rule: bestseller, popular, or new",
          "rule_required",
        );
      }
      if (rule && (await badgeRuleTaken(rule, existing.id))) {
        return fail(res, 409, "That system rule already has a badge", "rule_in_use");
      }
      data.rule = rule;
    }
    if (data.name === "") return fail(res, 400, "Name required");

    if (data.name && data.name !== existing.name) {
      const others = await prisma.productBadge.findMany({
        where: { NOT: { id: existing.id } },
        select: { name: true },
      });
      if (
        others.some(
          (b) => b.name.trim().toLowerCase() === data.name.toLowerCase(),
        )
      ) {
        return fail(res, 409, "Badge name already exists");
      }
    }

    const row = await prisma.productBadge.update({
      where: { id: existing.id },
      data,
    });

    /** Keep leftover product.badge strings in sync when Admin renames. */
    if (data.name && data.name !== existing.name) {
      await prisma.product.updateMany({
        where: { badge: existing.name },
        data: { badge: data.name },
      });
    }

    invalidateShopBadgeCache();
    return ok(res, mapBadge(row));
  } catch (err) {
    if (err?.code === "P2025") return fail(res, 404, "Badge not found");
    return fail(res, 500, "Could not update badge", "db_error");
  }
});

router.delete("/badges/:id", async (req, res) => {
  try {
    const existing = await prisma.productBadge.findUnique({
      where: { id: req.params.id },
    });
    if (!existing) return fail(res, 404, "Badge not found");
    await prisma.productBadge.delete({ where: { id: existing.id } });
    invalidateShopBadgeCache();
    return ok(res, { deleted: true });
  } catch (err) {
    if (err?.code === "P2025") return fail(res, 404, "Badge not found");
    return fail(res, 500, "Could not delete badge", "db_error");
  }
});

/* ─── Mall hero ─── */

function mapHero(h) {
  if (!h) return null;
  return {
    imageUrl: h.imageUrl || "",
    eyebrow: h.eyebrow || "",
    title: h.title || "",
    subtitle: h.subtitle || "",
    cta: h.cta || "Browse",
    href: h.href || "/products",
    updatedAt: h.updatedAt?.toISOString?.() ?? null,
  };
}

router.get("/hero", async (_req, res) => {
  try {
    const row = await prisma.mallHero.findUnique({ where: { id: "default" } });
    if (row) return ok(res, mapHero(row));
    const { defaultHero } = await import("../lib/mall-meta.js");
    return ok(res, { ...defaultHero(), href: "/products" });
  } catch (err) {
    console.error("admin hero", err);
    return fail(res, 500, "Could not load hero", "db_error");
  }
});

router.put("/hero", async (req, res) => {
  try {
    const data = {
      imageUrl: String(req.body.imageUrl || "").trim(),
      eyebrow: String(req.body.eyebrow || "").trim(),
      title: String(req.body.title || "").trim(),
      subtitle: String(req.body.subtitle || "").trim(),
      cta: String(req.body.cta || "Browse").trim() || "Browse",
      href: String(req.body.href || req.body.linkHref || "/products").trim() || "/products",
    };
    if (!data.title) return fail(res, 400, "Title required");
    const row = await prisma.mallHero.upsert({
      where: { id: "default" },
      create: { id: "default", ...data },
      update: data,
    });
    return ok(res, mapHero(row));
  } catch (err) {
    console.error("admin hero put", err);
    return fail(res, 500, "Could not save hero", "db_error");
  }
});

/* ─── Platform payment catalog ─── */

router.get("/payments", async (_req, res) => {
  try {
    return ok(res, await listPlatformPayments());
  } catch (err) {
    console.error("admin payments", err);
    return fail(res, 500, "Could not load payments", "db_error");
  }
});

router.post("/payments", async (req, res) => {
  try {
    await ensureBuiltinPlatformPayments();
    const id = String(req.body.id || "")
      .trim()
      .toLowerCase()
      .replace(/[^a-z0-9]/g, "")
      .slice(0, 24);
    const label = String(req.body.label || "").trim();
    if (id.length < 2 || id.length > 24) {
      return fail(res, 400, "Id must be 2–24 letters/numbers");
    }
    if (!label) return fail(res, 400, "Display name required");
    const exists = await prisma.platformPaymentMethod.findUnique({ where: { id } });
    if (exists) return fail(res, 409, "Payment id already exists");
    const maxSort = await prisma.platformPaymentMethod.aggregate({
      _max: { sort: true },
    });
    const row = await prisma.platformPaymentMethod.create({
      data: {
        id,
        label,
        shortLabel: String(req.body.shortLabel || label).trim().slice(0, 24),
        subtitle:
          String(req.body.subtitle || "").trim() ||
          "Merchants upload their shop QR when needed",
        needsQr: req.body.needsQr !== false,
        active: true,
        builtin: false,
        sort: (maxSort._max.sort ?? 0) + 10,
      },
    });
    return ok(res, mapPlatformPayment(row), { created: true });
  } catch (err) {
    console.error("admin payment create", err);
    return fail(res, 500, "Could not create payment", "db_error");
  }
});

router.patch("/payments/:id", async (req, res) => {
  try {
    const data = {};
    if (req.body.label != null) data.label = String(req.body.label).trim();
    if (req.body.shortLabel != null)
      data.shortLabel = String(req.body.shortLabel).trim().slice(0, 24);
    if (req.body.subtitle != null) data.subtitle = String(req.body.subtitle).trim();
    if (typeof req.body.needsQr === "boolean") data.needsQr = req.body.needsQr;
    if (typeof req.body.active === "boolean") data.active = req.body.active;
    if (req.body.sort != null) data.sort = Number(req.body.sort) || 0;
    if (data.label === "") return fail(res, 400, "Label required");
    const row = await prisma.platformPaymentMethod.update({
      where: { id: req.params.id },
      data,
    });
    return ok(res, mapPlatformPayment(row));
  } catch (err) {
    if (err?.code === "P2025") return fail(res, 404, "Payment not found");
    return fail(res, 500, "Could not update payment", "db_error");
  }
});

router.delete("/payments/:id", async (req, res) => {
  try {
    const row = await prisma.platformPaymentMethod.findUnique({
      where: { id: req.params.id },
    });
    if (!row) return fail(res, 404, "Payment not found");
    if (row.builtin) {
      return fail(res, 400, "Built-in methods cannot be deleted — turn them Off");
    }
    await prisma.platformPaymentMethod.delete({ where: { id: req.params.id } });
    return ok(res, { deleted: true });
  } catch (err) {
    return fail(res, 500, "Could not delete payment", "db_error");
  }
});

/**
 * GET /api/admin/customers
 * Buyers only (one-time + registered) across shops — not merchant/admin accounts.
 * Query: shopId, type=all|one_time|registered, from, to
 */
router.get("/customers", async (req, res) => {
  try {
    const { listCustomers } = await import("../lib/shop-customers.js");
    const type = String(req.query.type || "all");
    const shopId = String(req.query.shopId || "").trim() || null;
    const fromRaw = req.query.from ? new Date(String(req.query.from)) : null;
    const toRaw = req.query.to ? new Date(String(req.query.to)) : null;
    const rows = await listCustomers({
      shopId,
      type: ["one_time", "registered", "all"].includes(type) ? type : "all",
      from: fromRaw && !Number.isNaN(fromRaw.getTime()) ? fromRaw : null,
      to: toRaw && !Number.isNaN(toRaw.getTime()) ? toRaw : null,
    });
    return ok(res, rows);
  } catch (err) {
    console.error("admin customers", err);
    return fail(res, 500, "Could not load customers", "db_error");
  }
});

/**
 * DELETE /api/admin/customers/registered/:buyerId
 * Admin only — remove a registered QR App buyer (orders kept, buyerId cleared).
 */
router.delete("/customers/registered/:buyerId", async (req, res) => {
  try {
    const buyerId = String(req.params.buyerId || "").trim();
    if (!buyerId) return fail(res, 400, "buyerId required");

    const { isRegisteredBuyer } = await import("../lib/shop-customers.js");
    const { normalizePhone } = await import("../lib/phone.js");

    const user = await prisma.user.findUnique({ where: { id: buyerId } });
    if (!user) return fail(res, 404, "Customer not found");
    if (!isRegisteredBuyer(user)) {
      return fail(res, 400, "Only registered App users can be removed here");
    }

    const phone = normalizePhone(user.phone);
    await prisma.$transaction(async (tx) => {
      if (phone) {
        await tx.guestPhoneAccess.deleteMany({ where: { phone } });
      }
      await tx.order.updateMany({
        where: { buyerId },
        data: { buyerId: null },
      });
      await tx.review.updateMany({
        where: { buyerId },
        data: { buyerId: null },
      });
      try {
        await tx.chatThread.updateMany({
          where: { buyerId },
          data: { buyerId: null },
        });
      } catch {
        /* older schema without chat buyerId — ignore */
      }
      await tx.buyerAddress.deleteMany({ where: { userId: buyerId } });
      await tx.user.delete({ where: { id: buyerId } });
    });

    return ok(res, {
      deleted: true,
      buyerId,
      email: user.email,
      phone: user.phone,
      name: user.name,
    });
  } catch (err) {
    console.error("admin delete registered customer", err);
    return fail(res, 500, "Could not remove customer", "db_error");
  }
});

/* ─── View user account (OTP via Admin Gmail — no user password login) ─── */

router.get("/otp-status", (_req, res) => ok(res, otpStatus()));

/** GET /api/admin/accounts — admin / merchant / App user / one-time (no passwords) */
router.get("/accounts", async (req, res) => {
  try {
    const role = String(req.query.role || "").trim();
    const q = String(req.query.q || "").trim();
    const allowed = new Set(["all", "admin", "merchant", "buyer", "one_time"]);
    const rows = await listAccountsForAdmin({
      q,
      role: allowed.has(role) ? role : "all",
    });
    return ok(res, rows);
  } catch (err) {
    console.error("admin accounts", err);
    return fail(res, 500, "Could not load accounts", "db_error");
  }
});

/**
 * POST /api/admin/accounts/:userId/open-shop
 * Merchant only — issue a 1h merchant JWT so Admin can open that shop
 * in the Merchant app (no merchant password).
 */
router.post("/accounts/:userId/open-shop", async (req, res) => {
  try {
    const adminUserId = String(req.user?.sub || "").trim();
    if (!adminUserId) return fail(res, 401, "Sign in required");
    const userId = String(req.params.userId || "").trim();
    if (!userId) return fail(res, 400, "userId required");

    const target = await prisma.user.findUnique({
      where: { id: userId },
      include: { shop: { select: { id: true, name: true, slug: true, status: true } } },
    });
    if (!target) return fail(res, 404, "Account not found");
    if (target.role !== "merchant") {
      return fail(
        res,
        400,
        "Open shop is only for merchant accounts",
        "not_merchant",
      );
    }
    if (!target.shopId || !target.shop) {
      return fail(res, 400, "This merchant has no shop linked");
    }
    if (target.active === false) {
      return fail(res, 400, "Merchant account is inactive");
    }

    const { issueSession } = await import("../lib/auth-session.js");
    const session = await issueSession(target, undefined, {
      impersonatedBy: adminUserId,
      expiresIn: "1h",
    });

    return ok(res, {
      token: session.token,
      user: session.user,
      shop: {
        id: target.shop.id,
        name: target.shop.name,
        slug: target.shop.slug,
        status: target.shop.status,
      },
      expiresIn: "1h",
      impersonatedBy: adminUserId,
    });
  } catch (err) {
    console.error("admin open-shop", err);
    return fail(res, 500, "Could not open shop session", "db_error");
  }
});

/**
 * POST /api/admin/accounts/:userId/view-otp
 * Emails a 6-digit OTP from Admin Gmail. Does not log in as the user.
 */
router.post("/accounts/:userId/view-otp", async (req, res) => {
  try {
    const adminUserId = String(req.user?.sub || "").trim();
    if (!adminUserId) return fail(res, 401, "Sign in required");
    const result = await issueViewAccountOtp({
      adminUserId,
      targetUserId: String(req.params.userId || "").trim(),
    });
    return ok(res, result);
  } catch (err) {
    if (err?.code === "otp_not_configured") {
      return fail(res, 503, err.message, "otp_not_configured");
    }
    if (err?.code === "not_found") return fail(res, 404, err.message);
    console.error("admin view-otp", err);
    return fail(res, 500, err?.message || "Could not send OTP", "otp_send_failed");
  }
});

/**
 * POST /api/admin/accounts/:userId/view-otp/verify
 * Body: { code } — on success returns saved account detail (no password).
 */
router.post("/accounts/:userId/view-otp/verify", async (req, res) => {
  try {
    const adminUserId = String(req.user?.sub || "").trim();
    if (!adminUserId) return fail(res, 401, "Sign in required");
    const code = String(req.body?.code || "").trim();
    if (!/^\d{6}$/.test(code)) {
      return fail(res, 400, "Enter the 6-digit OTP", "validation_error");
    }
    const detail = await verifyViewAccountOtp({
      adminUserId,
      targetUserId: String(req.params.userId || "").trim(),
      code,
    });
    return ok(res, detail);
  } catch (err) {
    if (err?.code === "otp_invalid") {
      return fail(res, 401, err.message, "otp_invalid");
    }
    if (err?.code === "not_found") return fail(res, 404, err.message);
    console.error("admin view-otp verify", err);
    return fail(res, 500, "Could not verify OTP", "otp_verify_failed");
  }
});

/** GET /api/admin/accounts/:userId — only after OTP verify (30 min grant). */
router.get("/accounts/:userId", async (req, res) => {
  try {
    const adminUserId = String(req.user?.sub || "").trim();
    const targetUserId = String(req.params.userId || "").trim();
    if (!adminUserId) return fail(res, 401, "Sign in required");
    if (!hasViewAccess(adminUserId, targetUserId)) {
      return fail(
        res,
        403,
        "OTP required to view this account",
        "otp_required",
      );
    }
    const detail = await loadAccountDetail(targetUserId);
    if (!detail) return fail(res, 404, "Account not found");
    return ok(res, detail);
  } catch (err) {
    console.error("admin account detail", err);
    return fail(res, 500, "Could not load account", "db_error");
  }
});

/**
 * PATCH /api/admin/accounts/:userId/password
 * Reset App customer (buyer) login password. No OTP — admin session only.
 * Merchants keep PATCH /api/admin/merchants/:shopId/password.
 */
router.patch("/accounts/:userId/password", async (req, res) => {
  try {
    const userId = String(req.params.userId || "").trim();
    if (!userId) return fail(res, 400, "userId required");
    const parsed = resetPasswordSchema.safeParse(req.body);
    if (!parsed.success) {
      return fail(res, 400, "Password must be at least 4 characters");
    }

    const user = await prisma.user.findUnique({ where: { id: userId } });
    if (!user) return fail(res, 404, "Account not found");
    if (user.role !== "buyer") {
      return fail(
        res,
        400,
        "Only App buyer passwords can be reset here — use Merchants for shop owners",
        "not_buyer",
      );
    }

    const passwordHash = await bcrypt.hash(parsed.data.password, 10);
    await prisma.user.update({
      where: { id: user.id },
      data: { passwordHash, passwordLoginEnabled: true },
    });

    return ok(res, {
      userId: user.id,
      name: user.name,
      email: user.email,
      phone: user.phone,
      passwordLoginEnabled: true,
      updated: true,
    });
  } catch (err) {
    console.error("admin reset buyer password", err);
    return fail(res, 500, "Could not reset password", "db_error");
  }
});

/**
 * GET /api/admin/diagnostics/food-info-null
 * Count Product rows with foodInfoJson NULL (Prisma P2032 / merchant db_error).
 */
router.get("/diagnostics/food-info-null", async (_req, res) => {
  try {
    const rows = await prisma.$queryRawUnsafe(`
      SELECT
        p.\`shopId\` AS shopId,
        s.\`name\` AS shopName,
        s.\`slug\` AS shopSlug,
        COUNT(*) AS nullCount
      FROM \`Product\` p
      LEFT JOIN \`Shop\` s ON s.\`id\` = p.\`shopId\`
      WHERE p.\`foodInfoJson\` IS NULL
      GROUP BY p.\`shopId\`, s.\`name\`, s.\`slug\`
      ORDER BY nullCount DESC
    `);
    const totalRow = await prisma.$queryRawUnsafe(`
      SELECT COUNT(*) AS total FROM \`Product\` WHERE \`foodInfoJson\` IS NULL
    `);
    const total = Number(totalRow?.[0]?.total ?? 0);
    const byShop = (rows || []).map((r) => ({
      shopId: r.shopId,
      shopName: r.shopName || null,
      shopSlug: r.shopSlug || null,
      nullCount: Number(r.nullCount || 0),
    }));
    return ok(res, { total, byShop });
  } catch (err) {
    console.error("food-info-null diagnostic", err);
    return fail(res, 500, "Diagnostic failed", "db_error", {
      detail: String(err?.message || err).slice(0, 300),
    });
  }
});

/**
 * POST /api/admin/diagnostics/food-info-null/backfill
 * Set foodInfoJson = '{}' where NULL (fixes P2032 for all shops).
 */
router.post("/diagnostics/food-info-null/backfill", async (_req, res) => {
  try {
    const before = await prisma.$queryRawUnsafe(
      `SELECT COUNT(*) AS total FROM \`Product\` WHERE \`foodInfoJson\` IS NULL`,
    );
    const updated = await prisma.$executeRawUnsafe(
      `UPDATE \`Product\` SET \`foodInfoJson\` = '{}' WHERE \`foodInfoJson\` IS NULL`,
    );
    const after = await prisma.$queryRawUnsafe(
      `SELECT COUNT(*) AS total FROM \`Product\` WHERE \`foodInfoJson\` IS NULL`,
    );
    return ok(res, {
      before: Number(before?.[0]?.total ?? 0),
      updated: Number(updated || 0),
      after: Number(after?.[0]?.total ?? 0),
    });
  } catch (err) {
    console.error("food-info-null backfill", err);
    return fail(res, 500, "Backfill failed", "db_error", {
      detail: String(err?.message || err).slice(0, 300),
    });
  }
});

/* ─── Mall listing modes (Product setting) ─── */

function mapMallRankShop(s) {
  return {
    id: s.id,
    name: s.name,
    slug: s.slug,
    status: s.status,
    listed: s.listed !== false,
    mallQrShop: s.mallQrShop === true || s.mallQrShop === 1,
    mallSupported: s.mallSupported === true || s.mallSupported === 1,
  };
}

async function loadMallRankingAdminPayload() {
  await ensureMallRankingSchema();
  const config = await loadMallRankingConfig();
  const shops = await prisma.shop.findMany({
    where: { status: "approved" },
    orderBy: { name: "asc" },
    select: {
      id: true,
      name: true,
      slug: true,
      status: true,
      listed: true,
      mallQrShop: true,
      mallSupported: true,
    },
  });
  const products = await prisma.product.findMany({
    where: {
      active: true,
      OR: [{ sellOnMarketplace: true }, { sellOnApp: true }],
    },
    orderBy: [{ updatedAt: "desc" }],
    take: 2000,
    select: {
      id: true,
      name: true,
      imageUrl: true,
      priceKs: true,
      shopId: true,
      mallSponsored: true,
      sellOnMarketplace: true,
      sellOnApp: true,
      shop: { select: { id: true, name: true, mallQrShop: true } },
    },
  });
  return {
    ...config,
    qrShopIds: shops.filter((s) => s.mallQrShop).map((s) => s.id).slice(0, 1),
    supportedShopIds: shops
      .filter((s) => s.mallSupported && !s.mallQrShop)
      .map((s) => s.id),
    shops: shops.map(mapMallRankShop),
    products: products.map((p) => ({
      id: p.id,
      name: p.name,
      imageUrl: p.imageUrl || "",
      priceKs: p.priceKs,
      shopId: p.shopId,
      shopName: p.shop?.name || p.shopId,
      mallSponsored: p.mallSponsored === true || p.mallSponsored === 1,
      shopMallQrShop: p.shop?.mallQrShop === true || p.shop?.mallQrShop === 1,
      sellOnMarketplace: p.sellOnMarketplace === true,
      sellOnApp: p.sellOnApp === true,
    })),
  };
}

/** GET /api/admin/mall-ranking */
router.get("/mall-ranking", async (_req, res) => {
  try {
    return ok(res, await loadMallRankingAdminPayload());
  } catch (err) {
    console.error("admin mall-ranking", err);
    return fail(res, 500, "Could not load mall ranking", "db_error");
  }
});

/** PATCH /api/admin/mall-ranking — mode, percents, QR Shop / supported shops */
router.patch("/mall-ranking", async (req, res) => {
  try {
    await ensureMallRankingSchema();
    const current = await loadMallRankingConfig();
    const mode =
      req.body?.mode != null
        ? normalizeMallRankMode(req.body.mode)
        : current.mode;
    const qrPct = Math.floor(
      Number(req.body?.qrPct ?? req.body?.mallRankQrPct ?? current.qrPct),
    );
    const sponsoredPct = Math.floor(
      Number(
        req.body?.sponsoredPct ??
          req.body?.mallRankSponsoredPct ??
          current.sponsoredPct,
      ),
    );
    const organicPct = Math.floor(
      Number(
        req.body?.organicPct ?? req.body?.mallRankOrganicPct ?? current.organicPct,
      ),
    );
    if (
      ![qrPct, sponsoredPct, organicPct].every(
        (n) => Number.isFinite(n) && n >= 0 && n <= 100,
      ) ||
      qrPct + sponsoredPct + organicPct !== 100
    ) {
      return fail(res, 400, "Balance percents must be 0–100 and sum to 100");
    }
    const pcts = { qrPct, sponsoredPct, organicPct };
    const qrShopIds = Array.isArray(req.body?.qrShopIds)
      ? [...new Set(req.body.qrShopIds.map((id) => String(id).trim()).filter(Boolean))].slice(
          0,
          1,
        )
      : null;
    const supportedShopIds = Array.isArray(req.body?.supportedShopIds)
      ? [
          ...new Set(
            req.body.supportedShopIds.map((id) => String(id).trim()).filter(Boolean),
          ),
        ]
      : null;

    await prisma.platformSettings.upsert({
      where: { id: "default" },
      create: {
        id: "default",
        mallRankingMode: mode,
        mallRankQrPct: pcts.qrPct,
        mallRankSponsoredPct: pcts.sponsoredPct,
        mallRankOrganicPct: pcts.organicPct,
      },
      update: {
        mallRankingMode: mode,
        mallRankQrPct: pcts.qrPct,
        mallRankSponsoredPct: pcts.sponsoredPct,
        mallRankOrganicPct: pcts.organicPct,
      },
    });

    if (qrShopIds) {
      await prisma.shop.updateMany({ data: { mallQrShop: false } });
      if (qrShopIds.length) {
        await prisma.shop.updateMany({
          where: { id: { in: qrShopIds } },
          data: { mallQrShop: true, mallSupported: false },
        });
      }
    }
    if (supportedShopIds) {
      await prisma.shop.updateMany({ data: { mallSupported: false } });
      const supportedOnly = supportedShopIds.filter(
        (id) => !(qrShopIds || []).includes(id),
      );
      if (supportedOnly.length) {
        await prisma.shop.updateMany({
          where: { id: { in: supportedOnly }, mallQrShop: false },
          data: { mallSupported: true },
        });
      }
    }

    return ok(res, await loadMallRankingAdminPayload());
  } catch (err) {
    console.error("admin mall-ranking patch", err);
    return fail(res, 500, "Could not save mall ranking", "db_error");
  }
});

/** PATCH /api/admin/products/:id/sponsored */
router.patch("/products/:id/sponsored", async (req, res) => {
  try {
    await ensureMallRankingSchema();
    const id = String(req.params.id || "").trim();
    if (!id) return fail(res, 400, "product id required");
    if (
      typeof req.body?.mallSponsored !== "boolean" &&
      typeof req.body?.sponsored !== "boolean"
    ) {
      return fail(res, 400, "mallSponsored boolean required");
    }
    const on =
      req.body?.mallSponsored === true || req.body?.sponsored === true;
    const existing = await prisma.product.findUnique({
      where: { id },
      select: { id: true },
    });
    if (!existing) return fail(res, 404, "Product not found");
    const row = await prisma.product.update({
      where: { id },
      data: { mallSponsored: Boolean(on) },
      select: { id: true, mallSponsored: true },
    });
    return ok(res, {
      id: row.id,
      mallSponsored: row.mallSponsored === true,
    });
  } catch (err) {
    console.error("admin product sponsored", err);
    return fail(res, 500, "Could not update sponsored", "db_error");
  }
});

async function previewMallRanking(req, res) {
  try {
    await ensureMallRankingSchema();
    const src = { ...(req.query || {}), ...(req.body || {}) };
    const channel = String(src.channel || "marketplace").toLowerCase() === "app"
      ? "app"
      : "marketplace";
    const config = await loadMallRankingConfig({
      mode: src.mode,
      qrPct: src.qrPct,
      sponsoredPct: src.sponsoredPct,
      organicPct: src.organicPct,
    });
    const limit = Math.min(96, Math.max(8, Number(src.limit) || 48));
    const where = mallBuyerCatalogWhere(channel);
    let products = await findBuyerProducts({
      where,
      orderBy: { updatedAt: "desc" },
      take: 5000,
    });
    products = applyMallRankDraft(products, {
      qrShopIds: Array.isArray(src.qrShopIds) ? src.qrShopIds : undefined,
      supportedShopIds: Array.isArray(src.supportedShopIds)
        ? src.supportedShopIds
        : undefined,
      sponsoredProductIds: Array.isArray(src.sponsoredProductIds)
        ? src.sponsoredProductIds
        : undefined,
    });
    const ranked = rankMallProducts(products, config).slice(0, limit);
    const cards = ranked.map((p) => {
      const mall = toMallProduct(p, null);
      return {
        ...mall,
        bucket: mallRankBucket(p, config.mode),
      };
    });
    await applySystemBadges(cards);
    return ok(res, {
      mode: config.mode,
      qrPct: config.qrPct,
      sponsoredPct: config.sponsoredPct,
      organicPct: config.organicPct,
      channel,
      products: cards,
    });
  } catch (err) {
    console.error("admin mall-ranking preview", err);
    return fail(res, 500, "Could not preview mall ranking", "db_error");
  }
}

/** GET /api/admin/mall-ranking/preview?mode=&channel=marketplace|app */
router.get("/mall-ranking/preview", previewMallRanking);
/** POST draft preview (unsaved shop / sponsored picks) */
router.post("/mall-ranking/preview", previewMallRanking);

export default router;
