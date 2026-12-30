/**
 * POST /api/uploads
 * Multipart field `file` → Hostinger disk (UPLOAD_DIR).
 * Returns public https `url` for Product.imageUrl etc.
 * kind=product-videos accepts MP4/MOV up to 30 MB.
 * kind=chat-audio accepts voice notes (buyers + merchants).
 */
import { Router } from "express";
import multer from "multer";
import path from "node:path";
import { ok, fail } from "../lib/response.js";
import {
  requireAuth,
  requireRole,
  requireUserOrGuest,
} from "../middlewares/auth.middleware.js";
import {
  UPLOAD_KINDS,
  ensureUploadDirs,
  isAllowedImage,
  isAllowedVideo,
  isAllowedChatAudio,
  makeFilename,
  publicUrlFor,
  uploadsRoot,
  dedupeChatAudioFile,
} from "../lib/uploads.js";
import { MAX_PRODUCT_VIDEO_BYTES } from "../lib/product-media.js";
import { assertStaffPermission } from "../lib/staff-access.js";

const router = Router();

ensureUploadDirs();

function resolveKind(req, _res, next) {
  const kind = String(req.query.kind || "products").trim();
  req.uploadKind = UPLOAD_KINDS.includes(kind) ? kind : "products";
  next();
}

/** Buyers/guests may upload payment slips; buyers may also upload chat voice notes. */
function gateUploadAuth(req, res, next) {
  const kind = String(req.query.kind || "products").trim();
  if (kind === "payment-slips") {
    return requireUserOrGuest(req, res, next);
  }
  if (kind === "chat-audio") {
    return requireAuth(req, res, () =>
      requireRole("buyer", "merchant", "staff", "admin", "super_admin")(
        req,
        res,
        next,
      ),
    );
  }
  return requireAuth(req, res, () =>
    requireRole("merchant", "staff", "admin", "super_admin")(req, res, next),
  );
}

const diskStorage = multer.diskStorage({
  destination(req, _file, cb) {
    cb(null, path.join(uploadsRoot(), req.uploadKind || "products"));
  },
  filename(_req, file, cb) {
    cb(null, makeFilename(file.originalname, file.mimetype));
  },
});

const imageDisk = multer({
  storage: diskStorage,
  limits: {
    fileSize: Number(process.env.UPLOAD_MAX_BYTES) || 10 * 1024 * 1024,
    files: 1,
  },
  fileFilter(_req, file, cb) {
    if (!isAllowedImage(file)) {
      return cb(new Error("Only JPEG, PNG, WebP, or GIF images are allowed"));
    }
    return cb(null, true);
  },
});

const videoDisk = multer({
  storage: diskStorage,
  limits: {
    fileSize:
      Number(process.env.UPLOAD_VIDEO_MAX_BYTES) || MAX_PRODUCT_VIDEO_BYTES,
    files: 1,
  },
  fileFilter(_req, file, cb) {
    if (!isAllowedVideo(file)) {
      return cb(new Error("Only MP4 or MOV videos are allowed"));
    }
    return cb(null, true);
  },
});

const MAX_CHAT_AUDIO_BYTES = 5 * 1024 * 1024;

const audioDisk = multer({
  storage: diskStorage,
  limits: {
    fileSize: Number(process.env.UPLOAD_AUDIO_MAX_BYTES) || MAX_CHAT_AUDIO_BYTES,
    files: 1,
  },
  fileFilter(_req, file, cb) {
    if (!isAllowedChatAudio(file)) {
      return cb(new Error("Only voice recordings are allowed"));
    }
    return cb(null, true);
  },
});

router.post(
  "/",
  gateUploadAuth,
  resolveKind,
  async (req, res, next) => {
    if (req.user?.role === "staff") {
      const kind = String(req.uploadKind || req.query.kind || "products");
      const keys =
        kind === "payment-qr"
          ? ["payments"]
          : kind === "shops"
            ? ["storeStyle"]
            : kind === "chat-audio"
              ? ["messages"]
              : ["products", "inventory"];
      if (!(await assertStaffPermission(req, res, ...keys))) return;
    }
    return next();
  },
  (req, res) => {
    const isVideo = req.uploadKind === "product-videos";
    const isAudio = req.uploadKind === "chat-audio";
    const uploader = isAudio ? audioDisk : isVideo ? videoDisk : imageDisk;
    uploader.single("file")(req, res, async (err) => {
      if (err) {
        const maxBytes = isAudio
          ? Number(process.env.UPLOAD_AUDIO_MAX_BYTES) || MAX_CHAT_AUDIO_BYTES
          : isVideo
            ? Number(process.env.UPLOAD_VIDEO_MAX_BYTES) || MAX_PRODUCT_VIDEO_BYTES
            : Number(process.env.UPLOAD_MAX_BYTES) || 10 * 1024 * 1024;
        const maxMb = Math.round(maxBytes / (1024 * 1024));
        const msg =
          err.code === "LIMIT_FILE_SIZE"
            ? isAudio
              ? `Voice message too large (max ${maxMb} MB)`
              : isVideo
                ? `Video too large (max ${maxMb} MB)`
                : `Image too large (max ${maxMb} MB)`
            : err.message || "Upload failed";
        return fail(res, 400, msg, "upload_error");
      }
      if (!req.file) {
        return fail(res, 400, "Missing file field (multipart name: file)", "no_file");
      }

      const kind = req.uploadKind || "products";
      let savedName = req.file.filename;
      if (!savedName) {
        return fail(res, 500, "Upload missing filename", "upload_error");
      }
      let size = req.file.size;
      if (kind === "chat-audio") {
        try {
          const stored = await dedupeChatAudioFile(
            req.file.path,
            req.file.originalname,
            req.file.mimetype,
          );
          savedName = stored.filename;
          size = stored.size;
        } catch (err) {
          return fail(res, 500, "Could not store voice message", "upload_error");
        }
        if (size < 200) {
          return fail(res, 400, "Voice message is empty", "upload_error");
        }
      }
      const relativePath = `${kind}/${savedName}`;
      const url = publicUrlFor(relativePath, req);
      return ok(res, {
        url,
        path: `/uploads/${relativePath}`,
        storage: "disk",
        kind,
        filename: savedName,
        size,
        mime: req.file.mimetype,
      });
    });
  },
);

export default router;
