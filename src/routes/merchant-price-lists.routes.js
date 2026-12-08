/**
 * Merchant price lists — shop-profile toggle gated.
 * GET/POST /api/merchant/price-lists
 * GET/PATCH/DELETE /api/merchant/price-lists/:id
 * PUT /api/merchant/price-lists/:id/items
 */
import { Router } from "express";
import { z } from "zod";
import { prisma } from "../lib/prisma.js";
import { ok, fail } from "../lib/response.js";
import { requireAuth, requireRole } from "../middlewares/auth.middleware.js";
import { shopIdOrFail, requireShopOwner } from "../lib/merchant-auth.js";
import { ensurePriceListsSchema } from "../lib/ensure-schema.js";
import {
  purgeOrphanPriceListItems,
  serializePriceList,
} from "../lib/price-list.js";

const router = Router();

router.use(requireAuth, requireRole("merchant", "staff"));

async function assertPriceListsReady(res) {
  try {
    await ensurePriceListsSchema();
    return true;
  } catch (err) {
    console.error("price-lists schema", err);
    fail(res, 500, "Price lists schema unavailable", "db_error");
    return false;
  }
}

async function assertPriceListsEnabled(shopId, res) {
  const features = await prisma.shopFeatures.findUnique({ where: { shopId } });
  if (!features?.priceListsEnabled) {
    fail(
      res,
      403,
      "Price lists are off — enable them in Shop profile",
      "price_lists_off",
    );
    return false;
  }
  return true;
}

async function countsForLists(shopId, listIds) {
  if (!listIds.length) {
    return { items: new Map(), customers: new Map() };
  }
  const [itemGroups, phoneGroups] = await Promise.all([
    prisma.priceListItem.groupBy({
      by: ["priceListId"],
      where: { priceListId: { in: listIds } },
      _count: { _all: true },
    }),
    prisma.guestPhoneAccess.groupBy({
      by: ["priceListId"],
      where: { shopId, priceListId: { in: listIds } },
      _count: { _all: true },
    }),
  ]);
  const items = new Map(
    itemGroups.map((g) => [g.priceListId, g._count._all]),
  );
  const customers = new Map(
    phoneGroups
      .filter((g) => g.priceListId)
      .map((g) => [g.priceListId, g._count._all]),
  );
  return { items, customers };
}

/** GET /api/merchant/price-lists */
router.get("/price-lists", async (req, res) => {
  try {
    const shopId = shopIdOrFail(req, res);
    if (!shopId) return;
    if (!(await assertPriceListsReady(res))) return;
    if (!(await assertPriceListsEnabled(shopId, res))) return;

    const rows = await prisma.priceList.findMany({
      where: { shopId },
      orderBy: { updatedAt: "desc" },
    });
    const { items, customers } = await countsForLists(
      shopId,
      rows.map((r) => r.id),
    );
    return ok(
      res,
      rows.map((r) =>
        serializePriceList(r, {
          itemCount: items.get(r.id) || 0,
          customerCount: customers.get(r.id) || 0,
        }),
      ),
    );
  } catch (err) {
    console.error("merchant price-lists list", err);
    return fail(res, 500, "Could not load price lists", "db_error");
  }
});

const createSchema = z.object({
  name: z.string().trim().min(1).max(80),
});

/** POST /api/merchant/price-lists */
router.post("/price-lists", async (req, res) => {
  try {
    const shopId = shopIdOrFail(req, res);
    if (!shopId) return;
    if (!requireShopOwner(req, res)) return;
    if (!(await assertPriceListsReady(res))) return;
    if (!(await assertPriceListsEnabled(shopId, res))) return;

    const parsed = createSchema.safeParse(req.body);
    if (!parsed.success) return fail(res, 400, "name required");

    const row = await prisma.priceList.create({
      data: { shopId, name: parsed.data.name },
    });
    return ok(res.status(201), serializePriceList(row));
  } catch (err) {
    console.error("merchant price-list create", err);
    return fail(res, 500, "Could not create price list", "db_error");
  }
});

/** GET /api/merchant/price-lists/:id */
router.get("/price-lists/:id", async (req, res) => {
  try {
    const shopId = shopIdOrFail(req, res);
    if (!shopId) return;
    if (!(await assertPriceListsReady(res))) return;
    if (!(await assertPriceListsEnabled(shopId, res))) return;

    await purgeOrphanPriceListItems(shopId).catch(() => {});

    const row = await prisma.priceList.findFirst({
      where: { id: req.params.id, shopId },
      include: {
        items: {
          where: { product: { active: true } },
          include: {
            product: {
              select: {
                id: true,
                name: true,
                priceKs: true,
                priceB2bKs: true,
                attributesJson: true,
                templateId: true,
                active: true,
                stock: true,
                imageUrl: true,
              },
            },
          },
          orderBy: { updatedAt: "desc" },
        },
      },
    });
    if (!row) return fail(res, 404, "Price list not found");

    const customerCount = await prisma.guestPhoneAccess.count({
      where: { shopId, priceListId: row.id },
    });

    return ok(res, {
      ...serializePriceList(row, {
        itemCount: row.items.length,
        customerCount,
      }),
      items: row.items.map((it) => ({
        id: it.id,
        productId: it.productId,
        priceKs: it.priceKs,
        product: it.product,
        updatedAt: it.updatedAt,
      })),
    });
  } catch (err) {
    console.error("merchant price-list get", err);
    return fail(res, 500, "Could not load price list", "db_error");
  }
});

const patchSchema = z.object({
  name: z.string().trim().min(1).max(80).optional(),
});

/** PATCH /api/merchant/price-lists/:id */
router.patch("/price-lists/:id", async (req, res) => {
  try {
    const shopId = shopIdOrFail(req, res);
    if (!shopId) return;
    if (!requireShopOwner(req, res)) return;
    if (!(await assertPriceListsReady(res))) return;
    if (!(await assertPriceListsEnabled(shopId, res))) return;

    const existing = await prisma.priceList.findFirst({
      where: { id: req.params.id, shopId },
    });
    if (!existing) return fail(res, 404, "Price list not found");

    const parsed = patchSchema.safeParse(req.body);
    if (!parsed.success) return fail(res, 400, "Invalid body");
    if (!parsed.data.name) return fail(res, 400, "No fields to update");

    const row = await prisma.priceList.update({
      where: { id: existing.id },
      data: { name: parsed.data.name },
    });
    return ok(res, serializePriceList(row));
  } catch (err) {
    console.error("merchant price-list patch", err);
    return fail(res, 500, "Could not update price list", "db_error");
  }
});

/** DELETE /api/merchant/price-lists/:id */
router.delete("/price-lists/:id", async (req, res) => {
  try {
    const shopId = shopIdOrFail(req, res);
    if (!shopId) return;
    if (!requireShopOwner(req, res)) return;
    if (!(await assertPriceListsReady(res))) return;
    if (!(await assertPriceListsEnabled(shopId, res))) return;

    const existing = await prisma.priceList.findFirst({
      where: { id: req.params.id, shopId },
    });
    if (!existing) return fail(res, 404, "Price list not found");

    await prisma.priceList.delete({ where: { id: existing.id } });
    return ok(res, { id: existing.id, deleted: true });
  } catch (err) {
    console.error("merchant price-list delete", err);
    return fail(res, 500, "Could not delete price list", "db_error");
  }
});

const itemsSchema = z.object({
  items: z
    .array(
      z.object({
        productId: z.string().min(1),
        priceKs: z.number().int().positive(),
      }),
    )
    .max(500),
});

/**
 * PUT /api/merchant/price-lists/:id/items
 * Full replace of list lines (product/variant → wholesale Ks).
 */
router.put("/price-lists/:id/items", async (req, res) => {
  try {
    const shopId = shopIdOrFail(req, res);
    if (!shopId) return;
    if (!requireShopOwner(req, res)) return;
    if (!(await assertPriceListsReady(res))) return;
    if (!(await assertPriceListsEnabled(shopId, res))) return;

    const list = await prisma.priceList.findFirst({
      where: { id: req.params.id, shopId },
    });
    if (!list) return fail(res, 404, "Price list not found");

    const parsed = itemsSchema.safeParse(req.body);
    if (!parsed.success) return fail(res, 400, "Invalid items");

    const productIds = [
      ...new Set(parsed.data.items.map((i) => i.productId)),
    ];
    if (productIds.length !== parsed.data.items.length) {
      return fail(res, 400, "Duplicate productId in items");
    }

    if (productIds.length) {
      const owned = await prisma.product.findMany({
        where: { shopId, id: { in: productIds } },
        select: { id: true },
      });
      if (owned.length !== productIds.length) {
        return fail(res, 400, "One or more products are not in this shop");
      }
    }

    await prisma.$transaction(async (tx) => {
      await tx.priceListItem.deleteMany({ where: { priceListId: list.id } });
      if (parsed.data.items.length) {
        await tx.priceListItem.createMany({
          data: parsed.data.items.map((i) => ({
            priceListId: list.id,
            productId: i.productId,
            priceKs: Math.floor(i.priceKs),
          })),
        });
      }
      await tx.priceList.update({
        where: { id: list.id },
        data: { updatedAt: new Date() },
      });
    });

    const items = await prisma.priceListItem.findMany({
      where: { priceListId: list.id },
      include: {
        product: {
          select: {
            id: true,
            name: true,
            priceKs: true,
            priceB2bKs: true,
            attributesJson: true,
            templateId: true,
            active: true,
            stock: true,
            imageUrl: true,
          },
        },
      },
      orderBy: { updatedAt: "desc" },
    });

    return ok(res, {
      id: list.id,
      itemCount: items.length,
      items: items.map((it) => ({
        id: it.id,
        productId: it.productId,
        priceKs: it.priceKs,
        product: it.product,
        updatedAt: it.updatedAt,
      })),
    });
  } catch (err) {
    console.error("merchant price-list items", err);
    return fail(res, 500, "Could not save price list items", "db_error");
  }
});

export default router;
