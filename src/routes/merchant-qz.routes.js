/**
 * Merchant QZ Tray certificate + request signing.
 * Certificate is public to signed-in shop users. Private key never leaves the API.
 */
import { Router } from "express";
import { z } from "zod";
import { ok, fail } from "../lib/response.js";
import { requireAuth, requireRole } from "../middlewares/auth.middleware.js";
import { loadStaffAccess } from "../lib/staff-access.js";
import {
  getQzCertificate,
  qzSigningReady,
  signQzRequest,
} from "../lib/qz-sign.js";

const router = Router();

router.use(requireAuth, requireRole("merchant", "staff"), loadStaffAccess);

const signSchema = z.object({
  request: z.string().min(1).max(20000),
});

/** GET /api/merchant/qz/certificate */
router.get("/qz/certificate", (_req, res) => {
  if (!qzSigningReady()) {
    return fail(res, 503, "QZ signing is not configured", "qz_unconfigured");
  }
  return ok(res, { certificate: getQzCertificate() });
});

/** POST /api/merchant/qz/sign */
router.post("/qz/sign", (req, res) => {
  if (!qzSigningReady()) {
    return fail(res, 503, "QZ signing is not configured", "qz_unconfigured");
  }
  const parsed = signSchema.safeParse(req.body ?? {});
  if (!parsed.success) {
    return fail(res, 400, "Missing QZ sign request", "qz_bad_request");
  }
  try {
    return ok(res, { signature: signQzRequest(parsed.data.request) });
  } catch {
    return fail(res, 500, "Could not sign QZ request", "qz_sign_failed");
  }
});

export default router;
