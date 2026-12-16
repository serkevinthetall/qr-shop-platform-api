import { randomBytes } from "node:crypto";

import { prisma } from "./prisma.js";
import { ensureOrderStageEventsTable } from "./ensure-schema.js";
import { normalizeOrderStage } from "./order-stage.js";

function newEventId() {
  return `c${Date.now().toString(36)}${randomBytes(8).toString("hex")}`;
}

function toIso(value) {
  if (!value) return null;
  if (value instanceof Date) return value.toISOString();
  const d = new Date(value);
  return Number.isNaN(d.getTime()) ? null : d.toISOString();
}

/**
 * Record a stage transition. Safe if table missing (ensure + ignore errors).
 * @param {{ orderId: string, stage: string, actorType?: string|null, at?: Date }} opts
 */
export async function recordOrderStageEvent({
  orderId,
  stage,
  actorType = null,
  at = new Date(),
}) {
  const id = String(orderId || "").trim();
  if (!id) return;
  const normalized = normalizeOrderStage(stage);
  if (!normalized) return;

  try {
    await ensureOrderStageEventsTable();
  } catch {
    /* best-effort */
  }

  const when = at instanceof Date ? at : new Date(at);
  const actor =
    actorType == null || actorType === ""
      ? null
      : String(actorType).slice(0, 16);

  try {
    await prisma.$executeRawUnsafe(
      `INSERT INTO \`OrderStageEvent\`
        (\`id\`, \`orderId\`, \`stage\`, \`actorType\`, \`at\`)
       VALUES (?, ?, ?, ?, ?)`,
      newEventId(),
      id,
      String(normalized).slice(0, 32),
      actor,
      when,
    );
  } catch (err) {
    console.warn(
      "order-stage-events: insert",
      String(err?.message || err).slice(0, 240),
    );
  }
}

/**
 * Load stage events for one order, oldest first.
 * @returns {Promise<Array<{ stage: string, at: string, actorType: string|null }>>}
 */
export async function loadOrderStageEvents(orderId) {
  const id = String(orderId || "").trim();
  if (!id) return [];

  try {
    await ensureOrderStageEventsTable();
  } catch {
    return [];
  }

  try {
    const rows = await prisma.$queryRawUnsafe(
      `SELECT \`stage\`, \`at\`, \`actorType\`
       FROM \`OrderStageEvent\`
       WHERE \`orderId\` = ?
       ORDER BY \`at\` ASC, \`id\` ASC`,
      id,
    );
    if (!Array.isArray(rows)) return [];
    return rows
      .map((r) => {
        const at = toIso(r.at);
        if (!at) return null;
        return {
          stage: normalizeOrderStage(r.stage),
          at,
          actorType: r.actorType ? String(r.actorType) : null,
        };
      })
      .filter(Boolean);
  } catch (err) {
    console.warn(
      "order-stage-events: load",
      String(err?.message || err).slice(0, 240),
    );
    return [];
  }
}

/**
 * Attach stageEvents on an order JSON payload.
 * Legacy rows with no events get a synthetic Placed from createdAt.
 */
export async function withStageEvents(order) {
  if (!order || typeof order !== "object") return order;
  let events = await loadOrderStageEvents(order.id);
  if (events.length === 0 && order.createdAt) {
    const at = toIso(order.createdAt);
    if (at) {
      events = [{ stage: "request", at, actorType: "system" }];
    }
  }
  return { ...order, stageEvents: events };
}
