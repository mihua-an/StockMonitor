import assert from "node:assert/strict";

// 某一天「資料」的模型表現: a day the model trained on is answers it had seen, so it says so and gives no 命中率; a day it was
// live on and never saw shows what it did that day, whatever a later run used the day for.
globalThis.localStorage = { getItem: () => null, setItem() {} };
globalThis.window = { desktopAPI: {}, addEventListener() {}, dispatchEvent() {} };
globalThis.document = { documentElement: { style: {} }, addEventListener() {}, querySelectorAll: () => [], getElementById: () => null };
const { renderDayModels } = await import("../ui/renderer/js/features/data_center/days_view.js");

const model = { key: "3m_up", samples: 18644, positives: 900, called: 100, hits: 79 };
const cells = (html) => [...html.matchAll(/<td>([^<]*)<\/td>/g)].map((m) => m[1]);
const trained = renderDayModels({ use: "train", models: [model] });
assert.match(trained, /這天是訓練資料/);
assert.equal(cells(trained).at(-1), "--", "no 命中率 for a day it had the answers to");
const tested = renderDayModels({ use: "test", models: [model] });
assert.match(tested, /模型沒有看過這天/);
assert.match(cells(tested).at(-1), /79/);
const live = renderDayModels({ use: "train", models: [model], live: [{ ...model, called: 10, hits: 5 }] });
assert.match(live, /當天上線的模型在這天的實際表現/);
assert.match(cells(live).at(-1), /50/, "what the App showed that day, though a later run trained on it");
assert.equal(renderDayModels({ use: "train", models: [] }), "");
console.log("day models contract passed");
