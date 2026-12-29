/**
 * Hostinger disk photo storage.
 * Files live under UPLOAD_DIR (default: <repo>/uploads).
 * Public URLs: {PUBLIC_BASE_URL}/uploads/{kind}/{filename}
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import crypto from "node:crypto";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");

export const UPLOAD_KINDS = Object.freeze([
  "products",
  "product-videos",
  "shops",
  "payment-qr",
  "payment-slips",
  "docs",
  "ads",
  "chat-audio",
]);

const IMAGE_MIME = new Set([
  "image/jpeg",
  "image/jpg",
  "image/png",
  "image/webp",
  "image/gif",
]);

const VIDEO_MIME = new Set([
  "video/mp4",
  "video/quicktime",
]);

const AUDIO_MIME = new Set([
  "audio/webm",
  "audio/ogg",
  "audio/mpeg",
  "audio/mp4",
  "audio/m4a",
  "audio/x-m4a",
  "audio/aac",
  "audio/wav",
  "audio/x-wav",
  "audio/wave",
  "video/webm",
]);

const AUDIO_EXT = new Set([
  ".webm",
  ".ogg",
  ".mp3",
  ".m4a",
  ".mp4",
  ".aac",
  ".wav",
]);

export function uploadsRoot() {
  const fromEnv = String(process.env.UPLOAD_DIR || "").trim();
  if (fromEnv) return path.resolve(fromEnv);
  /** Vercel /tmp only — Hostinger production should set UPLOAD_DIR. */
  if (process.env.VERCEL) return path.join("/tmp", "qr-shop-uploads");
  return path.join(root, "uploads");
}

export function ensureUploadDirs() {
  const base = uploadsRoot();
  try {
    fs.mkdirSync(base, { recursive: true });
    for (const kind of UPLOAD_KINDS) {
      fs.mkdirSync(path.join(base, kind), { recursive: true });
    }
  } catch (err) {
    console.warn("[uploads] ensureUploadDirs:", err?.message || err);
  }
  return base;
}

export function publicBaseUrl(req) {
  const fromEnv = String(process.env.PUBLIC_BASE_URL || "")
    .trim()
    .replace(/\/$/, "");
  const envIsLoopback = /localhost|127\.0\.0\.1/i.test(fromEnv);
  /**
   * Never advertise localhost in production responses — Vercel / phones cannot
   * load Merchant logo & shop photo from the deployer's machine.
   */
  if (fromEnv && !envIsLoopback) return fromEnv;
  if (req) {
    const host = req.get("host");
    if (host && !/localhost|127\.0\.0\.1/i.test(host)) {
      const proto = String(req.get("x-forwarded-proto") || req.protocol || "https")
        .split(",")[0]
        .trim();
      return `${proto}://${host}`;
    }
  }
  if (fromEnv) return fromEnv;
  const port = Number(process.env.PORT) || 4100;
  return `http://localhost:${port}`;
}

export function isAllowedImage(file) {
  if (!file) return false;
  if (IMAGE_MIME.has(String(file.mimetype || "").toLowerCase())) return true;
  const ext = path.extname(file.originalname || "").toLowerCase();
  return [".jpg", ".jpeg", ".png", ".webp", ".gif"].includes(ext);
}

export function isAllowedVideo(file) {
  if (!file) return false;
  if (VIDEO_MIME.has(String(file.mimetype || "").toLowerCase())) return true;
  const ext = path.extname(file.originalname || "").toLowerCase();
  return [".mp4", ".mov", ".m4v"].includes(ext);
}

export function isAllowedChatAudio(file) {
  if (!file) return false;
  const mime = String(file.mimetype || "").toLowerCase().split(";")[0].trim();
  if (AUDIO_MIME.has(mime) || mime.startsWith("audio/")) return true;
  const ext = path.extname(file.originalname || "").toLowerCase();
  return AUDIO_EXT.has(ext);
}

export function safeExt(originalName, mimetype) {
  const fromName = path.extname(originalName || "").toLowerCase();
  if ([".jpg", ".jpeg", ".png", ".webp", ".gif"].includes(fromName)) {
    return fromName === ".jpeg" ? ".jpg" : fromName;
  }
  if ([".mp4", ".mov", ".m4v"].includes(fromName)) {
    return fromName;
  }
  if (AUDIO_EXT.has(fromName)) return fromName;
  const map = {
    "image/jpeg": ".jpg",
    "image/jpg": ".jpg",
    "image/png": ".png",
    "image/webp": ".webp",
    "image/gif": ".gif",
    "video/mp4": ".mp4",
    "video/quicktime": ".mov",
    "audio/webm": ".webm",
    "video/webm": ".webm",
    "audio/ogg": ".ogg",
    "audio/mpeg": ".mp3",
    "audio/mp4": ".m4a",
    "audio/m4a": ".m4a",
    "audio/x-m4a": ".m4a",
    "audio/aac": ".aac",
    "audio/wav": ".wav",
    "audio/x-wav": ".wav",
    "audio/wave": ".wav",
  };
  const mime = String(mimetype || "").toLowerCase().split(";")[0].trim();
  if (map[mime]) return map[mime];
  if (mime.startsWith("audio/")) return ".m4a";
  return mime.startsWith("video/") ? ".mp4" : ".jpg";
}

export function makeFilename(originalName, mimetype) {
  const id = crypto.randomBytes(12).toString("hex");
  const stamp = Date.now().toString(36);
  return `${stamp}-${id}${safeExt(originalName, mimetype)}`;
}

export function publicUrlFor(relPath, req) {
  const clean = String(relPath || "").replace(/^\/+/, "");
  return `${publicBaseUrl(req)}/uploads/${clean}`;
}
