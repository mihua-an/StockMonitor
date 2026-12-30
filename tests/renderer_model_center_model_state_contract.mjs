import assert from "node:assert/strict";

// 模型中心 tells a slot without a model from one whose records could not be read: a damaged or unreadable champions
// file, an unusable model or a missing run file used to look exactly like "no model yet".
const view = await import("../ui/renderer/js/pages/training/model_center_view.js");
const slot = (extra) => ({ horizon_minutes: 3, direction: "up", candidates: [], ...extra });

const live = (extra) => view.renderLiveCards([slot(extra)]);
assert.match(live({ model: null, champion_state: "NONE", champion_reason: "no champion" }), /mc-live-kind">無模型</);
assert.match(live({ model: "m1", kind: "lightgbm", champion_state: "OK", validation_auc: 0.71 }), /LightGBM/);
for (const [state, text] of [["CHAMPIONS_DAMAGED", "上線紀錄損毀"], ["CHAMPIONS_IO_ERROR", "上線紀錄讀取失敗"],
  ["MODEL_UNUSABLE", "模型無法使用"]]) {
  const html = live({ model: state === "MODEL_UNUSABLE" ? "m1" : null, champion_state: state, champion_reason: `why ${state}` });
  assert.match(html, new RegExp(`mc-live-kind mc-weak">${text}<`), html);
  assert.doesNotMatch(html, /無模型/, "a record that could not be read is not shown as no model");
}

// A slot whose winner did not go live and that had no model has none, with why -- not a damaged
// record. One that had a model keeps it, and says it is the previous one and why.
for (const [state, why] of [["TOO_FEW_DAYS", "驗證天數不足"], ["BELOW_BASELINE", "沒贏過常數基準"], ["BELOW_VOLATILITY", "沒贏過只看波動"]]) {
  const html = live({ model: null, champion_state: state, champion_reason: "why" });
  assert.match(html, new RegExp(`mc-live-kind">無模型 · ${why}<`), html);
}
const kept = live({ model: "m0", kind: "logistic", champion_state: "OK", kept: "BELOW_VOLATILITY", kept_reason: "run r: ..." });
assert.match(kept, /mc-live-kind">Logistic · <span>沿用上一個<\/span><\/div>/, kept);
assert.doesNotMatch(live({ model: "m1", kind: "lightgbm", champion_state: "OK", kept: null }), /沿用/);

const pair = (extra) => view.renderPairCards([slot(extra)]);
assert.match(pair({}), /mc-pair-note">尚未訓練</);
const baselines = [{ kind: "volatility", validation_log_loss: 0.71, mean_log_loss: 0.70512 }, { kind: "constant", validation_log_loss: 0.69812, mean_log_loss: 0.72 }];
assert.doesNotMatch(pair({ baselines }), /常數基準/, "no baseline row without candidates");
// The winner is the lowest mean of the judged days, not of the last one: both columns are shown, each with its best.
const candidates = [{ kind: "logistic", winner: false, validation_auc: 0.6, validation_log_loss: 0.69, mean_log_loss: 0.71 },
  { kind: "lightgbm", winner: true, validation_auc: 0.7, validation_log_loss: 0.72, mean_log_loss: 0.7 }];
const withBaselines = pair({ baselines, judged_days: { judged: 5, needed: 5 }, candidates });
assert.match(withBaselines, /<span>LogLoss<\/span><span>5 天平均<\/span>/);
assert.match(withBaselines, /LightGBM ★<\/span>\s*<span class="mc-best">0\.700<\/span>\s*<span class="">0\.7200<\/span>\s*<span class="mc-best">0\.7000<\/span>/, withBaselines);
assert.match(withBaselines, /只看波動<\/span><span>--<\/span><span>0\.7100<\/span><span>0\.7051<\/span>/, withBaselines);
assert.match(withBaselines, /常數基準<\/span><span>--<\/span><span>0\.6981<\/span><span>0\.7200<\/span>/, withBaselines);
assert.ok(withBaselines.indexOf("只看波動") > withBaselines.indexOf("LightGBM"), "the baselines come after the candidates");
assert.match(pair({ judged_days: { judged: 3, needed: 5 }, candidates }), /<span>平均（3\/5 天）<\/span>/);
// A winner that did not go live says so on its row, whether the slot kept a model or has none.
assert.match(pair({ candidates, kept: "BELOW_VOLATILITY", champion_state: "OK" }), /LightGBM 勝出 · 沒過關</);
assert.match(pair({ candidates, champion_state: "TOO_FEW_DAYS" }), /LightGBM 勝出 · 沒過關</);
assert.match(pair({ candidates, kept: null, champion_state: "OK" }), /LightGBM 勝出</);
// A run from before the rule has no mean: nothing is marked best, nothing is invented.
const before = pair({ judged_days: null, candidates: candidates.map(({ mean_log_loss, ...c }) => c) });
assert.match(before, /<span class="">--<\/span><\/div>/, before);
for (const [kind, text] of [["RUN_MISSING", "訓練紀錄不存在"], ["RUN_DAMAGED", "訓練紀錄損毀"], ["RUN_IO_ERROR", "訓練紀錄讀取失敗"]]) {
  const html = pair({ candidates_error: { kind, detail: "d" } });
  assert.match(html, new RegExp(`mc-pair-note mc-weak">${text}<`), html);
  assert.doesNotMatch(html, /尚未訓練/);
}

// The run's slots go live in one step after the last one trained.
assert.equal(view.logStepText({ step: "promote" }), "各時段勝出的模型 → 過關的一起上線");
assert.equal(view.logStepCard("promote"), 2);
assert.equal(view.logStepText({ step: "train 3m_up volatility", detail: { fit: [3, 300] } }).replace(/^.*? 訓練集/, "訓練集"), "訓練集 → 只看波動 模型（3/300）");
assert.match(view.logStepText({ step: "train 3m_up logistic 2026-12-18" }), /補算 12\/18 的驗證 → Logistic 模型$/);
console.log("renderer model center model state contract passed");
