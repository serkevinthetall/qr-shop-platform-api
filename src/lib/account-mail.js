/**
 * Welcome / account emails on create (reuses OTP Gmail or SMTP from otp-mail).
 * Never throws to callers — log and continue so registration still succeeds.
 */
import {
  otpMailConfigured,
  otpRecipientEmail,
  sendPlatformEmail,
} from "./otp-mail.js";

function isRealEmail(email) {
  const s = String(email || "")
    .trim()
    .toLowerCase();
  if (!s.includes("@")) return false;
  if (s.endsWith("@merchant.qrshop.local")) return false;
  return true;
}

function merchantOrigin() {
  return (
    process.env.MERCHANT_PUBLIC_ORIGIN?.trim() ||
    "https://merchant.qrshopmyanmar.com"
  );
}

function marketplaceOrigin() {
  return (
    process.env.MARKETPLACE_PUBLIC_ORIGIN?.trim() ||
    "https://store.qrshopmyanmar.com"
  );
}

/** Fire-and-forget; returns false if skipped or failed. */
async function safeSend(payload) {
  if (!otpMailConfigured()) {
    console.warn("account-mail: SMTP/Gmail not configured — skipped", payload?.subject);
    return false;
  }
  try {
    await sendPlatformEmail(payload);
    return true;
  } catch (err) {
    console.error("account-mail send failed", err?.message || err);
    return false;
  }
}

/**
 * Merchant self-register (pending) — confirm to shop owner + ping admin inbox.
 */
export async function sendMerchantRegistrationEmails({
  to,
  ownerName,
  shopName,
  phone,
}) {
  if (!isRealEmail(to)) return { owner: false, admin: false };

  const loginUrl = `${merchantOrigin()}/login`;
  const owner = await safeSend({
    to,
    subject: `QR Shop — we received ${shopName}`,
    text: [
      `Hi ${ownerName || "there"},`,
      "",
      `Thanks for registering "${shopName}" on QR Shop.`,
      "Your shop is pending review. An admin will approve it and set your login password.",
      "",
      `Phone on file: ${phone || "—"}`,
      `Sign in later: ${loginUrl}`,
      "",
      "— QR Shop Myanmar",
    ].join("\n"),
  });

  const adminTo = otpRecipientEmail();
  let admin = false;
  if (adminTo && adminTo.toLowerCase() !== String(to).toLowerCase()) {
    admin = await safeSend({
      to: adminTo,
      subject: `New merchant pending — ${shopName}`,
      text: [
        "A new shop registered and is waiting for approval.",
        "",
        `Shop: ${shopName}`,
        `Owner: ${ownerName || "—"}`,
        `Email: ${to}`,
        `Phone: ${phone || "—"}`,
        "",
        "Approve in Admin → Merchants, then set the owner password.",
      ].join("\n"),
    });
  }

  return { owner, admin };
}

/**
 * Admin creates an approved shop (with password) — email credentials to owner.
 */
export async function sendMerchantAccountCreatedEmail({
  to,
  ownerName,
  shopName,
  login,
  password,
}) {
  if (!isRealEmail(to) || !password) return false;

  const loginUrl = `${merchantOrigin()}/login`;
  return safeSend({
    to,
    subject: `QR Shop — your shop account is ready (${shopName})`,
    text: [
      `Hi ${ownerName || "there"},`,
      "",
      `Your QR Shop merchant account for "${shopName}" is ready.`,
      "",
      `Sign in: ${loginUrl}`,
      `Login (email or phone): ${login || to}`,
      `Password: ${password}`,
      "",
      "Please change your password after first login (Account → Reset password).",
      "",
      "— QR Shop Myanmar",
    ].join("\n"),
  });
}

/**
 * Admin sets / resets merchant password — email the new password.
 */
export async function sendMerchantPasswordSetEmail({
  to,
  ownerName,
  shopName,
  login,
  password,
}) {
  if (!isRealEmail(to) || !password) return false;

  const loginUrl = `${merchantOrigin()}/login`;
  return safeSend({
    to,
    subject: `QR Shop — login password for ${shopName}`,
    text: [
      `Hi ${ownerName || "there"},`,
      "",
      `Your Merchant app password for "${shopName}" has been set.`,
      "",
      `Sign in: ${loginUrl}`,
      `Login (email or phone): ${login || to}`,
      `Password: ${password}`,
      "",
      "You can change it anytime under Account → Reset password.",
      "",
      "— QR Shop Myanmar",
    ].join("\n"),
  });
}

/** Buyer register (QR App / Marketplace) when they provided a real email. */
export async function sendBuyerWelcomeEmail({ to, name }) {
  if (!isRealEmail(to)) return false;

  const storeUrl = marketplaceOrigin();
  return safeSend({
    to,
    subject: "Welcome to QR Shop",
    text: [
      `Hi ${name || "there"},`,
      "",
      "Your QR Shop buyer account is ready.",
      `Browse the mall: ${storeUrl}`,
      "",
      "Sign in with the phone or email and password you registered.",
      "",
      "— QR Shop Myanmar",
    ].join("\n"),
  });
}
