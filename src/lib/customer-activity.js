/**
 * Per-shop customer activity bands (Active / Follow-up / Inactive).
 * Status is computed on read from last non-cancelled order + shop thresholds.
 *
 * Active (Has purchase): days ≤ activeMaxDays (recent order)
 * Follow-up (Chase):     activeMaxDays < days ≤ followUpMaxDays
 * Inactive (Over):       days > followUpMaxDays (or never ordered)
 *
 * inactiveAfterDays stays in saved rules (must be > followUp) for the UI picker;
 * red Inactive starts as soon as the Follow-up window ends.
 * Require active < followUp < inactiveAfter.
 */

export const DEFAULT_CUSTOMER_ACTIVITY = Object.freeze({
  activeMaxDays: 7,
  followUpMaxDays: 30,
  inactiveAfterDays: 90,
});

/**
 * @param {unknown} raw
 * @returns {{ activeMaxDays: number, followUpMaxDays: number, inactiveAfterDays: number }}
 */
export function parseCustomerActivity(raw) {
  let obj = raw;
  if (typeof raw === "string") {
    try {
      obj = JSON.parse(raw || "{}");
    } catch {
      return { ...DEFAULT_CUSTOMER_ACTIVITY };
    }
  }
  if (!obj || typeof obj !== "object") {
    return { ...DEFAULT_CUSTOMER_ACTIVITY };
  }
  return normalizeCustomerActivity(obj);
}

/**
 * @param {{
 *   activeMaxDays?: unknown,
 *   followUpMaxDays?: unknown,
 *   inactiveAfterDays?: unknown,
 * }} input
 */
export function normalizeCustomerActivity(input = {}) {
  let activeMaxDays = Math.floor(Number(input.activeMaxDays));
  let followUpMaxDays = Math.floor(Number(input.followUpMaxDays));
  let inactiveAfterDays = Math.floor(Number(input.inactiveAfterDays));

  if (!Number.isFinite(activeMaxDays) || activeMaxDays < 1) {
    activeMaxDays = DEFAULT_CUSTOMER_ACTIVITY.activeMaxDays;
  }
  if (!Number.isFinite(followUpMaxDays) || followUpMaxDays < 1) {
    followUpMaxDays = DEFAULT_CUSTOMER_ACTIVITY.followUpMaxDays;
  }
  /** Legacy rows only had active + followUp — inactive started after followUp. */
  if (!Number.isFinite(inactiveAfterDays) || inactiveAfterDays < 1) {
    inactiveAfterDays = Math.max(
      followUpMaxDays,
      DEFAULT_CUSTOMER_ACTIVITY.inactiveAfterDays,
    );
  }

  if (activeMaxDays >= followUpMaxDays) {
    followUpMaxDays = activeMaxDays + 1;
  }
  if (followUpMaxDays >= inactiveAfterDays) {
    inactiveAfterDays = followUpMaxDays + 1;
  }

  return { activeMaxDays, followUpMaxDays, inactiveAfterDays };
}

/**
 * Validate merchant-edited rules. Throws Error with message on failure.
 */
export function assertCustomerActivityInput(input = {}) {
  const activeMaxDays = Math.floor(Number(input.activeMaxDays));
  const followUpMaxDays = Math.floor(Number(input.followUpMaxDays));
  let inactiveAfterDays = Math.floor(Number(input.inactiveAfterDays));
  if (!Number.isFinite(activeMaxDays) || activeMaxDays < 1) {
    throw new Error("activeMaxDays must be an integer ≥ 1");
  }
  if (!Number.isFinite(followUpMaxDays) || followUpMaxDays < 1) {
    throw new Error("followUpMaxDays must be an integer ≥ 1");
  }
  if (!Number.isFinite(inactiveAfterDays) || inactiveAfterDays < 1) {
    throw new Error("inactiveAfterDays must be an integer ≥ 1");
  }
  if (activeMaxDays >= followUpMaxDays) {
    throw new Error("activeMaxDays must be less than followUpMaxDays");
  }
  if (followUpMaxDays >= inactiveAfterDays) {
    throw new Error("inactiveAfterDays must be greater than followUpMaxDays");
  }
  return { activeMaxDays, followUpMaxDays, inactiveAfterDays };
}

export function customerActivityToJson(rules) {
  return JSON.stringify(normalizeCustomerActivity(rules));
}

/**
 * Calendar-day floor between `iso` and `now`.
 * @param {string|Date|null|undefined} iso
 * @param {Date} [now]
 * @returns {number|null}
 */
export function daysSince(iso, now = new Date()) {
  if (!iso) return null;
  const then = new Date(iso);
  if (Number.isNaN(then.getTime())) return null;
  const startThen = Date.UTC(
    then.getFullYear(),
    then.getMonth(),
    then.getDate(),
  );
  const startNow = Date.UTC(now.getFullYear(), now.getMonth(), now.getDate());
  return Math.max(0, Math.floor((startNow - startThen) / 86_400_000));
}

/**
 * @param {string|null|undefined} lastCompletedAt
 * @param {{ activeMaxDays: number, followUpMaxDays: number, inactiveAfterDays: number }} rules
 * @param {Date} [now]
 * @returns {"active"|"follow_up"|"inactive"}
 */
export function classifyActivity(lastCompletedAt, rules, now = new Date()) {
  const days = daysSince(lastCompletedAt, now);
  if (days == null) return "inactive";
  const r = normalizeCustomerActivity(rules);
  if (days <= r.activeMaxDays) return "active";
  if (days <= r.followUpMaxDays) return "follow_up";
  return "inactive";
}
