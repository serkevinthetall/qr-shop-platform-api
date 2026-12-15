/**
 * Sample Shop only — keep a few multi-option demo families on App,
 * turn the rest of the grocery flood off so real shops appear on page 1.
 *
 *   node --env-file=.env.local scripts/trim-sample-shop-app-flood.mjs
 */
import { readFileSync } from "fs";
import { resolve, dirname } from "path";
import { fileURLToPath } from "url";
import { PrismaClient } from "@prisma/client";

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

/** Keep these Sample Shop families on App for variant UI demos. */
const KEEP_TEMPLATE_PREFIXES = [
  "tmpl-yogurt-",
  "tmpl-water-purified-",
  "tmpl-rice-paw-san-",
  "tmpl-instant-noodles-",
];

function keepFamily(templateId) {
  const tid = String(templateId || "");
  return KEEP_TEMPLATE_PREFIXES.some((p) => tid.startsWith(p));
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
    select: { id: true, name: true, templateId: true, sellOnApp: true },
  });

  const byTmpl = new Map();
  for (const r of rows) {
    const tid = String(r.templateId || "").trim();
    if (!tid) continue;
    if (!byTmpl.has(tid)) byTmpl.set(tid, []);
    byTmpl.get(tid).push(r);
  }

  const keepIds = [];
  const offIds = [];
  for (const [tid, list] of byTmpl) {
    if (list.length < 2) continue;
    if (keepFamily(tid)) {
      keepIds.push(...list.map((r) => r.id));
      console.log(`  KEEP ${list[0].name} (${list.length} SKUs)`);
    } else {
      offIds.push(...list.map((r) => r.id));
    }
  }

  if (keepIds.length) {
    await prisma.product.updateMany({
      where: { shopId: shop.id, id: { in: keepIds } },
      data: {
        sellOnApp: true,
        sellOnMarketplace: true,
        showOnWebsite: true,
        sellOnOwnPage: true,
        active: true,
      },
    });
  }

  if (offIds.length) {
    const res = await prisma.product.updateMany({
      where: { shopId: shop.id, id: { in: offIds } },
      data: {
        sellOnApp: false,
        sellOnMarketplace: false,
      },
    });
    console.log(`Turned App+MP off for ${res.count} flooded grocery variant SKUs.`);
  } else {
    console.log("Nothing to turn off.");
  }

  console.log(`Kept ${keepIds.length} SKUs across demo variant families.`);
}

main()
  .catch((e) => {
    console.error(e);
    process.exit(1);
  })
  .finally(() => prisma.$disconnect());
