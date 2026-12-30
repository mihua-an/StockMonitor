import assert from "node:assert/strict";

// A missing figure (null, "", undefined) is shown as missing -- never as 0, $0, 0.00% or 0 MB.
const view = await import("../ui/renderer/js/core/ledger_money.js");
for (const missing of [null, "", undefined, "-", true]) {
  for (const text of ["moneyText", "balanceText", "priceText", "qtyText", "percentText", "ratioText", "minutesText"]) assert.equal(view[text](missing), "--", text);
}
assert.equal(view.moneyText(0), "0", "a real zero is still zero");
assert.equal(view.moneyText(-1200), "1,200", "money has no sign: its colour says which way it went");
assert.equal(view.moneyText(76.5, "美股"), "76.50");
assert.equal(view.balanceText(-1200.4), "-1,200", "a balance below zero has nothing else to say so");
assert.equal(view.balanceText(-0.4), "0", "never -0");
assert.equal(view.qtyText(-1000), "-1,000", "a short's shares are its direction");
assert.equal(view.percentText(-0.0129, 2), "1.29%");
assert.equal(view.minutesText(213), "3 時 33 分");
// A trade price as struck: 美股 2..4 decimals, 台股 2; money stays moneyText().
assert.equal(view.priceText(150.5, "美股"), "150.50");
assert.equal(view.priceText(123.4567, "美股"), "123.4567");
assert.equal(view.priceText(150.5, "台股"), "150.50");
assert.equal(view.priceText(100), "100.00");
assert.equal(view.priceText(0, "美股"), "0.00", "a real zero price is not missing");

const { bytesText } = await import("../ui/renderer/js/core/diagnostics_format.js");
assert.equal(bytesText(null), null, "a missing size is null; the page says its blank");
assert.equal(bytesText(0), "0 B");
assert.equal(bytesText(1536), "1.5 KB", "1024 進位");
assert.equal(bytesText(2 * 1024 ** 3), "2.0 GB");
const jobView = await import("../ui/renderer/js/core/job_status_view.js");
assert.equal(jobView.int(null), "--");
assert.equal(jobView.compactCount(null), "--");
assert.equal(jobView.int(0), "0");

const { viewStateToMoomooProductFields } = await import("../ui/renderer/js/features/realtime/moomoo_view_adapter.js");
assert.equal(viewStateToMoomooProductFields({ summary: { current: 10, total_volume: null } }).volume, undefined, "no total, no volume");
assert.equal(viewStateToMoomooProductFields({ summary: { current: 10, total_volume: 0 } }).volume, 0);
console.log("renderer missing value not zero contract passed");
