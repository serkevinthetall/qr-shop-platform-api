/**
 * Self-check: foodInfoJson Food + Custom stay backward compatible.
 * Run: node scripts/check-food-info.mjs
 */
import {
  parseFoodInfo,
  foodInfoForBuyer,
  foodInfoWriteJson,
} from "../src/lib/food-info.js";

function assert(cond, msg) {
  if (!cond) throw new Error(msg);
}

const legacy = parseFoodInfo({
  enabled: true,
  ingredientsEn: "Salt",
});
assert(legacy.kind === "food", "legacy → food");
assert(foodInfoForBuyer({ foodInfo: legacy })?.ingredientsEn === "Salt", "buyer legacy");

const custom = parseFoodInfo({
  enabled: true,
  kind: "custom",
  sections: [{ title: "Care", body: "Hand wash" }],
});
assert(custom.kind === "custom", "custom kind");
assert(foodInfoForBuyer({ foodInfo: custom })?.sections?.[0]?.title === "Care", "buyer custom");

assert(foodInfoWriteJson({ enabled: false }) === JSON.stringify({ enabled: false }), "off");
assert(
  foodInfoWriteJson({ enabled: true, kind: "custom", sections: [] }) ===
    JSON.stringify({ enabled: false }),
  "empty custom → off",
);
assert(
  foodInfoWriteJson({ enabled: true, ingredientsEn: "" }) ===
    JSON.stringify({ enabled: false }),
  "empty food → off",
);
assert(foodInfoWriteJson(null) === JSON.stringify({ enabled: false }), "null → off");
assert(parseFoodInfo("{}").enabled === false, "empty object off");
assert(parseFoodInfo(null).enabled === false, "null parse off");
assert(foodInfoForBuyer({ foodInfoJson: "{}" }) === undefined, "buyer empty");

console.log("check-food-info: ok");
