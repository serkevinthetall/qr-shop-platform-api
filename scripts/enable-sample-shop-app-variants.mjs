/**
 * Sample Shop only — ensure multi-option product families are sellOnApp
 * so QR App shows Marketplace-style variant pickers.
 *
 *   node --env-file=.env.local scripts/enable-sample-shop-app-variants.mjs
 */
import { readFileSync } from "fs";
import { resolve, dirname } from "path";
import { fileURLToPath } from "url";
import { PrismaClient } from "@prisma/client";
import { randomBytes } from "crypto";

const __dirname = dirname(fileURLToPath(import.meta.url));
const root = resolve(__dirname, "..");

function loadDatabaseUrl() {
  for (const file of [".env.local", ".env"]) {
    try {
      const text = readFileSync(resolve(root, file), "utf8");
      const m = text.match(/^DATABASE_URL=(.+)$/m);
      if (!m) continue;
      const url = m[1].trim().replace(/^["']|["']$/g, "");
      if (!url) continue;
      if (file === ".env" && /127\.0\.0\.1|localhost/.test(url)) continue;
      process.env.DATABASE_URL = url;
      return;
    } catch {
      /* next */
    }
  }
}
loadDatabaseUrl();

const prisma = new PrismaClient();

function id(prefix) {
  return `${prefix}_${randomBytes(6).toString("hex")}`;
}

async function main() {
  const shop = await prisma.shop.findFirst({
    where: {
      OR: [
        { slug: "demo-shop" },
        { slug: "shop-nova" },
        { name: "Sample Shop" },
      ],
    },
  });
  if (!shop) throw new Error("Sample Shop not found");
  console.log(`Shop: ${shop.name} (${shop.id})`);

  const rows = await prisma.product.findMany({
    where: { shopId: shop.id, active: true },
    select: {
      id: true,
      name: true,
      templateId: true,
      attributesJson: true,
      sellOnApp: true,
      sellOnMarketplace: true,
    },
  });

  const byTmpl = new Map();
  for (const r of rows) {
    const tid = String(r.templateId || "").trim();
    if (!tid) continue;
    if (!byTmpl.has(tid)) byTmpl.set(tid, []);
    byTmpl.get(tid).push(r);
  }

  /** Only a few demo families — enabling all floods QR App home ahead of real shops. */
  const KEEP_PREFIXES = [
    "tmpl-yogurt-",
    "tmpl-water-purified-",
    "tmpl-rice-paw-san-",
    "tmpl-instant-noodles-",
  ];
  const keepTid = (tid) =>
    KEEP_PREFIXES.some((p) => String(tid).startsWith(p));

  let families = 0;
  let enabled = 0;
  for (const [tid, list] of byTmpl) {
    if (list.length < 2) continue;
    if (!keepTid(tid)) continue;
    families += 1;
    const ids = list.map((r) => r.id);
    const res = await prisma.product.updateMany({
      where: { id: { in: ids }, shopId: shop.id },
      data: {
        sellOnApp: true,
        sellOnMarketplace: true,
        showOnWebsite: true,
        sellOnOwnPage: true,
        active: true,
      },
    });
    enabled += res.count;
    console.log(
      `  family ${tid}: ${list.length} SKUs → App+MP on (${list[0].name})`,
    );
  }

  if (families === 0) {
    console.log("No multi-SKU families found — creating Cotton Towel S/L + Mug White/Blue…");
    const towelTmpl = id("tmpl_towel");
    const mugTmpl = id("tmpl_mug");
    const common = {
      shopId: shop.id,
      active: true,
      showOnWebsite: true,
      sellOnOwnPage: true,
      sellOnMarketplace: true,
      sellOnApp: true,
      categoryId: "home",
      uom: "piece",
      purchaseUom: "piece",
      uomFactor: 1,
      lowStockAlertEnabled: true,
      lowStockThreshold: 5,
    };
    await prisma.product.createMany({
      data: [
        {
          ...common,
          id: id("sku_towel_s"),
          name: "Cotton Bath Towel",
          priceKs: 12500,
          priceB2bKs: 11000,
          wholesaleMinQty: 10,
          costKs: 7000,
          stock: 20,
          templateId: towelTmpl,
          attributesJson: JSON.stringify({ size: "S" }),
          imageUrl:
            "https://images.unsplash.com/photo-1616627561950-9f746e330552?auto=format&fit=crop&w=900&q=85",
        },
        {
          ...common,
          id: id("sku_towel_l"),
          name: "Cotton Bath Towel",
          priceKs: 14500,
          priceB2bKs: 12800,
          wholesaleMinQty: 10,
          costKs: 8000,
          stock: 18,
          templateId: towelTmpl,
          attributesJson: JSON.stringify({ size: "L" }),
          imageUrl:
            "https://images.unsplash.com/photo-1616627561950-9f746e330552?auto=format&fit=crop&w=900&q=85",
        },
        {
          ...common,
          id: id("sku_mug_w"),
          name: "Ceramic Mug Set",
          categoryId: "kitchen",
          priceKs: 15500,
          priceB2bKs: 14000,
          wholesaleMinQty: 6,
          costKs: 8500,
          stock: 15,
          templateId: mugTmpl,
          attributesJson: JSON.stringify({ color: "White" }),
          imageUrl:
            "https://images.unsplash.com/photo-1514228742587-6b1558fcca3d?auto=format&fit=crop&w=900&q=85",
        },
        {
          ...common,
          id: id("sku_mug_b"),
          name: "Ceramic Mug Set",
          categoryId: "kitchen",
          priceKs: 15500,
          priceB2bKs: 14000,
          wholesaleMinQty: 6,
          costKs: 8500,
          stock: 12,
          templateId: mugTmpl,
          attributesJson: JSON.stringify({ color: "Blue" }),
          imageUrl:
            "https://images.unsplash.com/photo-1577937927133-66ef06acdf75?auto=format&fit=crop&w=900&q=85",
        },
      ],
    });
    console.log("Created 2 families (Towel S/L, Mug White/Blue) on App + Marketplace.");
  } else {
    console.log(`Enabled App+MP on ${enabled} SKUs across ${families} families.`);
  }

  // Quick verify
  const check = await prisma.product.findMany({
    where: { shopId: shop.id, sellOnApp: true, active: true },
    select: { name: true, templateId: true, attributesJson: true },
  });
  const verify = new Map();
  for (const r of check) {
    const tid = String(r.templateId || "").trim();
    if (!tid) continue;
    if (!verify.has(tid)) verify.set(tid, []);
    verify.get(tid).push(r);
  }
  const appFams = [...verify.values()].filter((v) => v.length >= 2);
  console.log(`App catalog multi-option families now: ${appFams.length}`);
  for (const list of appFams.slice(0, 5)) {
    console.log(
      `  - ${list[0].name}:`,
      list.map((x) => x.attributesJson).join(" | "),
    );
  }
}

main()
  .catch((e) => {
    console.error(e);
    process.exit(1);
  })
  .finally(() => prisma.$disconnect());
