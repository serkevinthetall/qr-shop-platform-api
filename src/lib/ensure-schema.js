import { prisma } from "./prisma.js";
import { parseStoreStyle, storeStyleToJson } from "./store-style.js";

let expressColumnReady = false;
let wholesaleMinQtyReady = false;
let productBadgeTableReady = false;
let productBadgeRuleReady = false;
let adminViewOtpTableReady = false;
let passwordLoginEnabledReady = false;
let chatReadColumnsReady = false;
let orderReadColumnReady = false;
let orderBuyerNoteReady = false;
let orderPreferredDeliveryDateReady = false;
let bogoAlwaysOnReady = false;
let merchantNotifyTablesReady = false;
let buyerNotifyTablesReady = false;
let productFoodInfoReady = false;
let shopSubscriptionReady = false;
let platformSettingsMerchantMaintReady = false;
let compareAtB2bReady = false;
let attributesJsonLongTextReady = false;
let shopStoreStyleTextReady = false;
let priceListsReady = false;
let shopActivityReady = false;
let authSessionReady = false;
let orderStageEventsReady = false;
let customerActivityJsonReady = false;
let mallRankingSchemaReady = false;
let productMediaReady = false;
let staffPermissionsReady = false;
let staffActivityReady = false;
let shopStaffLimitReady = false;
let stockCountStartedReady = false;
let chatAudioReady = false;

function isDupColumn(err) {
  const msg = String(err?.message || err);
  return (
    /Duplicate column/i.test(msg) ||
    /already exists/i.test(msg) ||
    err?.code === "ER_DUP_FIELDNAME"
  );
}

/**
 * Hostinger MySQL is not always synced via prisma db push.
 * Ensure Express state-fee column exists before ShopDelivery reads/writes.
 */
export async function ensureExpressZonesColumn() {
  if (expressColumnReady) return;
  try {
    await prisma.$executeRawUnsafe(`
      ALTER TABLE \`ShopDelivery\`
      ADD COLUMN \`expressZonesJson\` JSON NULL
    `);
    console.log("ensure-schema: added ShopDelivery.expressZonesJson");
  } catch (err) {
    if (isDupColumn(err)) {
      /* already migrated */
    } else {
      console.warn("ensure-schema: expressZonesJson", String(err?.message || err).slice(0, 240));
      throw err;
    }
  }
  expressColumnReady = true;
}

/** Qty-threshold wholesale on Product (Hostinger may lack prisma db push). */
export async function ensureWholesaleMinQtyColumn() {
  if (wholesaleMinQtyReady) return;
  try {
    await prisma.$executeRawUnsafe(`
      ALTER TABLE \`Product\`
      ADD COLUMN \`wholesaleMinQty\` INT NULL
    `);
    console.log("ensure-schema: added Product.wholesaleMinQty");
  } catch (err) {
    if (isDupColumn(err)) {
      /* already migrated */
    } else {
      console.warn("ensure-schema: wholesaleMinQty", String(err?.message || err).slice(0, 240));
      throw err;
    }
  }
  wholesaleMinQtyReady = true;
}

/** Admin-controlled product badge catalog (Hostinger may lack prisma db push). */
export async function ensureProductBadgeTable() {
  if (productBadgeTableReady) {
    await ensureProductBadgeRuleColumn();
    return;
  }
  try {
    await prisma.$executeRawUnsafe(`
      CREATE TABLE IF NOT EXISTS \`ProductBadge\` (
        \`id\` VARCHAR(191) NOT NULL,
        \`name\` VARCHAR(191) NOT NULL,
        \`nameMy\` VARCHAR(191) NULL,
        \`sortOrder\` INT NOT NULL DEFAULT 0,
        \`active\` BOOLEAN NOT NULL DEFAULT true,
        \`rule\` VARCHAR(191) NULL,
        PRIMARY KEY (\`id\`),
        UNIQUE KEY \`ProductBadge_name_key\` (\`name\`)
      ) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci
    `);
    console.log("ensure-schema: ensured ProductBadge table");
  } catch (err) {
    console.warn(
      "ensure-schema: ProductBadge",
      String(err?.message || err).slice(0, 240),
    );
    throw err;
  }
  productBadgeTableReady = true;
  await ensureProductBadgeRuleColumn();
}

/** Hostinger ProductBadge rows created before system rules. */
export async function ensureProductBadgeRuleColumn() {
  if (productBadgeRuleReady) return;
  try {
    await prisma.$executeRawUnsafe(`
      ALTER TABLE \`ProductBadge\`
      ADD COLUMN \`rule\` VARCHAR(191) NULL
    `);
    console.log("ensure-schema: added ProductBadge.rule");
  } catch (err) {
    if (isDupColumn(err)) {
      /* already migrated */
    } else {
      console.warn(
        "ensure-schema: ProductBadge.rule",
        String(err?.message || err).slice(0, 240),
      );
      throw err;
    }
  }
  productBadgeRuleReady = true;
}

/** Admin OTP challenges for viewing buyer/merchant accounts. */
export async function ensureAdminViewOtpTable() {
  if (adminViewOtpTableReady) return;
  try {
    await prisma.$executeRawUnsafe(`
      CREATE TABLE IF NOT EXISTS \`AdminViewOtp\` (
        \`id\` VARCHAR(191) NOT NULL,
        \`adminUserId\` VARCHAR(191) NOT NULL,
        \`targetUserId\` VARCHAR(191) NOT NULL,
        \`codeHash\` VARCHAR(191) NOT NULL,
        \`expiresAt\` DATETIME(3) NOT NULL,
        \`consumedAt\` DATETIME(3) NULL,
        \`createdAt\` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
        PRIMARY KEY (\`id\`),
        INDEX \`AdminViewOtp_adminUserId_targetUserId_idx\` (\`adminUserId\`, \`targetUserId\`),
        INDEX \`AdminViewOtp_expiresAt_idx\` (\`expiresAt\`)
      ) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci
    `);
    console.log("ensure-schema: ensured AdminViewOtp table");
  } catch (err) {
    console.warn(
      "ensure-schema: AdminViewOtp",
      String(err?.message || err).slice(0, 240),
    );
    throw err;
  }
  adminViewOtpTableReady = true;
}

/** Buyer App vs one-time — Hostinger may lack prisma db push. */
export async function ensurePasswordLoginEnabledColumn() {
  if (passwordLoginEnabledReady) return;
  try {
    await prisma.$executeRawUnsafe(`
      ALTER TABLE \`User\`
      ADD COLUMN \`passwordLoginEnabled\` BOOLEAN NOT NULL DEFAULT true
    `);
    console.log("ensure-schema: added User.passwordLoginEnabled");
  } catch (err) {
    if (isDupColumn(err)) {
      /* already migrated */
    } else {
      console.warn(
        "ensure-schema: passwordLoginEnabled",
        String(err?.message || err).slice(0, 240),
      );
      throw err;
    }
  }
  passwordLoginEnabledReady = true;
}

/** ChatThread read receipts (Hostinger may lack prisma db push). */
export async function ensureChatReadColumns() {
  if (chatReadColumnsReady) return;
  for (const col of ["merchantLastReadAt", "buyerLastReadAt"]) {
    try {
      await prisma.$executeRawUnsafe(`
        ALTER TABLE \`ChatThread\`
        ADD COLUMN \`${col}\` DATETIME(3) NULL
      `);
      console.log(`ensure-schema: added ChatThread.${col}`);
    } catch (err) {
      if (isDupColumn(err)) {
        /* already migrated */
      } else {
        console.warn(
          `ensure-schema: ChatThread.${col}`,
          String(err?.message || err).slice(0, 240),
        );
      }
    }
  }
  chatReadColumnsReady = true;
}

/** Order merchant open/read receipts. */
export async function ensureOrderMerchantLastReadColumn() {
  if (orderReadColumnReady) return;
  try {
    await prisma.$executeRawUnsafe(`
      ALTER TABLE \`Order\`
      ADD COLUMN \`merchantLastReadAt\` DATETIME(3) NULL
    `);
    console.log("ensure-schema: added Order.merchantLastReadAt");
  } catch (err) {
    if (isDupColumn(err)) {
      /* already migrated */
    } else {
      console.warn(
        "ensure-schema: Order.merchantLastReadAt",
        String(err?.message || err).slice(0, 240),
      );
    }
  }
  orderReadColumnReady = true;
}

/** Buyer checkout note (QR App delivery notes → Merchant order detail). */
export async function ensureOrderBuyerNoteColumn() {
  if (orderBuyerNoteReady) return;
  try {
    await prisma.$executeRawUnsafe(`
      ALTER TABLE \`Order\`
      ADD COLUMN \`buyerNote\` VARCHAR(1000) NULL
    `);
    console.log("ensure-schema: added Order.buyerNote");
  } catch (err) {
    if (isDupColumn(err)) {
      /* already migrated */
    } else {
      console.warn(
        "ensure-schema: Order.buyerNote",
        String(err?.message || err).slice(0, 240),
      );
    }
  }
  orderBuyerNoteReady = true;
}

/** Soft preferred delivery day YYYY-MM-DD (not SLA). */
export async function ensureOrderPreferredDeliveryDateColumn() {
  if (orderPreferredDeliveryDateReady) return;
  try {
    await prisma.$executeRawUnsafe(`
      ALTER TABLE \`Order\`
      ADD COLUMN \`preferredDeliveryDate\` VARCHAR(10) NULL
    `);
    console.log("ensure-schema: added Order.preferredDeliveryDate");
  } catch (err) {
    if (isDupColumn(err)) {
      /* already migrated */
    } else {
      console.warn(
        "ensure-schema: Order.preferredDeliveryDate",
        String(err?.message || err).slice(0, 240),
      );
    }
  }
  orderPreferredDeliveryDateReady = true;
}

/** Buy 1 Get 1 is core — flip any shops still Off from the old Admin module. */
export async function ensureBogoAlwaysOn() {
  if (bogoAlwaysOnReady) return;
  try {
    const result = await prisma.$executeRawUnsafe(`
      UPDATE \`ShopFeatures\`
      SET \`bogoEnabled\` = 1
      WHERE \`bogoEnabled\` = 0
    `);
    if (Number(result) > 0) {
      console.log(`ensure-schema: enabled bogo for ${result} shop(s)`);
    }
  } catch (err) {
    console.warn(
      "ensure-schema: bogoAlwaysOn",
      String(err?.message || err).slice(0, 240),
    );
  }
  bogoAlwaysOnReady = true;
}

/** Merchant Expo tokens + in-app notification feed. */
export async function ensureMerchantNotifyTables() {
  if (merchantNotifyTablesReady) return;
  try {
    await prisma.$executeRawUnsafe(`
      CREATE TABLE IF NOT EXISTS \`DevicePushToken\` (
        \`id\` VARCHAR(191) NOT NULL,
        \`userId\` VARCHAR(191) NOT NULL,
        \`token\` VARCHAR(512) NOT NULL,
        \`platform\` VARCHAR(32) NULL,
        \`notifyOrders\` BOOLEAN NOT NULL DEFAULT true,
        \`notifyMessages\` BOOLEAN NOT NULL DEFAULT true,
        \`updatedAt\` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3) ON UPDATE CURRENT_TIMESTAMP(3),
        \`createdAt\` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
        PRIMARY KEY (\`id\`),
        UNIQUE KEY \`DevicePushToken_token_key\` (\`token\`),
        KEY \`DevicePushToken_userId_idx\` (\`userId\`)
      ) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci
    `);
    await prisma.$executeRawUnsafe(`
      CREATE TABLE IF NOT EXISTS \`MerchantNotification\` (
        \`id\` VARCHAR(191) NOT NULL,
        \`shopId\` VARCHAR(191) NOT NULL,
        \`kind\` VARCHAR(32) NOT NULL,
        \`title\` VARCHAR(255) NOT NULL,
        \`body\` VARCHAR(1000) NOT NULL,
        \`titleMy\` VARCHAR(255) NULL,
        \`bodyMy\` VARCHAR(1000) NULL,
        \`dataJson\` TEXT NULL,
        \`readAt\` DATETIME(3) NULL,
        \`createdAt\` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
        PRIMARY KEY (\`id\`),
        KEY \`MerchantNotification_shopId_createdAt_idx\` (\`shopId\`, \`createdAt\`)
      ) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci
    `);
    console.log("ensure-schema: ensured DevicePushToken + MerchantNotification");
    merchantNotifyTablesReady = true;
  } catch (err) {
    console.warn(
      "ensure-schema: merchantNotify",
      String(err?.message || err).slice(0, 240),
    );
    // Do not mark ready on failure — next request must retry CREATE TABLE.
  }
}

/** QR App buyer inbox + language on DevicePushToken. */
export async function ensureBuyerNotifyTables() {
  if (buyerNotifyTablesReady) return;
  await ensureMerchantNotifyTables();
  try {
    await prisma.$executeRawUnsafe(`
      ALTER TABLE \`DevicePushToken\`
      ADD COLUMN \`language\` VARCHAR(8) NULL
    `);
    console.log("ensure-schema: added DevicePushToken.language");
  } catch (err) {
    if (!isDupColumn(err)) {
      console.warn(
        "ensure-schema: DevicePushToken.language",
        String(err?.message || err).slice(0, 240),
      );
    }
  }
  try {
    await prisma.$executeRawUnsafe(`
      CREATE TABLE IF NOT EXISTS \`BuyerNotification\` (
        \`id\` VARCHAR(191) NOT NULL,
        \`kind\` VARCHAR(32) NOT NULL,
        \`title\` VARCHAR(255) NOT NULL,
        \`body\` VARCHAR(1000) NOT NULL,
        \`titleMy\` VARCHAR(255) NULL,
        \`bodyMy\` VARCHAR(1000) NULL,
        \`productId\` VARCHAR(191) NULL,
        \`productName\` VARCHAR(255) NULL,
        \`ribbonName\` VARCHAR(120) NULL,
        \`couponCode\` VARCHAR(64) NULL,
        \`amount\` INT NULL,
        \`dataJson\` TEXT NULL,
        \`createdAt\` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
        PRIMARY KEY (\`id\`),
        KEY \`BuyerNotification_createdAt_idx\` (\`createdAt\`)
      ) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci
    `);
    console.log("ensure-schema: ensured BuyerNotification");
  } catch (err) {
    console.warn(
      "ensure-schema: BuyerNotification",
      String(err?.message || err).slice(0, 240),
    );
  }
  try {
    await prisma.$executeRawUnsafe(`
      ALTER TABLE \`BuyerNotification\`
      ADD COLUMN \`userId\` VARCHAR(191) NULL
    `);
    console.log("ensure-schema: added BuyerNotification.userId");
  } catch (err) {
    if (!isDupColumn(err)) {
      console.warn(
        "ensure-schema: BuyerNotification.userId",
        String(err?.message || err).slice(0, 240),
      );
    }
  }
  try {
    await prisma.$executeRawUnsafe(`
      CREATE INDEX \`BuyerNotification_userId_createdAt_idx\`
      ON \`BuyerNotification\` (\`userId\`, \`createdAt\`)
    `);
  } catch (err) {
    if (!String(err?.message || err).includes("Duplicate")) {
      console.warn(
        "ensure-schema: BuyerNotification.userId index",
        String(err?.message || err).slice(0, 240),
      );
    }
  }
  buyerNotifyTablesReady = true;
}

/** Optional food information sheet on Product (Hostinger may lack prisma db push). */
export async function ensureProductFoodInfoColumn() {
  if (productFoodInfoReady) return;
  try {
    await prisma.$executeRawUnsafe(`
      ALTER TABLE \`Product\`
      ADD COLUMN \`foodInfoJson\` LONGTEXT NULL
    `);
    console.log("ensure-schema: added Product.foodInfoJson");
  } catch (err) {
    if (isDupColumn(err)) {
      /* already migrated */
    } else {
      console.warn(
        "ensure-schema: foodInfoJson",
        String(err?.message || err).slice(0, 240),
      );
      /** Do not mark ready — next request retries ALTER. */
      throw err;
    }
  }
  /** Prisma schema: String (non-null). NULL rows → P2032 on find/update. */
  try {
    const n = await prisma.$executeRawUnsafe(
      `UPDATE \`Product\` SET \`foodInfoJson\` = '{}' WHERE \`foodInfoJson\` IS NULL`,
    );
    if (n) {
      console.log(`ensure-schema: backfilled foodInfoJson NULL → '{}' (${n} rows)`);
    }
  } catch (err) {
    console.warn(
      "ensure-schema: foodInfoJson null backfill",
      String(err?.message || err).slice(0, 240),
    );
  }
  productFoodInfoReady = true;
}

/** Main photo gallery + optional video. Old rows keep using imageUrl. */
export async function ensureProductMediaColumns() {
  if (productMediaReady) return;
  try {
    await prisma.$executeRawUnsafe(`
      ALTER TABLE \`Product\`
      ADD COLUMN \`galleryJson\` LONGTEXT NULL
    `);
    console.log("ensure-schema: added Product.galleryJson");
  } catch (err) {
    if (!isDupColumn(err)) {
      console.warn(
        "ensure-schema: galleryJson",
        String(err?.message || err).slice(0, 240),
      );
      throw err;
    }
  }
  try {
    await prisma.$executeRawUnsafe(`
      ALTER TABLE \`Product\`
      ADD COLUMN \`videoUrl\` VARCHAR(1024) NULL
    `);
    console.log("ensure-schema: added Product.videoUrl");
  } catch (err) {
    if (!isDupColumn(err)) {
      console.warn(
        "ensure-schema: videoUrl",
        String(err?.message || err).slice(0, 240),
      );
      throw err;
    }
  }
  try {
    await prisma.$executeRawUnsafe(
      `UPDATE \`Product\` SET \`galleryJson\` = '[]' WHERE \`galleryJson\` IS NULL`,
    );
  } catch (err) {
    console.warn(
      "ensure-schema: galleryJson null backfill",
      String(err?.message || err).slice(0, 240),
    );
  }
  productMediaReady = true;
}

/** Shop subscription columns (Hostinger may lack prisma db push). */
export async function ensureShopSubscriptionColumns() {
  if (shopSubscriptionReady) return;
  const cols = [
    ["subPlan", "VARCHAR(32) NULL"],
    ["subStatus", "VARCHAR(32) NOT NULL DEFAULT 'none'"],
    ["subSignedUpAt", "DATETIME(3) NULL"],
    ["subExpiresAt", "DATETIME(3) NULL"],
  ];
  for (const [col, def] of cols) {
    try {
      await prisma.$executeRawUnsafe(`
        ALTER TABLE \`Shop\`
        ADD COLUMN \`${col}\` ${def}
      `);
      console.log(`ensure-schema: added Shop.${col}`);
    } catch (err) {
      if (isDupColumn(err)) {
        /* already migrated */
      } else {
        console.warn(
          `ensure-schema: Shop.${col}`,
          String(err?.message || err).slice(0, 240),
        );
        throw err;
      }
    }
  }
  shopSubscriptionReady = true;
}

/** Admin staff create quota. New shops start at 0. */
export async function ensureShopStaffLimitColumn() {
  if (shopStaffLimitReady) return;
  try {
    await prisma.$executeRawUnsafe(`
      ALTER TABLE \`Shop\`
      ADD COLUMN \`staffLimit\` INT NOT NULL DEFAULT 0
    `);
    console.log("ensure-schema: added Shop.staffLimit");
  } catch (err) {
    if (isDupColumn(err)) {
      /* already migrated */
    } else {
      console.warn(
        "ensure-schema: Shop.staffLimit",
        String(err?.message || err).slice(0, 240),
      );
      throw err;
    }
  }
  shopStaffLimitReady = true;
}

/** Buyer ↔ merchant voice notes on ChatMessage. */
export async function ensureChatAudioColumns() {
  if (chatAudioReady) return;
  for (const col of [
    { name: "audioUrl", sql: "VARCHAR(800) NULL" },
    { name: "audioDurationMs", sql: "INT NULL" },
  ]) {
    try {
      await prisma.$executeRawUnsafe(`
        ALTER TABLE \`ChatMessage\`
        ADD COLUMN \`${col.name}\` ${col.sql}
      `);
      console.log(`ensure-schema: added ChatMessage.${col.name}`);
    } catch (err) {
      if (isDupColumn(err)) {
        /* already migrated */
      } else {
        console.warn(
          `ensure-schema: ChatMessage.${col.name}`,
          String(err?.message || err).slice(0, 240),
        );
      }
    }
  }
  chatAudioReady = true;
}

/** Admin-controlled Merchant maintenance flags on PlatformSettings. */
export async function ensurePlatformSettingsMerchantMaintenance() {
  if (platformSettingsMerchantMaintReady) return;
  const cols = [
    ["merchantMaintenance", "TINYINT(1) NOT NULL DEFAULT 0"],
    ["merchantMaintenanceMessage", "VARCHAR(500) NULL"],
  ];
  for (const [col, def] of cols) {
    try {
      await prisma.$executeRawUnsafe(`
        ALTER TABLE \`PlatformSettings\`
        ADD COLUMN \`${col}\` ${def}
      `);
      console.log(`ensure-schema: added PlatformSettings.${col}`);
    } catch (err) {
      if (isDupColumn(err)) {
        /* already migrated */
      } else {
        console.warn(
          `ensure-schema: PlatformSettings.${col}`,
          String(err?.message || err).slice(0, 240),
        );
        throw err;
      }
    }
  }
  platformSettingsMerchantMaintReady = true;
}

/** Wholesale compare-at (strikethrough) — mirrors compareAtKs for retail. */
export async function ensureCompareAtB2bKsColumn() {
  if (compareAtB2bReady) return;
  try {
    await prisma.$executeRawUnsafe(`
      ALTER TABLE \`Product\`
      ADD COLUMN \`compareAtB2bKs\` INT NULL
    `);
    console.log("ensure-schema: added Product.compareAtB2bKs");
  } catch (err) {
    if (isDupColumn(err)) {
      /* already migrated */
    } else {
      console.warn(
        "ensure-schema: compareAtB2bKs",
        String(err?.message || err).slice(0, 240),
      );
      throw err;
    }
  }
  compareAtB2bReady = true;
}

/**
 * Promo JSON in attributes was truncated on VARCHAR(191).
 * Widen so __promotion / __compareAtB2bKs survive product saves.
 */
let sellWhenOutOfStockReady = false;
let sellWhenOutOfStockBackfillReady = false;

/**
 * One-shot: existing stock ≤ 0 SKUs keep selling (pre–hide-OOS behavior).
 * Merchants can turn the toggle Off later per product.
 */
async function backfillSellWhenOutOfStockForExistingOos() {
  if (sellWhenOutOfStockBackfillReady) return;
  try {
    try {
      await prisma.$executeRawUnsafe(`
        ALTER TABLE \`PlatformSettings\`
        ADD COLUMN \`sellWhenOutOfStockBackfilled\` TINYINT(1) NOT NULL DEFAULT 0
      `);
      console.log(
        "ensure-schema: added PlatformSettings.sellWhenOutOfStockBackfilled",
      );
    } catch (err) {
      if (!isDupColumn(err)) {
        console.warn(
          "ensure-schema: sellWhenOutOfStockBackfilled col",
          String(err?.message || err).slice(0, 240),
        );
      }
    }

    const rows = await prisma.$queryRawUnsafe(`
      SELECT \`sellWhenOutOfStockBackfilled\` AS done
      FROM \`PlatformSettings\`
      WHERE \`id\` = 'default'
      LIMIT 1
    `);
    const done =
      Array.isArray(rows) &&
      rows[0] &&
      (rows[0].done === 1 ||
        rows[0].done === true ||
        rows[0].done === "1");
    if (done) {
      sellWhenOutOfStockBackfillReady = true;
      return;
    }

    const updated = await prisma.$executeRawUnsafe(`
      UPDATE \`Product\`
      SET \`sellWhenOutOfStock\` = 1
      WHERE \`stock\` <= 0 AND \`sellWhenOutOfStock\` = 0
    `);
    await prisma.$executeRawUnsafe(`
      UPDATE \`PlatformSettings\`
      SET \`sellWhenOutOfStockBackfilled\` = 1
      WHERE \`id\` = 'default'
    `);
    if (Number(updated) > 0) {
      console.log(
        `ensure-schema: sellWhenOutOfStock ON for ${updated} existing OOS product(s)`,
      );
    } else {
      console.log("ensure-schema: sellWhenOutOfStock OOS backfill complete (0 rows)");
    }
    sellWhenOutOfStockBackfillReady = true;
  } catch (err) {
    console.warn(
      "ensure-schema: sellWhenOutOfStock backfill",
      String(err?.message || err).slice(0, 240),
    );
  }
}

/** Per-SKU In/Out counting. Default Off for existing products. */
export async function ensureStockCountStartedColumn() {
  if (stockCountStartedReady) return;
  try {
    await prisma.$executeRawUnsafe(`
      ALTER TABLE \`Product\`
      ADD COLUMN \`stockCountStarted\` BOOLEAN NOT NULL DEFAULT false
    `);
    console.log("ensure-schema: added Product.stockCountStarted");
    stockCountStartedReady = true;
  } catch (err) {
    if (isDupColumn(err)) {
      stockCountStartedReady = true;
    } else {
      console.warn(
        "ensure-schema: stockCountStarted",
        String(err?.message || err).slice(0, 240),
      );
    }
  }
}

/** Odoo-style continue-selling when stock is 0. */
export async function ensureSellWhenOutOfStockColumn() {
  if (sellWhenOutOfStockReady) {
    await backfillSellWhenOutOfStockForExistingOos();
    return;
  }
  try {
    await prisma.$executeRawUnsafe(`
      ALTER TABLE \`Product\`
      ADD COLUMN \`sellWhenOutOfStock\` BOOLEAN NOT NULL DEFAULT false
    `);
    console.log("ensure-schema: added Product.sellWhenOutOfStock");
    sellWhenOutOfStockReady = true;
  } catch (err) {
    if (isDupColumn(err)) {
      sellWhenOutOfStockReady = true;
    } else {
      /** Do not throw — callers fall back without the column so mall/orders stay up. */
      console.warn(
        "ensure-schema: sellWhenOutOfStock",
        String(err?.message || err).slice(0, 240),
      );
      return;
    }
  }
  await backfillSellWhenOutOfStockForExistingOos();
}

export async function ensureAttributesJsonLongText() {
  if (attributesJsonLongTextReady) return;
  try {
    await prisma.$executeRawUnsafe(`
      ALTER TABLE \`Product\`
      MODIFY COLUMN \`attributesJson\` LONGTEXT NOT NULL
    `);
    console.log("ensure-schema: Product.attributesJson → LONGTEXT");
  } catch (err) {
    console.warn(
      "ensure-schema: attributesJson LONGTEXT",
      String(err?.message || err).slice(0, 240),
    );
    /** Still mark ready — repeated ALTER on already-LONGTEXT is noisy. */
  }
  attributesJsonLongTextReady = true;
}

/**
 * Store appearance JSON was VARCHAR(191) and truncated at `"website":{`,
 * so Catalog grid/list never saved. Expand + rewrite broken rows.
 */
export async function ensureShopStoreStyleText() {
  if (shopStoreStyleTextReady) return;
  try {
    await prisma.$executeRawUnsafe(`
      ALTER TABLE \`Shop\`
      MODIFY COLUMN \`storeStyleJson\` TEXT NOT NULL
    `);
    console.log("ensure-schema: Shop.storeStyleJson → TEXT");
  } catch (err) {
    console.warn(
      "ensure-schema: storeStyleJson TEXT",
      String(err?.message || err).slice(0, 240),
    );
  }
  try {
    await prisma.$executeRawUnsafe(`
      ALTER TABLE \`Shop\`
      MODIFY COLUMN \`openingHoursJson\` TEXT NOT NULL
    `);
  } catch (err) {
    console.warn(
      "ensure-schema: openingHoursJson TEXT",
      String(err?.message || err).slice(0, 240),
    );
  }
  try {
    await prisma.$executeRawUnsafe(`
      ALTER TABLE \`Shop\`
      MODIFY COLUMN \`aboutText\` TEXT NULL
    `);
  } catch (err) {
    console.warn(
      "ensure-schema: aboutText TEXT",
      String(err?.message || err).slice(0, 240),
    );
  }

  try {
    const rows = await prisma.shop.findMany({
      select: { id: true, storeStyleJson: true },
    });
    let fixed = 0;
    for (const row of rows) {
      const raw = String(row.storeStyleJson || "").trim();
      if (!raw || raw === "{}") continue;
      try {
        JSON.parse(raw);
        continue;
      } catch {
        /* truncated / invalid — rebuild from salvage + defaults */
      }
      let phone;
      const m = raw.match(/"phone"\s*:\s*(\{(?:[^{}]|\{[^{}]*\})*\})/);
      if (m?.[1]) {
        try {
          phone = JSON.parse(m[1]);
        } catch {
          phone = undefined;
        }
      }
      const next = storeStyleToJson({ phone, website: undefined });
      await prisma.shop.update({
        where: { id: row.id },
        data: { storeStyleJson: next },
      });
      fixed += 1;
    }
    if (fixed > 0) {
      console.log(`ensure-schema: repaired ${fixed} truncated storeStyleJson row(s)`);
    }
  } catch (err) {
    console.warn(
      "ensure-schema: storeStyleJson repair",
      String(err?.message || err).slice(0, 240),
    );
  }

  shopStoreStyleTextReady = true;
}

/**
 * Shop price lists (Hostinger may lack prisma db push).
 * ShopFeatures.priceListsEnabled + priceListsPublicWholesale
 * + PriceList + PriceListItem + GuestPhoneAccess.priceListId
 */
export async function ensurePriceListsSchema() {
  if (priceListsReady) return;
  try {
    try {
      await prisma.$executeRawUnsafe(`
        ALTER TABLE \`ShopFeatures\`
        ADD COLUMN \`priceListsEnabled\` BOOLEAN NOT NULL DEFAULT false
      `);
      console.log("ensure-schema: added ShopFeatures.priceListsEnabled");
    } catch (err) {
      if (!isDupColumn(err)) {
        console.warn(
          "ensure-schema: priceListsEnabled",
          String(err?.message || err).slice(0, 240),
        );
      }
    }

    try {
      await prisma.$executeRawUnsafe(`
        ALTER TABLE \`ShopFeatures\`
        ADD COLUMN \`priceListsPublicWholesale\` BOOLEAN NOT NULL DEFAULT false
      `);
      console.log("ensure-schema: added ShopFeatures.priceListsPublicWholesale");
    } catch (err) {
      if (!isDupColumn(err)) {
        console.warn(
          "ensure-schema: priceListsPublicWholesale",
          String(err?.message || err).slice(0, 240),
        );
      }
    }

    await prisma.$executeRawUnsafe(`
      CREATE TABLE IF NOT EXISTS \`PriceList\` (
        \`id\` VARCHAR(191) NOT NULL,
        \`shopId\` VARCHAR(191) NOT NULL,
        \`name\` VARCHAR(191) NOT NULL,
        \`createdAt\` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
        \`updatedAt\` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3) ON UPDATE CURRENT_TIMESTAMP(3),
        PRIMARY KEY (\`id\`),
        INDEX \`PriceList_shopId_idx\` (\`shopId\`),
        CONSTRAINT \`PriceList_shopId_fkey\`
          FOREIGN KEY (\`shopId\`) REFERENCES \`Shop\`(\`id\`)
          ON DELETE CASCADE ON UPDATE CASCADE
      ) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci
    `);

    await prisma.$executeRawUnsafe(`
      CREATE TABLE IF NOT EXISTS \`PriceListItem\` (
        \`id\` VARCHAR(191) NOT NULL,
        \`priceListId\` VARCHAR(191) NOT NULL,
        \`productId\` VARCHAR(191) NOT NULL,
        \`priceKs\` INT NOT NULL,
        \`createdAt\` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
        \`updatedAt\` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3) ON UPDATE CURRENT_TIMESTAMP(3),
        PRIMARY KEY (\`id\`),
        UNIQUE KEY \`PriceListItem_priceListId_productId_key\` (\`priceListId\`, \`productId\`),
        INDEX \`PriceListItem_productId_idx\` (\`productId\`),
        INDEX \`PriceListItem_priceListId_idx\` (\`priceListId\`),
        CONSTRAINT \`PriceListItem_priceListId_fkey\`
          FOREIGN KEY (\`priceListId\`) REFERENCES \`PriceList\`(\`id\`)
          ON DELETE CASCADE ON UPDATE CASCADE,
        CONSTRAINT \`PriceListItem_productId_fkey\`
          FOREIGN KEY (\`productId\`) REFERENCES \`Product\`(\`id\`)
          ON DELETE CASCADE ON UPDATE CASCADE
      ) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci
    `);

    try {
      await prisma.$executeRawUnsafe(`
        ALTER TABLE \`GuestPhoneAccess\`
        ADD COLUMN \`priceListId\` VARCHAR(191) NULL
      `);
      console.log("ensure-schema: added GuestPhoneAccess.priceListId");
    } catch (err) {
      if (!isDupColumn(err)) {
        console.warn(
          "ensure-schema: GuestPhoneAccess.priceListId",
          String(err?.message || err).slice(0, 240),
        );
      }
    }

    try {
      await prisma.$executeRawUnsafe(`
        CREATE INDEX \`GuestPhoneAccess_priceListId_idx\`
        ON \`GuestPhoneAccess\`(\`priceListId\`)
      `);
    } catch (err) {
      const msg = String(err?.message || err);
      if (!/Duplicate|already exists/i.test(msg)) {
        console.warn(
          "ensure-schema: GuestPhoneAccess_priceListId_idx",
          msg.slice(0, 240),
        );
      }
    }

    try {
      await prisma.$executeRawUnsafe(`
        ALTER TABLE \`GuestPhoneAccess\`
        ADD CONSTRAINT \`GuestPhoneAccess_priceListId_fkey\`
          FOREIGN KEY (\`priceListId\`) REFERENCES \`PriceList\`(\`id\`)
          ON DELETE SET NULL ON UPDATE CASCADE
      `);
    } catch (err) {
      const msg = String(err?.message || err);
      if (!/Duplicate|already exists/i.test(msg)) {
        console.warn(
          "ensure-schema: GuestPhoneAccess_priceListId_fkey",
          msg.slice(0, 240),
        );
      }
    }

    console.log("ensure-schema: ensured PriceList tables");
    priceListsReady = true;
  } catch (err) {
    console.warn(
      "ensure-schema: price lists",
      String(err?.message || err).slice(0, 240),
    );
  }
}

/** OrderLine.lineChannel / priceSource / priceListId — price-list audit on placed orders. */
let orderLinePriceMetaReady = false;
export async function ensureOrderLinePriceMetaColumns() {
  if (orderLinePriceMetaReady) return;
  const cols = [
    ["lineChannel", "VARCHAR(8) NULL"],
    ["priceSource", "VARCHAR(16) NULL"],
    ["priceListId", "VARCHAR(191) NULL"],
  ];
  for (const [name, ddl] of cols) {
    try {
      await prisma.$executeRawUnsafe(`
        ALTER TABLE \`OrderLine\` ADD COLUMN \`${name}\` ${ddl}
      `);
      console.log(`ensure-schema: added OrderLine.${name}`);
    } catch (err) {
      if (!isDupColumn(err)) {
        console.warn(
          `ensure-schema: OrderLine.${name}`,
          String(err?.message || err).slice(0, 240),
        );
      }
    }
  }
  orderLinePriceMetaReady = true;
}

/** Admin Activity — merchant product creates + orders (not browser audit). */
export async function ensureShopActivityTable() {
  if (shopActivityReady) return;
  try {
    await prisma.$executeRawUnsafe(`
      CREATE TABLE IF NOT EXISTS \`ShopActivity\` (
        \`id\` VARCHAR(191) NOT NULL,
        \`type\` VARCHAR(32) NOT NULL,
        \`shopId\` VARCHAR(191) NOT NULL,
        \`shopName\` VARCHAR(255) NULL,
        \`title\` VARCHAR(255) NOT NULL,
        \`detail\` VARCHAR(1000) NULL,
        \`actorName\` VARCHAR(255) NULL,
        \`actorEmail\` VARCHAR(255) NULL,
        \`metaJson\` TEXT NULL,
        \`createdAt\` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
        PRIMARY KEY (\`id\`),
        KEY \`ShopActivity_shopId_createdAt_idx\` (\`shopId\`, \`createdAt\`),
        KEY \`ShopActivity_type_createdAt_idx\` (\`type\`, \`createdAt\`),
        KEY \`ShopActivity_createdAt_idx\` (\`createdAt\`)
      ) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci
    `);
    console.log("ensure-schema: ensured ShopActivity");
    shopActivityReady = true;
  } catch (err) {
    console.warn(
      "ensure-schema: ShopActivity",
      String(err?.message || err).slice(0, 240),
    );
  }
}

/**
 * Per-shop customer activity thresholds (Merchant Customers bands).
 * Hostinger may lack prisma db push.
 */
export async function ensureCustomerActivityJsonColumn() {
  if (customerActivityJsonReady) return;
  const defaultJson =
    '{"activeMaxDays":7,"followUpMaxDays":30,"inactiveAfterDays":90}';
  try {
    await prisma.$executeRawUnsafe(`
      ALTER TABLE \`Shop\`
      ADD COLUMN \`customerActivityJson\` TEXT NOT NULL
      DEFAULT '${defaultJson}'
    `);
    console.log("ensure-schema: added Shop.customerActivityJson");
  } catch (err) {
    if (isDupColumn(err)) {
      /* already migrated */
    } else {
      try {
        await prisma.$executeRawUnsafe(`
          ALTER TABLE \`Shop\`
          ADD COLUMN \`customerActivityJson\` TEXT NULL
        `);
        await prisma.$executeRawUnsafe(`
          UPDATE \`Shop\`
          SET \`customerActivityJson\` = ?
          WHERE \`customerActivityJson\` IS NULL OR \`customerActivityJson\` = ''
        `, defaultJson);
        console.log(
          "ensure-schema: added Shop.customerActivityJson (nullable fallback)",
        );
      } catch (err2) {
        if (!isDupColumn(err2)) {
          console.warn(
            "ensure-schema: customerActivityJson",
            String(err2?.message || err2).slice(0, 240),
          );
        }
      }
    }
  }
  customerActivityJsonReady = true;
}

/** Per-stage timestamps for Merchant order timeline. */
export async function ensureOrderStageEventsTable() {
  if (orderStageEventsReady) return;
  try {
    await prisma.$executeRawUnsafe(`
      CREATE TABLE IF NOT EXISTS \`OrderStageEvent\` (
        \`id\` VARCHAR(191) NOT NULL,
        \`orderId\` VARCHAR(191) NOT NULL,
        \`stage\` VARCHAR(32) NOT NULL,
        \`actorType\` VARCHAR(16) NULL,
        \`at\` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
        PRIMARY KEY (\`id\`),
        KEY \`OrderStageEvent_orderId_at_idx\` (\`orderId\`, \`at\`),
        KEY \`OrderStageEvent_orderId_stage_idx\` (\`orderId\`, \`stage\`),
        CONSTRAINT \`OrderStageEvent_orderId_fkey\`
          FOREIGN KEY (\`orderId\`) REFERENCES \`Order\`(\`id\`)
          ON DELETE CASCADE ON UPDATE CASCADE
      ) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci
    `);
    console.log("ensure-schema: ensured OrderStageEvent");
    orderStageEventsReady = true;
  } catch (err) {
    console.warn(
      "ensure-schema: OrderStageEvent",
      String(err?.message || err).slice(0, 240),
    );
  }
}

/** Login devices — JWT jti rows for revoke. */
export async function ensureAuthSessionTable() {
  if (authSessionReady) return;
  try {
    await prisma.$executeRawUnsafe(`
      CREATE TABLE IF NOT EXISTS \`AuthSession\` (
        \`id\` VARCHAR(191) NOT NULL,
        \`userId\` VARCHAR(191) NOT NULL,
        \`deviceLabel\` VARCHAR(255) NULL,
        \`userAgent\` VARCHAR(500) NULL,
        \`ip\` VARCHAR(64) NULL,
        \`createdAt\` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
        \`lastSeenAt\` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
        \`revokedAt\` DATETIME(3) NULL,
        PRIMARY KEY (\`id\`),
        KEY \`AuthSession_userId_revokedAt_idx\` (\`userId\`, \`revokedAt\`),
        KEY \`AuthSession_lastSeenAt_idx\` (\`lastSeenAt\`)
      ) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci
    `);
    console.log("ensure-schema: ensured AuthSession");
    authSessionReady = true;
  } catch (err) {
    console.warn(
      "ensure-schema: AuthSession",
      String(err?.message || err).slice(0, 240),
    );
  }
}

/** Mall listing modes — Admin Product setting + catalog ranker. */
export async function ensureMallRankingSchema() {
  if (mallRankingSchemaReady) return;
  const cols = [
    ["PlatformSettings", "mallRankingMode", "VARCHAR(16) NOT NULL DEFAULT 'normal'"],
    ["PlatformSettings", "mallRankQrPct", "INT NOT NULL DEFAULT 30"],
    ["PlatformSettings", "mallRankSponsoredPct", "INT NOT NULL DEFAULT 20"],
    ["PlatformSettings", "mallRankOrganicPct", "INT NOT NULL DEFAULT 50"],
    ["Shop", "mallQrShop", "TINYINT(1) NOT NULL DEFAULT 0"],
    ["Shop", "mallSupported", "TINYINT(1) NOT NULL DEFAULT 0"],
    ["Product", "mallSponsored", "TINYINT(1) NOT NULL DEFAULT 0"],
  ];
  for (const [table, col, def] of cols) {
    try {
      await prisma.$executeRawUnsafe(`
        ALTER TABLE \`${table}\`
        ADD COLUMN \`${col}\` ${def}
      `);
      console.log(`ensure-schema: added ${table}.${col}`);
    } catch (err) {
      if (isDupColumn(err)) {
        /* already migrated */
      } else {
        console.warn(
          `ensure-schema: ${table}.${col}`,
          String(err?.message || err).slice(0, 240),
        );
        throw err;
      }
    }
  }
  mallRankingSchemaReady = true;
}

/** Staff access JSON on User — Hostinger may lack prisma db push. */
export async function ensureStaffPermissionsColumn() {
  if (staffPermissionsReady) return;
  try {
    await prisma.$executeRawUnsafe(`
      ALTER TABLE \`User\`
      ADD COLUMN \`staffPermissionsJson\` TEXT NULL
    `);
    console.log("ensure-schema: added User.staffPermissionsJson");
  } catch (err) {
    if (isDupColumn(err)) {
      /* already migrated */
    } else {
      console.warn(
        "ensure-schema: staffPermissionsJson",
        String(err?.message || err).slice(0, 240),
      );
      throw err;
    }
  }
  staffPermissionsReady = true;
}

/** Per-staff action log for the Merchant Staff dropdown. */
export async function ensureStaffActivityTable() {
  if (staffActivityReady) return;
  try {
    await prisma.$executeRawUnsafe(`
      CREATE TABLE IF NOT EXISTS \`StaffActivity\` (
        \`id\` VARCHAR(191) NOT NULL,
        \`shopId\` VARCHAR(191) NOT NULL,
        \`staffId\` VARCHAR(191) NOT NULL,
        \`staffName\` VARCHAR(255) NULL,
        \`type\` VARCHAR(32) NOT NULL,
        \`title\` VARCHAR(255) NOT NULL,
        \`detail\` VARCHAR(1000) NULL,
        \`createdAt\` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
        PRIMARY KEY (\`id\`),
        KEY \`StaffActivity_shop_staff_created_idx\` (\`shopId\`, \`staffId\`, \`createdAt\`)
      ) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci
    `);
    staffActivityReady = true;
  } catch (err) {
    console.warn(
      "ensure-schema: StaffActivity",
      String(err?.message || err).slice(0, 240),
    );
  }
}

export async function ensureSchemaPatches() {
  await Promise.all([
    ensureExpressZonesColumn().catch(() => {}),
    ensureWholesaleMinQtyColumn().catch(() => {}),
    ensureCompareAtB2bKsColumn().catch(() => {}),
    ensureAttributesJsonLongText().catch(() => {}),
    ensureShopStoreStyleText().catch(() => {}),
    ensureProductBadgeTable().catch(() => {}),
    ensureAdminViewOtpTable().catch(() => {}),
    ensurePasswordLoginEnabledColumn().catch(() => {}),
    ensureChatReadColumns().catch(() => {}),
    ensureChatAudioColumns().catch(() => {}),
    ensureOrderMerchantLastReadColumn().catch(() => {}),
    ensureOrderBuyerNoteColumn().catch(() => {}),
    ensureOrderPreferredDeliveryDateColumn().catch(() => {}),
    ensureBogoAlwaysOn().catch(() => {}),
    ensureMerchantNotifyTables().catch(() => {}),
    ensureBuyerNotifyTables().catch(() => {}),
    ensureProductFoodInfoColumn().catch(() => {}),
    ensureProductMediaColumns().catch(() => {}),
    ensureSellWhenOutOfStockColumn().catch(() => {}),
    ensureStockCountStartedColumn().catch(() => {}),
    ensureShopSubscriptionColumns().catch(() => {}),
    ensureShopStaffLimitColumn().catch(() => {}),
    ensurePlatformSettingsMerchantMaintenance().catch(() => {}),
    ensurePriceListsSchema().catch(() => {}),
    ensureOrderLinePriceMetaColumns().catch(() => {}),
    ensureShopActivityTable().catch(() => {}),
    ensureAuthSessionTable().catch(() => {}),
    ensureOrderStageEventsTable().catch(() => {}),
    ensureCustomerActivityJsonColumn().catch(() => {}),
    ensureMallRankingSchema().catch(() => {}),
    ensureStaffPermissionsColumn().catch(() => {}),
    ensureStaffActivityTable().catch(() => {}),
  ]);
}
