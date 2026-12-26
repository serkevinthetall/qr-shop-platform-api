/**
 * QR Shop Platform API — Marketplace · Merchant · Admin
 * DB: Hostinger MySQL · Photos: Hostinger disk (UPLOAD_DIR outside public_html)
 */
import "./lib/env.js";
import express from "express";
import cors from "cors";
import helmet from "helmet";
import serverless from "serverless-http";

import authRoutes from "./routes/auth.routes.js";
import guestRoutes from "./routes/guest.routes.js";
import merchantGuestRoutes from "./routes/merchant-guest.routes.js";
import merchantCustomersRoutes from "./routes/merchant-customers.routes.js";
import merchantPriceListsRoutes from "./routes/merchant-price-lists.routes.js";
import merchantDeliveryRoutes from "./routes/merchant-delivery.routes.js";
import merchantQzRoutes from "./routes/merchant-qz.routes.js";
import merchantProductsRoutes from "./routes/merchant-products.routes.js";
import merchantPaymentsRoutes from "./routes/merchant-payments.routes.js";
import merchantOverviewRoutes from "./routes/merchant-overview.routes.js";
import merchantStaffRoutes from "./routes/merchant-staff.routes.js";
import merchantPosRoutes from "./routes/merchant-pos.routes.js";
import merchantCouponsRoutes from "./routes/merchant-coupons.routes.js";
import merchantEnquiriesRoutes from "./routes/merchant-enquiries.routes.js";
import merchantChatRoutes from "./routes/merchant-chat.routes.js";
import merchantNotifyRoutes from "./routes/merchant-notify.routes.js";
import merchantGuidesRoutes from "./routes/merchant-guides.routes.js";
import orderRoutes from "./routes/orders.routes.js";
import checkoutRoutes from "./routes/checkout.routes.js";
import catalogRoutes from "./routes/catalog.routes.js";
import appCatalogRoutes from "./routes/app-catalog.routes.js";
import appNotificationsRoutes from "./routes/app-notifications.routes.js";
import shopRoutes from "./routes/shops.routes.js";
import townshipRoutes from "./routes/townships.routes.js";
import addressRoutes from "./routes/addresses.routes.js";
import uploadRoutes from "./routes/uploads.routes.js";
import mallRoutes from "./routes/mall.routes.js";
import chatRoutes from "./routes/chat.routes.js";
import reviewRoutes from "./routes/reviews.routes.js";
import adminRoutes from "./routes/admin.routes.js";
import {
  adminPortalRouter,
  merchantPortalRouter,
} from "./routes/portal-messages.routes.js";
import realtimeRoutes from "./routes/realtime.routes.js";
import goRoutes from "./routes/go.routes.js";
import appConfigRoutes from "./routes/app-config.routes.js";
import { ok, fail } from "./lib/response.js";
import { prisma } from "./lib/prisma.js";
import { realtimeClientCount } from "./lib/realtime.js";
import { ensureUploadDirs, uploadsRoot } from "./lib/uploads.js";
import { seedUploadsDir } from "./lib/media-url.js";
import {
  ensureSchemaPatches,
  ensureStaffPermissionsColumn,
} from "./lib/ensure-schema.js";
import { staffWriteLogger } from "./lib/staff-activity.js";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __apiRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

const app = express();
app.disable("x-powered-by");
/** Real client IP behind Hostinger / nginx (Admin login rate limit). */
app.set("trust proxy", 1);
app.use(
  helmet({
    contentSecurityPolicy: false,
    crossOriginResourcePolicy: { policy: "cross-origin" },
  }),
);

const origins = String(process.env.CORS_ORIGINS || "")
  .split(",")
  .map((s) => s.trim())
  .filter(Boolean);

app.use(
  cors({
    origin: origins.length ? origins : true,
    credentials: true,
  }),
);
app.use(express.json({ limit: "1mb" }));

ensureUploadDirs();
app.use(
  "/uploads",
  express.static(uploadsRoot(), {
    maxAge: process.env.NODE_ENV === "production" ? "7d" : 0,
  }),
);
/** Durable seed shop logo / cover (Vercel has no persistent disk uploads). */
app.use(
  "/seed",
  express.static(seedUploadsDir(), {
    maxAge: process.env.NODE_ENV === "production" ? "30d" : 0,
  }),
);
/** Also try repo uploads/ when present (local + bundled). */
app.use(
  "/uploads",
  express.static(path.join(__apiRoot, "uploads"), {
    maxAge: process.env.NODE_ENV === "production" ? "7d" : 0,
    fallthrough: true,
  }),
);

function isProductionRuntime() {
  const env = String(process.env.NODE_ENV || "").toLowerCase();
  if (env === "development" || env === "test") return false;
  /** Vercel Preview/Production, or NODE_ENV=production (Hostinger). */
  if (process.env.VERCEL || process.env.VERCEL_ENV) return true;
  return env === "production";
}

/** Public health is liveness only. Diagnostics need HEALTH_DIAGNOSTICS_KEY. */
function healthDiagnosticsAllowed(req) {
  if (!isProductionRuntime()) return true;
  const expected = String(process.env.HEALTH_DIAGNOSTICS_KEY || "").trim();
  if (!expected) return false;
  const provided = String(
    req.get("x-health-key") || req.query.key || "",
  ).trim();
  return provided.length > 0 && provided === expected;
}

app.get("/health", async (req, res) => {
  let dbOk = false;
  let dbError = null;
  try {
    await prisma.$queryRawUnsafe("SELECT 1 AS ok");
    dbOk = true;
  } catch (err) {
    dbError = String(err?.message || err).slice(0, 240);
    console.error("[health] database check failed:", dbError);
  }

  const status = dbOk ? "ok" : "degraded";
  const publicPayload = {
    service: "qr-shop-platform-api",
    status,
  };

  if (!healthDiagnosticsAllowed(req)) {
    return ok(res, publicPayload);
  }

  const rawUrl = process.env.DATABASE_URL || "";
  let dbProtocol = null;
  try {
    dbProtocol = new URL(rawUrl).protocol.replace(":", "");
  } catch {
    dbProtocol = rawUrl ? "invalid_url" : null;
  }

  return ok(res, {
    ...publicPayload,
    phase: "merchant-backend",
    clients: ["marketplace", "merchant", "admin"],
    database: "hostinger-mysql",
    dbProtocol,
    dbOk,
    /** Full driver text only with diagnostics key / non-prod — never on public /health. */
    dbError: dbOk ? null : dbError,
    storage: "disk-uploads",
    hasDatabaseUrl: Boolean(process.env.DATABASE_URL),
    hasJwtSecret: Boolean(process.env.JWT_SECRET),
    hasPublicBaseUrl: Boolean(process.env.PUBLIC_BASE_URL),
    uploadDirSet: Boolean(String(process.env.UPLOAD_DIR || "").trim()),
    marketplacePublicOrigin: String(
      process.env.MARKETPLACE_PUBLIC_ORIGIN ||
        "https://store.qrshopmyanmar.com",
    )
      .trim()
      .replace(/\/$/, ""),
  });
});

/** Stable QR landing — change MARKETPLACE_PUBLIC_ORIGIN when mall host moves. */
app.use("/go", goRoutes);

app.get("/api", (_req, res) => {
  ok(res, {
    name: "QR Shop Platform API",
    version: "0.7.1",
    routes: [
      "GET  /go/s/:shopId",
      "GET  /go/s/:shopId/p/:productId",
      "GET  /go/product/:productId",
      "POST /api/auth/login",
      "POST /api/auth/change-password",
      "POST /api/auth/buyer/one-time",
      "GET  /api/merchant/overview",
      "GET  /api/merchant/shop",
      "PATCH /api/merchant/shop",
      "PATCH /api/merchant/barcode-tracking",
      "GET  /api/merchant/products",
      "POST /api/merchant/products",
      "PUT  /api/merchant/products/:id",
      "PATCH /api/merchant/products/:id/stock",
      "GET  /api/merchant/payments",
      "PUT  /api/merchant/payments",
      "GET  /api/merchant/delivery",
      "PUT  /api/merchant/delivery",
      "GET  /api/merchant/staff",
      "POST /api/merchant/staff",
      "POST /api/merchant/pos/charge",
      "GET  /api/merchant/pos/orders",
      "GET  /api/merchant/pos/reserved-pickups",
      "POST /api/merchant/pos/collect/:orderId",
      "GET  /api/merchant/coupons",
      "GET  /api/merchant/enquiries",
      "PATCH /api/merchant/enquiries/:id",
      "GET  /api/merchant/guides",
      "PUT  /api/merchant/push-token",
      "GET  /api/merchant/push-status",
      "GET  /api/merchant/notifications",
      "POST /api/merchant/notifications/mark-read",
      "POST /api/merchant/notifications/test-push",
      "GET  /api/merchant/guest-phones",
      "GET  /api/merchant/customers",
      "GET  /api/merchant/customers/activity-rules",
      "PATCH /api/merchant/customers/activity-rules",
      "GET  /api/merchant/customers/:phone/orders",
      "POST /api/merchant/customers",
      "POST /api/merchant/guest-qr",
      "GET  /api/admin/customers",
      "POST /api/auth/guest/open",
      "POST /api/auth/guest/easy-checkout",
      "GET  /api/auth/guest/products",
      "POST /api/orders/guest",
      "POST /api/orders/track",
      "POST /api/orders/track/:id",
      "POST /api/catalog/:id/view",
      "GET  /api/orders",
      "PATCH /api/orders/:id/stage",
      "GET  /api/realtime/stream",
      "POST /api/uploads?kind=products",
      "GET  /api/admin/announcements",
      "GET  /api/app/notifications",
      "PUT  /api/app/notifications/push-token",
    ],
    realtimeClients: realtimeClientCount(),
  });
});

app.use("/api/auth", authRoutes);
app.use("/api/auth/guest", guestRoutes);
app.use(
  ["/api/merchant", "/api/orders", "/api/uploads", "/api/chat"],
  staffWriteLogger,
);
app.use("/api/merchant", merchantOverviewRoutes);
app.use("/api/merchant", merchantProductsRoutes);
app.use("/api/merchant", merchantPaymentsRoutes);
app.use("/api/merchant", merchantStaffRoutes);
app.use("/api/merchant", merchantPosRoutes);
app.use("/api/merchant", merchantCouponsRoutes);
app.use("/api/merchant", merchantEnquiriesRoutes);
app.use("/api/merchant", merchantChatRoutes);
app.use("/api/merchant", merchantNotifyRoutes);
app.use("/api/merchant", merchantGuidesRoutes);
app.use("/api/merchant", merchantGuestRoutes);
app.use("/api/merchant", merchantCustomersRoutes);
app.use("/api/merchant", merchantPriceListsRoutes);
app.use("/api/merchant", merchantDeliveryRoutes);
app.use("/api/merchant", merchantQzRoutes);
app.use("/api/uploads", uploadRoutes);
app.use("/api/checkout", checkoutRoutes);
app.use("/api/orders", orderRoutes);
app.use("/api/realtime", realtimeRoutes);
app.use("/api/catalog", catalogRoutes);
/** QR App–only catalog (retail / sellOnApp) — not shared with Marketplace web. */
app.use("/api/app/catalog", appCatalogRoutes);
/** QR App buyer push token + notification inbox (Platform, not Odoo). */
app.use("/api/app/notifications", appNotificationsRoutes);
app.use("/api/shops", shopRoutes);
app.use("/api/townships", townshipRoutes);
app.use("/api/addresses", addressRoutes);
app.use("/api/mall", mallRoutes);
app.use("/api/app-config", appConfigRoutes);
app.use("/api/chat", chatRoutes);
app.use("/api/reviews", reviewRoutes);
app.use("/api/admin", adminRoutes);
app.use("/api/admin/portal", adminPortalRouter);
app.use("/api/merchant/portal", merchantPortalRouter);

app.use((req, res) => {
  fail(res, 404, `Not found: ${req.method} ${req.path}`);
});

app.use((err, _req, res, _next) => {
  console.error(err);
  const body = {
    ok: false,
    error: { message: "Server error" },
  };
  /** Never leak stack / driver messages on public production. */
  if (!isProductionRuntime() && err?.message) {
    body.error.detail = String(err.message).slice(0, 240);
  }
  res.status(500).json(body);
});

const port = Number(process.env.PORT) || 4100;

async function prepareSchema() {
  try {
    await ensureStaffPermissionsColumn();
  } catch (err) {
    console.warn(
      "staff permissions column",
      String(err?.message || err).slice(0, 240),
    );
  }
  void ensureSchemaPatches();
}

if (!process.env.VERCEL && process.env.NODE_ENV !== "test") {
  void prepareSchema().finally(() => {
    const server = app.listen(port, () => {
      console.log(`QR Shop Platform API → http://localhost:${port}`);
      console.log(`GET  http://localhost:${port}/health`);
      console.log(`POST http://localhost:${port}/api/auth/login`);
      console.log(`Storage → disk ${uploadsRoot()}`);
    });
    /** Hostinger / nginx often cuts at 60s — keep Node sockets alive longer for uploads/saves. */
    server.setTimeout(120_000);
    server.headersTimeout = 125_000;
    server.requestTimeout = 120_000;
  });
} else {
  void prepareSchema();
}

export default app;
export const handler = serverless(app);
