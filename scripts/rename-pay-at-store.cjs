/**
 * Rename platform payment `cash` → Pay at store (Admin catalog / DB).
 * Usage: DATABASE_URL=... node scripts/rename-pay-at-store.cjs
 */
const { PrismaClient } = require("@prisma/client");

const LABEL = "Pay at store";
const SHORT = "Pay at store";
const SUBTITLE =
  "Pickup only — buyer pays cash when collecting at the shop";

async function main() {
  const prisma = new PrismaClient();
  try {
    const before = await prisma.platformPaymentMethod.findUnique({
      where: { id: "cash" },
    });
    console.log("before", before);

    const row = await prisma.platformPaymentMethod.upsert({
      where: { id: "cash" },
      create: {
        id: "cash",
        label: LABEL,
        shortLabel: SHORT,
        subtitle: SUBTITLE,
        needsQr: false,
        active: true,
        builtin: true,
        sort: 70,
      },
      update: {
        label: LABEL,
        shortLabel: SHORT,
        subtitle: SUBTITLE,
        needsQr: false,
        builtin: true,
      },
    });
    console.log("after", row);
  } finally {
    await prisma.$disconnect();
  }
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
