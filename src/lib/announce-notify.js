/**
 * Fan-out platform announcements to buyer + merchant inboxes and Expo push.
 * Called when an announcement first becomes published (draft → published).
 */
import { prisma } from "./prisma.js";
import { sendExpoPushMessages, withDeliveryDefaults } from "./expo-push.js";
import {
  ensureBuyerNotifyTables,
  ensureMerchantNotifyTables,
} from "./ensure-schema.js";
import {
  parseMerchantIds,
  normalizeMerchantScope,
} from "./announcement.js";

const ANDROID_CHANNEL_ID = "default";

function newId(prefix) {
  return `${prefix}_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`;
}

async function buyerPushTokens() {
  await ensureBuyerNotifyTables();
  const buyers = await prisma.user.findMany({
    where: { role: "buyer", active: true },
    select: { id: true },
  });
  if (!buyers.length) return [];
  const idList = buyers
    .map((u) => `'${String(u.id).replace(/'/g, "")}'`)
    .join(",");
  const rows = await prisma.$queryRawUnsafe(
    `
    SELECT id, userId, token, language
    FROM DevicePushToken
    WHERE userId IN (${idList})
    `,
  );
  return rows || [];
}

async function insertBuyerBroadcast({
  title,
  body,
  titleMy,
  bodyMy,
  announcementId,
}) {
  await ensureBuyerNotifyTables();
  const id = newId("bn");
  const dataJson = JSON.stringify({
    kind: "announcement",
    announcementId,
  });
  await prisma.$executeRawUnsafe(
    `
    INSERT INTO BuyerNotification
      (id, kind, title, body, titleMy, bodyMy, productId, productName, ribbonName,
       couponCode, amount, dataJson, userId, createdAt)
    VALUES (?, ?, ?, ?, ?, ?, NULL, NULL, NULL, NULL, NULL, ?, NULL, NOW(3))
    `,
    id,
    "announcement",
    title,
    body,
    titleMy || title,
    bodyMy || body,
    dataJson,
  );
  return id;
}

async function pushBuyerTokens(tokens, { title, body, titleMy, bodyMy, data }) {
  if (!tokens.length) return { sent: 0 };
  const messages = tokens.map((row) => {
    const lang = String(row.language || "my").toLowerCase();
    const useMy = lang.startsWith("my");
    return withDeliveryDefaults({
      to: row.token,
      title: useMy ? titleMy || title : title,
      body: useMy ? bodyMy || body : body,
      data: data || {},
      channelId: ANDROID_CHANNEL_ID,
    });
  });
  try {
    const result = await sendExpoPushMessages(messages);
    const tickets = result.data || [];
    for (let i = 0; i < tickets.length; i++) {
      const ticket = tickets[i];
      if (
        ticket?.status === "error" &&
        (ticket?.details?.error === "DeviceNotRegistered" ||
          /not.?registered/i.test(String(ticket?.message || "")))
      ) {
        const token = tokens[i]?.token;
        if (token) {
          await prisma.$executeRawUnsafe(
            `DELETE FROM DevicePushToken WHERE token = ?`,
            token,
          );
        }
      }
    }
    return { sent: messages.length };
  } catch (err) {
    console.warn(
      "announce buyer push",
      String(err?.message || err).slice(0, 240),
    );
    return { sent: 0 };
  }
}

async function tokensForShop(shopId) {
  await ensureMerchantNotifyTables();
  const users = await prisma.user.findMany({
    where: {
      shopId,
      active: true,
      role: { in: ["merchant", "staff"] },
    },
    select: { id: true },
  });
  if (!users.length) return [];
  const idList = users
    .map((u) => `'${String(u.id).replace(/'/g, "")}'`)
    .join(",");
  const rows = await prisma.$queryRawUnsafe(
    `
    SELECT id, userId, token
    FROM DevicePushToken
    WHERE userId IN (${idList})
    `,
  );
  return rows || [];
}

async function insertMerchantNotification({
  shopId,
  title,
  body,
  announcementId,
}) {
  await ensureMerchantNotifyTables();
  const id = newId("mn");
  const dataJson = JSON.stringify({
    kind: "announcement",
    announcementId,
  });
  await prisma.$executeRawUnsafe(
    `
    INSERT INTO MerchantNotification
      (id, shopId, kind, title, body, titleMy, bodyMy, dataJson, createdAt)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, NOW(3))
    `,
    id,
    shopId,
    "announcement",
    title,
    body,
    title,
    body,
    dataJson,
  );
  return id;
}

async function pushMerchantTokens(tokens, { title, body, data }) {
  if (!tokens.length) return;
  const messages = tokens.map((row) =>
    withDeliveryDefaults({
      to: row.token,
      title,
      body,
      data: data || {},
    }),
  );
  try {
    const result = await sendExpoPushMessages(messages);
    const tickets = result.data || [];
    for (let i = 0; i < tickets.length; i++) {
      const ticket = tickets[i];
      if (
        ticket?.status === "error" &&
        (ticket?.details?.error === "DeviceNotRegistered" ||
          /not.?registered/i.test(String(ticket?.message || "")))
      ) {
        const token = tokens[i]?.token;
        if (token) {
          await prisma.$executeRawUnsafe(
            `DELETE FROM DevicePushToken WHERE token = ?`,
            token,
          );
        }
      }
    }
  } catch (err) {
    console.warn(
      "announce merchant push",
      String(err?.message || err).slice(0, 240),
    );
  }
}

async function resolveTargetShopIds(row) {
  const merchantIds = parseMerchantIds(row.merchantIdsJson);
  const scope = normalizeMerchantScope(row.merchantScope, merchantIds);
  if (scope === "none") return [];
  if (scope === "selected") return merchantIds;
  const shops = await prisma.shop.findMany({
    where: { status: "approved" },
    select: { id: true },
    take: 2000,
  });
  return shops.map((s) => s.id);
}

/**
 * Fire-and-forget fan-out when an announcement becomes published.
 * @param {object} row — Prisma Announcement row
 * @param {{ wasPublished?: boolean }} opts
 */
export function notifyAnnouncementPublished(row, { wasPublished = false } = {}) {
  if (!row?.published || wasPublished) return;
  void notifyAnnouncementPublishedAsync(row).catch((e) =>
    console.warn(
      "announce notify",
      String(e?.message || e).slice(0, 240),
    ),
  );
}

async function notifyAnnouncementPublishedAsync(row) {
  const title = String(row.title || "").trim() || "QR Shop";
  const body = String(row.body || "").trim() || title;
  /** Admin form is single-language today — keep my fields filled for DevicePushToken.language=my. */
  const titleMy = String(row.titleMy || row.title || "").trim() || title;
  const bodyMy = String(row.bodyMy || row.body || "").trim() || body;
  const announcementId = row.id;
  const data = { type: "announcement", kind: "announcement", announcementId };

  if (row.sendToCustomers) {
    await insertBuyerBroadcast({
      title,
      body,
      titleMy,
      bodyMy,
      announcementId,
    });
    const tokens = await buyerPushTokens();
    await pushBuyerTokens(tokens, { title, body, titleMy, bodyMy, data });
  }

  const shopIds = await resolveTargetShopIds(row);
  for (const shopId of shopIds) {
    await insertMerchantNotification({
      shopId,
      title,
      body,
      announcementId,
    });
    const tokens = await tokensForShop(shopId);
    await pushMerchantTokens(tokens, { title, body, data });
  }
}
