/**
 * Regression: saving foodInfo / showOnWebsite must not wipe Marketplace.
 * Run: node scripts/check-sell-channels.mjs
 */
import { productWriteData } from "../src/lib/merchant-product.js";

function assert(cond, msg) {
  if (!cond) throw new Error(msg);
}

const keep = productWriteData(
  {
    name: "X",
    active: true,
    sellOnMarketplace: true,
    sellOnApp: true,
    sellOnOwnPage: true,
    foodInfo: { enabled: true, ingredientsEn: "Salt" },
    priceKs: 1,
    stock: 1,
  },
  { partial: true },
);
assert(keep.sellOnMarketplace === true, "keep mall on with foodInfo");
assert(keep.sellOnApp === true, "keep app on with foodInfo");

const legacy = productWriteData(
  {
    name: "X",
    active: true,
    showOnWebsite: true,
    foodInfo: { enabled: true, ingredientsEn: "Salt" },
    priceKs: 1,
    stock: 1,
  },
  { partial: true },
);
assert(
  legacy.sellOnMarketplace === undefined,
  "legacy showOnWebsite must not set sellOnMarketplace false",
);
assert(
  legacy.sellOnApp === undefined,
  "legacy showOnWebsite must not set sellOnApp false",
);

const off = productWriteData(
  {
    name: "X",
    active: true,
    sellOnMarketplace: false,
    sellOnApp: false,
    sellOnOwnPage: true,
    priceKs: 1,
    stock: 1,
  },
  { partial: true },
);
assert(off.sellOnMarketplace === false, "explicit false still works");

const unpub = productWriteData(
  {
    name: "X",
    active: false,
    sellOnMarketplace: true,
    sellOnApp: true,
    sellOnOwnPage: true,
    priceKs: 1,
    stock: 1,
  },
  { partial: true },
);
assert(unpub.sellOnMarketplace === false, "unpublish clears mall");

console.log("check-sell-channels: ok");
