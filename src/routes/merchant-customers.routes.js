/**
 * Merchant customers — one-time vs registered; wholesale for registered only.
 */
import { Router } from "express";
import { z } from "zod";
import { prisma } from "../lib/prisma.js";
import { ok, fail } from "../lib/response.js";
import { requireAuth, requireRole } from "../middlewares/auth.middleware.js";
import {
  loadStaffAccess,
  requireStaffPermission,
} from "../lib/staff-access.js";
import { normalizePhone } from "../lib/phone.js";
import {
  assertCustomerActivityInput,
  customerActivityToJson,
  DEFAULT_CUSTOMER_ACTIVITY,
} from "../lib/customer-activity.js";
import {
  findRegisteredBuyerByContact,
  getShopCustomerActivityRules,
  isRegisteredBuyer,
  listCustomerOrders,
  listCustomers,
} from "../lib/shop-customers.js";

const router = Router();

router.use(
  requireAuth,
  requireRole("merchant", "staff"),
  loadStaffAccess,
  requireStaffPermission("customers"),
);

function shopIdOrFail(req, res) {
  if (!req.user.shopId) {
    fail(res, 403, "No shop on account");
    return null;
  }
  return req.user.shopId;
}

function parseDate(raw) {
  if (!raw) return null;
  const d = new Date(String(raw));
  return Number.isNaN(d.getTime()) ? null : d;
}

/** GET /api/merchant/customers?type=&from=&to= */
router.get("/customers", async (req, res) => {
  const shopId = shopIdOrFail(req, res);
  if (!shopId) return;
  try {
    const type = String(req.query.type || "all");
    const [rows, activityRules] = await Promise.all([
      listCustomers({
        shopId,
        type: ["one_time", "registered", "all"].includes(type) ? type : "all",
        from: parseDate(req.query.from),
        to: parseDate(req.query.to),
      }),
      getShopCustomerActivityRules(shopId),
    ]);
    return ok(res, { customers: rows, activityRules });
  } catch (err) {
    console.error("merchant customers", err);
    return fail(res, 500, "Could not load customers", "db_error");
  }
});

/** GET /api/merchant/customers/activity-rules */
router.get("/customers/activity-rules", async (req, res) => {
  const shopId = shopIdOrFail(req, res);
  if (!shopId) return;
  try {
    const activityRules = await getShopCustomerActivityRules(shopId);
    return ok(res, activityRules);
  } catch (err) {
    console.error("merchant customer activity-rules get", err);
    return fail(res, 500, "Could not load activity rules", "db_error");
  }
});

const activityRulesSchema = z.object({
  activeMaxDays: z.number().optional(),
  followUpMaxDays: z.number().optional(),
  inactiveAfterDays: z.number().optional(),
  restoreDefaults: z.boolean().optional(),
});

/**
 * PATCH /api/merchant/customers/activity-rules
 * Shop owner only — staff can view statuses but not edit thresholds.
 */
router.patch("/customers/activity-rules", async (req, res) => {
  const shopId = shopIdOrFail(req, res);
  if (!shopId) return;
  if (req.user.role === "staff") {
    return fail(res, 403, "Shop owner only");
  }
  const parsed = activityRulesSchema.safeParse(req.body || {});
  if (!parsed.success) {
    return fail(res, 400, "Invalid activity rules");
  }

  let next;
  try {
    if (parsed.data.restoreDefaults) {
      next = { ...DEFAULT_CUSTOMER_ACTIVITY };
    } else {
      next = assertCustomerActivityInput({
        activeMaxDays: parsed.data.activeMaxDays,
        followUpMaxDays: parsed.data.followUpMaxDays,
        inactiveAfterDays: parsed.data.inactiveAfterDays,
      });
    }
  } catch (err) {
    return fail(res, 400, err?.message || "Invalid activity rules");
  }

  try {
    const json = customerActivityToJson(next);
    try {
      await prisma.shop.update({
        where: { id: shopId },
        data: { customerActivityJson: json },
      });
    } catch {
      await prisma.$executeRawUnsafe(
        `UPDATE \`Shop\` SET \`customerActivityJson\` = ? WHERE \`id\` = ?`,
        json,
        shopId,
      );
    }
    return ok(res, next);
  } catch (err) {
    console.error("merchant customer activity-rules patch", err);
    return fail(res, 500, "Could not save activity rules", "db_error");
  }
});

/** GET /api/merchant/customers/lookup?email= | ?phone= | ?q= */
router.get("/customers/lookup", async (req, res) => {
  const shopId = shopIdOrFail(req, res);
  if (!shopId) return;
  const contact = String(
    req.query.q || req.query.email || req.query.phone || "",
  ).trim();
  if (!contact) {
    return fail(res, 400, "Email or phone required");
  }
  const user = await findRegisteredBuyerByContact(contact);
  if (!user) {
    return fail(res, 404, "No registered QR App user with that email or phone");
  }
  if (!normalizePhone(user.phone)) {
    return fail(res, 400, "That App user has no phone on file");
  }
  const access = await prisma.guestPhoneAccess.findUnique({
    where: {
      shopId_phone: { shopId, phone: normalizePhone(user.phone) },
    },
  });
  return ok(res, {
    buyerId: user.id,
    name: user.name,
    email: user.email,
    phone: normalizePhone(user.phone),
    type: "registered",
    alreadyAdded: Boolean(access),
    wholesaleAllowed: Boolean(access?.b2bAllowed),
  });
});

const addSchema = z
  .object({
    email: z.string().optional(),
    phone: z.string().optional(),
    q: z.string().optional(),
    wholesaleAllowed: z.boolean().optional(),
    note: z.string().max(500).optional(),
  })
  .refine(
    (d) =>
      Boolean(String(d.q || "").trim()) ||
      Boolean(String(d.email || "").trim()) ||
      Boolean(String(d.phone || "").trim()),
    { message: "email or phone required" },
  );

/** POST /api/merchant/customers — add registered App user by email or phone */
router.post("/customers", async (req, res) => {
  const shopId = shopIdOrFail(req, res);
  if (!shopId) return;
  const parsed = addSchema.safeParse(req.body);
  if (!parsed.success) return fail(res, 400, "Email or phone required");

  const contact =
    String(parsed.data.q || "").trim() ||
    String(parsed.data.email || "").trim() ||
    String(parsed.data.phone || "").trim();
  const user = await findRegisteredBuyerByContact(contact);
  if (!user) {
    return fail(res, 404, "No registered QR App user with that email or phone");
  }
  const phone = normalizePhone(user.phone);
  if (!phone) {
    return fail(res, 400, "That App user has no phone on file");
  }

  const wholesaleAllowed = Boolean(parsed.data.wholesaleAllowed);
  const row = await prisma.guestPhoneAccess.upsert({
    where: { shopId_phone: { shopId, phone } },
    create: {
      shopId,
      phone,
      b2bAllowed: wholesaleAllowed,
      note: parsed.data.note,
    },
    update: {
      ...(parsed.data.wholesaleAllowed !== undefined
        ? { b2bAllowed: wholesaleAllowed }
        : {}),
      ...(parsed.data.note !== undefined ? { note: parsed.data.note } : {}),
    },
  });

  return ok(
    res,
    {
      phone: row.phone,
      name: user.name,
      email: user.email,
      buyerId: user.id,
      type: "registered",
      wholesaleAllowed: row.b2bAllowed,
      note: row.note,
      orderCount: 0,
      totalSpentKs: 0,
      lastOrderAt: row.updatedAt,
      shopId,
      source: "added",
    },
    { created: true },
  );
});

/** GET /api/merchant/customers/:phone/orders — order history for detail */
router.get("/customers/:phone/orders", async (req, res) => {
  const shopId = shopIdOrFail(req, res);
  if (!shopId) return;
  try {
    const rows = await listCustomerOrders(shopId, req.params.phone);
    return ok(res, rows);
  } catch (err) {
    console.error("merchant customer orders", err);
    return fail(res, 500, "Could not load orders", "db_error");
  }
});

const wholesaleSchema = z.object({
  wholesaleAllowed: z.boolean(),
});

/**
 * PATCH /api/merchant/customers/:phone/wholesale
 * Registered buyers only.
 */
router.patch("/customers/:phone/wholesale", async (req, res) => {
  const shopId = shopIdOrFail(req, res);
  if (!shopId) return;
  const parsed = wholesaleSchema.safeParse(req.body);
  if (!parsed.success) return fail(res, 400, "wholesaleAllowed required");

  const phone = normalizePhone(req.params.phone);
  if (!phone) return fail(res, 400, "phone required");

  const buyer = await prisma.user.findFirst({
    where: { role: "buyer", phone },
  });
  if (!isRegisteredBuyer(buyer)) {
    return fail(
      res,
      400,
      "Wholesale can only be set for registered QR App customers",
    );
  }

  const row = await prisma.guestPhoneAccess.upsert({
    where: { shopId_phone: { shopId, phone } },
    create: {
      shopId,
      phone,
      b2bAllowed: parsed.data.wholesaleAllowed,
    },
    update: { b2bAllowed: parsed.data.wholesaleAllowed },
  });

  return ok(res, {
    phone: row.phone,
    type: "registered",
    wholesaleAllowed: row.b2bAllowed,
    buyerId: buyer.id,
    name: buyer.name,
    email: buyer.email,
  });
});

const noteSchema = z.object({
  note: z.string().max(500),
});

/** PATCH /api/merchant/customers/:phone/note */
router.patch("/customers/:phone/note", async (req, res) => {
  const shopId = shopIdOrFail(req, res);
  if (!shopId) return;
  const parsed = noteSchema.safeParse(req.body);
  if (!parsed.success) return fail(res, 400, "note required");
  const phone = normalizePhone(req.params.phone);
  if (!phone) return fail(res, 400, "phone required");

  const note = parsed.data.note.trim() || null;
  const row = await prisma.guestPhoneAccess.upsert({
    where: { shopId_phone: { shopId, phone } },
    create: { shopId, phone, b2bAllowed: false, note },
    update: { note },
  });
  return ok(res, { phone: row.phone, note: row.note });
});

const priceListAttachSchema = z.object({
  /** null / "" clears attachment */
  priceListId: z.string().nullable().optional(),
});

/**
 * PATCH /api/merchant/customers/:phone/price-list
 * Attach customer phone to a shop price list (or clear).
 */
router.patch("/customers/:phone/price-list", async (req, res) => {
  const shopId = shopIdOrFail(req, res);
  if (!shopId) return;
  const parsed = priceListAttachSchema.safeParse(req.body);
  if (!parsed.success) return fail(res, 400, "priceListId required");

  const phone = normalizePhone(req.params.phone);
  if (!phone) return fail(res, 400, "phone required");

  let priceListId =
    parsed.data.priceListId == null || parsed.data.priceListId === ""
      ? null
      : String(parsed.data.priceListId);
  let priceListName = null;

  if (priceListId) {
    const list = await prisma.priceList.findFirst({
      where: { id: priceListId, shopId },
      select: { id: true, name: true },
    });
    if (!list) return fail(res, 404, "Price list not found");
    priceListId = list.id;
    priceListName = list.name;
  }

  const row = await prisma.guestPhoneAccess.upsert({
    where: { shopId_phone: { shopId, phone } },
    create: {
      shopId,
      phone,
      b2bAllowed: false,
      priceListId,
    },
    update: { priceListId },
  });

  return ok(res, {
    phone: row.phone,
    priceListId: row.priceListId,
    priceListName,
  });
});

export default router;
