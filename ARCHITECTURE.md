# QR Shop architecture

This file is the shared map for the whole product. Read it before changing Marketplace, QR App, Merchant, Admin, or Platform API.

When older notes disagree with this file, use this file plus the live Platform API code. Stale READMEs still mention Odoo, Vercel, and Supabase; the live system is Hostinger + Platform API.

Copies of this file live in every app repo so each project stays aligned:

| Repo | Local folder |
|------|----------------|
| QR App | `/Users/qrmyanmar/Desktop/QR Shop Eco/qr-shop-app/qr-app` |
| Marketplace | `qr-shop-marketplace` |
| Merchant | `qr-shop-merchant` |
| Admin | `qr-shop-admin` |
| Platform API | `qr-shop-platform-api` |

## Product

QR Shop is a Myanmar B2C shopping mall with shop-owner tools and a platform admin.

- Buyers browse shops and products, add to cart, and check out.
- Merchants manage inventory, orders, delivery, and payments.
- Platform admins approve shops, publish townships, and turn modules on or off.
- Marketplace website and QR App are two buyer surfaces over the same shops and SKUs.
- Shop QR / personal links open the Merchant shop storefront on Marketplace (`/s/:shopId`).

Keep it a consumer mall. Wholesale can appear as a price channel when the shop and buyer allow it. Company-finding, access-request, and B2B directory flows are out of scope.

## System map

```
Buyer  → Marketplace (store.qrshopmyanmar.com)
Buyer  → QR App (com.qrshop.myanmar)
Shop   → Merchant (merchant.qrshopmyanmar.com)
Admin  → Admin (apanel.qrshopmyanmar.com)
                ↓
        Platform API (api.qrshopmyanmar.com)
                ↓
        Hostinger MySQL + disk uploads
```

Platform API is the source of truth for shops, products, prices, stock, orders, delivery quotes, and media URLs. Clients may cache catalog locally, then re-price and re-quote on the server at checkout.

`qr-shop-api` inside the QR App folder is the retired Vercel/Odoo backend. Buyer traffic stays on Platform API.

## Apps and roles

| Surface | Audience | Login |
|---------|----------|--------|
| Marketplace | Buyers on web / phone web | Guest browse. Easy checkout is name + phone + township/street (guest JWT). Optional registered buyer. |
| QR App | Buyers on Android / iOS / web | Registered buyer. Closed-app push needs a real store/APK build. |
| Merchant | Shop owners and staff | Same login portal: email or phone + password. Login UI never shows sample credentials. |
| Admin | Platform admin | Platform API admin account. Default language is Myanmar. Login UI never shows sample credentials. |

A shop owner never signs in on Marketplace or Admin. A platform admin never signs in on Merchant.

New merchant registration is staged: name → phone + email → address (state / township / street) → shop name. Admin sets the password later. Pending, rejected, and suspended shops cannot create products.

## Hosts

| Stage | Branch | Host |
|-------|--------|------|
| Production API | `main` | https://api.qrshopmyanmar.com |
| Preview API | `preview` | https://api-preview.qrshopmyanmar.com |
| Marketplace | `main` / `preview` | store / store-preview.qrshopmyanmar.com |
| Merchant | `main` / `preview` | merchant / merchant-preview.qrshopmyanmar.com |
| Admin | `main` / `preview` | apanel / apanel-preview.qrshopmyanmar.com |

Preview apps call the preview API and the preview database. Production and preview stay isolated.

## Catalog identity

Each inventory row is one SKU.

- Merchant / Platform product id: `Product.id`
- Buyer mall id: `{shopId}__{productId}`
- Variant family: shared `templateId`
- Solo product converted to a family often uses `tmpl-{originalSkuId}`
- Create-modal families often use `tmpl-{Date.now()}`

When matching the original SKU, strip the mall prefix and compare `productId`. Do not treat the newest `updatedAt` row as main.

### Original SKU stays main

A newly saved variant is a later sibling. It does not become the original product, the original photo, or the family card SKU.

Resolve the original member in this order:

1. If `templateId` is `tmpl-{skuId}` and that SKU is in the family, that SKU is original.
2. Oldest `createdAt`.
3. Prisma CUID ids (`c` + 24 chars) sort chronologically.
4. Seed / non-CUID ids stay ahead of later CUIDs.
5. Remaining same-time non-CUID ties keep the lower retail price so seed originals stay main.

Buyer payloads include `createdAt` so clients can apply this. If a payload omits `createdAt`, keep the CUID / seed fallbacks. Do not sort seed `sku-*` ids by hex.

Family UI:

- Merchant editor and Products cards open the original SKU.
- Buyer cards use the live deal owner when a deal is on, otherwise the original SKU.
- Variant chips list original first.
- Opening a specific variant still shows that variant.

### Sell channels

`active` publishes the SKU on the shop website / Shop QR.

- `sellOnMarketplace` lists it on the Marketplace mall.
- `sellOnApp` lists it on QR App.
- App catalog currently also includes `sellOnMarketplace` so older mall-only rows still appear in QR App.
- Merchant “Marketplace” tile keeps mall and app selling in sync.

Shop website products: `GET /api/shops/:id/products`.  
Marketplace mall: `GET /api/catalog`.  
QR App: `GET /api/app/catalog`.

## Product media

Old production stays compatible.

- Cover stays on `Product.imageUrl`.
- Main product: up to 5 photos in `galleryJson` / `imageUrls`, plus 1 video in `videoUrl`.
- Each variant has one photo on that SKU.
- Buyer PDP: open the product or choose the main variant to see the main photos; choose another variant to see only that variant photo.
- Old apps that only read `imageUrl` keep working.
- Old solo photo becomes main photo 1.
- Family shared cover is main photo 1.
- A unique variant photo stays on that variant.
- A family save does not overwrite unique variant photos.
- An old client that sends only `imageUrl` does not wipe gallery or video.
- Empty gallery must not clear an existing cover.

Limits:

- Photos: JPEG / PNG / WebP, max 10 MB. Upload kind `products`.
- Video: MP4 / MOV, max 30 seconds, max 30 MB. Upload kind `product-videos`.

Uploads live on Hostinger disk (`UPLOAD_DIR`) and are served from `/uploads`. Persist `https` or `/uploads/` URLs only.

## Pricing

- Retail: `priceKs` / `priceB2cKs`
- Wholesale: `priceB2bKs`, optional `wholesaleMinQty`
- Shop `listingMode`: `b2c` | `b2b` | `both` | `portfolio` (`portfolio` is showcase only)
- Price lists (shop profile, default Off): list customers get list wholesale; “Invisible to normal customers” hides shared wholesale
- Checkout and `POST /api/checkout` reprice on the server
- Buy X Get Y / Buy 1 Get 1 is always On
- Deals: none, % off, Ks off, Buy X Get Y
- Out of stock hides the SKU unless `sellWhenOutOfStock` is On

## Stock counting

`Product.stockCountStarted` is Off by default.

- Merchant product detail **Start counting** turns it On.
- Turning On writes the current stock as the first IN when stock > 0.
- After counting is On, product Save stock changes and Inventory `+` / `−` write IN/OUT for the difference. Product Save asks to confirm a stock change.
- Order and POS OUT stay automatic whether counting is On or Off.
- Cancel restore writes IN when that order already logged OUT.

## Delivery

Authoritative function: Platform `resolveDeliveryOptions`.

- `canDelivery` = delivery enabled and township is in the shop zones
- `canPickup` = pickup enabled **and** `sameState`
- `sameState` compares the shop CRM address state to the buyer township state
- In-zone alone does not unlock Pickup
- `canExpress` = express enabled, buyer state on the express list, and township is **not** in local zones
- Express never stacks with local delivery for the same township
- Contact shop when township is known and none of Delivery / Express / Pickup apply
- Delivery pricing is always On (not an Admin module)
- Admin publishes townships. Merchant sets zones, fees, pickup, and express states
- Place-order recalculates fees on the server
- Multi-shop checkout sums fees. Chips are the intersection of what every shop allows

## Orders

Buyer checkout writes Platform orders. Merchant Orders reads the same rows.

Pipeline: `request` → `approved` → `out_for_delivery` or `ready_pickup` → `completed`.

Fulfillment (`delivery` | `pickup` | `express`) is separate from stage. POS charges create in-store orders.

Payments: COD plus wallets the merchant enables (KPay, UAB, AYA, CB, MMQR). Wallet checkout shows the shop QR; the buyer can upload a slip.

## Modules

Admin controls modules per shop (`PATCH /api/shops/:id/features`). Merchant has no self-toggle page. When Admin turns a module On, it appears in the Merchant sidebar.

Admin modules: POS, Barcode, Points, Reviews, Coupons.

Staff belongs to every merchant. It is not an Admin module. Admin sets how many active staff a shop may have (`Shop.staffLimit`). New shops start at 0, so the merchant cannot add staff until Admin raises the limit. Staff time follows the shop subscription: same join date, expiry, and countdown. When the shop is Due, Add staff stays disabled and staff cannot sign in; staff rows stay. Renewing the shop subscription restores staff. The shop owner still adds staff with name, email, phone, and password, within that limit. New staff start with no access. The owner turns pages on per person. Staff sign in on the same Merchant login. Admin merchant detail lists that shop’s staff and their access, and Admin can change the staff limit. Owner-only: Staff roster, shop profile, password, subscription, and price lists.

Always On, not modules:

- Delivery pricing
- Buy 1 Get 1

Purchases is retired and stays Off. Set unit cost on Inventory SKUs.

## Chat

Buyer ↔ shop Messages is text, optional product cards, and voice notes. Empty composer shows a mic; typed text or an attached product shows send. Clients compress locally to Opus 8 kbps, 16 kHz, mono, 40 ms frames, trim leading/trailing silence, and fall back to AAC/M4A when Opus is unavailable. Voice files upload as `kind=chat-audio` and store `ChatMessage.audioUrl` plus `audioDurationMs`. Identical bytes reuse one stored file. Inbox preview for a voice-only note is `Voice message`. Existing wav/webm/m4a notes stay playable.

## Notifications

Do not change push code unless asked.

Closed-app buyer push uses Platform Expo Push (FCM V1):

- Register: `POST /api/app/notifications/register-token`
- Inbox: `GET /api/app/notifications`
- Merchant badge on a `sellOnApp` SKU → `notifyBuyersProductBadge`
- Tokens: `DevicePushToken`. Inbox: `BuyerNotification`
- Expo Go cannot receive remote push
- Android channel id: `default`

Open-app 30s polling is separate from closed-app push. Do not point buyers back at Odoo or Vercel webhooks.

## Local development

| App | Typical port |
|-----|----------------|
| Platform API | 4100 |
| Marketplace web | 8083 |
| QR App web | 8085 |
| Merchant | 8081 / 8082 / 8091 |
| Admin | 8095 |

Set API URLs in `.env` (gitignored). Never commit `.env`.

Local Platform API can reach Hostinger MySQL. Treat that database as live. Do not print `DATABASE_URL`, JWTs, or tokens.

## Testing

Live API, checkout, delivery, and catalog probes use Sample Shop only (`demo-shop` / `shop-nova`). Never quote, order, or save against real merchant shops.

## Change rules

- Shared product rules change on Platform API first, then Merchant, Marketplace, and QR App together.
- Keep old app payloads working: `imageUrl` remains the cover; unknown new fields are ignored.
- Pickup stays `pickupEnabled && sameState`.
- A saved new variant never becomes main.
- Do not reintroduce Odoo, retired `qr-shop-api`, or Vercel as the buyer backend.

## Other docs

Use these after this file:

- `AGENTS.md` — app-local layout and commands
- `DEPLOY.md` — Hostinger build and env
- `raw/*-situation.md` — historical notes; some are stale
- Platform `raw/preview-vs-production.md`
- Platform `src/lib/delivery-fee.js`, `src/lib/product-media.js`, `prisma/schema.prisma`
