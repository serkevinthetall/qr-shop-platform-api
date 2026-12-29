import { Router } from "express";
import bcrypt from "bcryptjs";
import { z } from "zod";
import { prisma } from "../lib/prisma.js";
import { ok, fail } from "../lib/response.js";
import { requireAuth, requireRole } from "../middlewares/auth.middleware.js";
import { shopIdOrFail, requireShopOwner } from "../lib/merchant-auth.js";
import { normalizePhone } from "../lib/phone.js";
import {
  attachStaffPermissions,
  attachStaffPermissionsList,
  loadStaffAccess,
  parseStaffPermissions,
  writeStaffPermissionsJson,
} from "../lib/staff-access.js";
import { ensureStaffPermissionsColumn } from "../lib/ensure-schema.js";
import { listStaffActivity } from "../lib/staff-activity.js";
import { publishStaffAccessEvent } from "../lib/realtime.js";
import { revokeAllUserAuthSessions } from "../lib/auth-sessions.js";
import {
  STAFF_LIMIT_MESSAGE,
  STAFF_SUBSCRIPTION_DUE_MESSAGE,
  shopHasStaffSlot,
  shopStaffPeriodActive,
} from "../lib/staff-limit.js";

const router = Router();

router.use(requireAuth, requireRole("merchant", "staff"), loadStaffAccess);

function publicStaff(u) {
  return {
    id: u.id,
    name: u.name,
    email: u.email,
    phone: u.phone,
    active: u.active !== false,
    permissions: parseStaffPermissions(u.staffPermissionsJson),
    createdAt: u.createdAt,
    updatedAt: u.updatedAt,
  };
}

function normalizeEmail(raw) {
  return String(raw || "")
    .trim()
    .toLowerCase();
}

const createSchema = z.object({
  name: z.string().min(1),
  email: z.string().email(),
  phone: z.string().min(6),
  password: z.string().min(4),
  active: z.boolean().optional(),
  permissions: z.record(z.boolean()).optional(),
});

/** GET /api/merchant/staff — roster (owner) */
router.get("/staff", async (req, res) => {
  try {
    const shopId = shopIdOrFail(req, res);
    if (!shopId) return;
    if (!requireShopOwner(req, res)) return;
    await ensureStaffPermissionsColumn().catch(() => {});

    const rows = await prisma.user.findMany({
      where: { shopId, role: "staff" },
      orderBy: { name: "asc" },
    });
    await attachStaffPermissionsList(rows);
    return ok(res, rows.map(publicStaff));
  } catch (err) {
    console.error("merchant staff list", err);
    return fail(res, 500, "Could not load staff", "db_error");
  }
});

/** GET /api/merchant/staff/:id/activity — what this staff did (owner) */
router.get("/staff/:id/activity", async (req, res) => {
  try {
    const shopId = shopIdOrFail(req, res);
    if (!shopId) return;
    if (!requireShopOwner(req, res)) return;

    const staff = await prisma.user.findFirst({
      where: { id: req.params.id, shopId, role: "staff" },
      select: { id: true },
    });
    if (!staff) return fail(res, 404, "Staff not found");

    const rows = await listStaffActivity({
      shopId,
      staffId: staff.id,
      take: Number(req.query.take) || 100,
    });
    return ok(res, rows);
  } catch (err) {
    console.error("merchant staff activity", err);
    return fail(res, 500, "Could not load staff activity", "db_error");
  }
});

/** POST /api/merchant/staff — add staff (owner) */
router.post("/staff", async (req, res) => {
  try {
    const shopId = shopIdOrFail(req, res);
    if (!shopId) return;
    if (!requireShopOwner(req, res)) return;
    await ensureStaffPermissionsColumn().catch(() => {});

    if (!(await shopStaffPeriodActive(shopId))) {
      return fail(
        res,
        403,
        STAFF_SUBSCRIPTION_DUE_MESSAGE,
        "staff_subscription_due",
      );
    }
    if (!(await shopHasStaffSlot(shopId))) {
      return fail(res, 403, STAFF_LIMIT_MESSAGE, "staff_limit");
    }

    const parsed = createSchema.safeParse(req.body);
    if (!parsed.success) {
      return fail(res, 400, "Name, email, phone, and password are required");
    }

    const phone = normalizePhone(parsed.data.phone);
    const email = normalizeEmail(parsed.data.email);
    const phoneTaken = await prisma.user.findFirst({
      where: { OR: [{ phone }, { phone: parsed.data.phone }] },
    });
    if (phoneTaken) return fail(res, 409, "Phone already registered");
    const emailTaken = await prisma.user.findFirst({ where: { email } });
    if (emailTaken) return fail(res, 409, "Email already registered");

    const passwordHash = await bcrypt.hash(parsed.data.password, 10);
    const row = await prisma.user.create({
      data: {
        role: "staff",
        name: parsed.data.name.trim(),
        email,
        phone,
        passwordHash,
        shopId,
        active: parsed.data.active !== false,
      },
    });
    await writeStaffPermissionsJson(row.id, parsed.data.permissions);
    await attachStaffPermissions(row);
    return ok(res.status(201), publicStaff(row));
  } catch (err) {
    console.error("merchant staff create", err);
    return fail(res, 500, "Could not create staff", "db_error");
  }
});

/** PATCH /api/merchant/staff/:id — name / email / phone / active / password / permissions */
router.patch("/staff/:id", async (req, res) => {
  try {
    const shopId = shopIdOrFail(req, res);
    if (!shopId) return;
    if (!requireShopOwner(req, res)) return;
    await ensureStaffPermissionsColumn().catch(() => {});

    const existing = await prisma.user.findFirst({
      where: { id: req.params.id, shopId, role: "staff" },
    });
    if (!existing) return fail(res, 404, "Staff not found");

    const data = {};
    if (req.body.name != null) {
      const name = String(req.body.name).trim();
      if (!name) return fail(res, 400, "Enter a name");
      data.name = name;
    }
    if (typeof req.body.active === "boolean") {
      if (req.body.active === true && existing.active === false) {
        if (!(await shopStaffPeriodActive(shopId))) {
          return fail(
            res,
            403,
            STAFF_SUBSCRIPTION_DUE_MESSAGE,
            "staff_subscription_due",
          );
        }
        if (!(await shopHasStaffSlot(shopId))) {
          return fail(res, 403, STAFF_LIMIT_MESSAGE, "staff_limit");
        }
      }
      data.active = req.body.active;
    }
    if (req.body.email != null) {
      const email = normalizeEmail(req.body.email);
      if (!email.includes("@")) return fail(res, 400, "Enter a valid email");
      const taken = await prisma.user.findFirst({
        where: { email, NOT: { id: existing.id } },
      });
      if (taken) return fail(res, 409, "Email already registered");
      data.email = email;
    }
    if (req.body.phone != null) {
      const phone = normalizePhone(req.body.phone);
      if (!phone || phone.replace(/\D/g, "").length < 6) {
        return fail(res, 400, "Enter a valid phone number");
      }
      const taken = await prisma.user.findFirst({
        where: {
          OR: [{ phone }, { phone: String(req.body.phone) }],
          NOT: { id: existing.id },
        },
      });
      if (taken) return fail(res, 409, "Phone already registered");
      data.phone = phone;
    }
    if (req.body.password != null && String(req.body.password).trim()) {
      const password = String(req.body.password);
      if (password.length < 4) {
        return fail(res, 400, "Password must be at least 4 characters");
      }
      data.passwordHash = await bcrypt.hash(password, 10);
    }
    if (Object.keys(data).length === 0 && req.body.permissions == null) {
      return fail(res, 400, "Nothing to update");
    }

    const row =
      Object.keys(data).length === 0
        ? existing
        : await prisma.user.update({
            where: { id: existing.id },
            data,
          });
    if (req.body.permissions != null) {
      await writeStaffPermissionsJson(existing.id, req.body.permissions);
    }
    await attachStaffPermissions(row);
    if (data.active === false) {
      await revokeAllUserAuthSessions(existing.id);
      publishStaffAccessEvent(existing.id, shopId, "inactive");
    } else {
      publishStaffAccessEvent(existing.id, shopId, "updated");
    }
    return ok(res, publicStaff(row));
  } catch (err) {
    console.error("merchant staff patch", err);
    return fail(res, 500, "Could not update staff", "db_error");
  }
});

/** DELETE /api/merchant/staff/:id — deactivate or hard-remove */
router.delete("/staff/:id", async (req, res) => {
  try {
    const shopId = shopIdOrFail(req, res);
    if (!shopId) return;
    if (!requireShopOwner(req, res)) return;

    const existing = await prisma.user.findFirst({
      where: { id: req.params.id, shopId, role: "staff" },
    });
    if (!existing) return fail(res, 404, "Staff not found");

    const hard = req.query.hard === "1" || req.query.hard === "true";
    if (hard) {
      await revokeAllUserAuthSessions(existing.id);
      await prisma.user.delete({ where: { id: existing.id } });
      publishStaffAccessEvent(existing.id, shopId, "removed");
      return ok(res, { id: existing.id, deleted: true });
    }

    const row = await prisma.user.update({
      where: { id: existing.id },
      data: { active: false },
    });
    await revokeAllUserAuthSessions(existing.id);
    await attachStaffPermissions(row);
    publishStaffAccessEvent(existing.id, shopId, "removed");
    return ok(res, publicStaff(row));
  } catch (err) {
    console.error("merchant staff delete", err);
    return fail(res, 500, "Could not remove staff", "db_error");
  }
});

export default router;
