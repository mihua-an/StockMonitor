// 設定 → 大單 (docs/decisions.md 大單門檻, user 12-04): the Taiwan stock large-order cutoff is money that grows with the
// day's reference price along a curve through points the user sets -- at a reference price, so many lots. Between two
// neighbouring points the amount follows a power of the price through both; past the first or last point the nearest
// segment goes on. Rust B draws the same curve (native/analysis_runtime/src/rules.rs curve_amount) and is the only
// classifier; the table here only previews the draft before it is saved. The rule lives in the settings_api domain
// `flow_rules`, active on save, written with expected_revision so a second window's change is a conflict, never
// overwritten. Only the Taiwan stock rule (source shioaji, market STK) is edited; the domain's other rules are saved
// as they are.

import { apiGet } from "../core/api.js";
import { morphInto } from "../core/dom_morph.js";
import { inFlight, runSingleFlight } from "../core/user_action.js";
import { $, escapeHtml } from "../core/utility.js";
import { setNote, showToast } from "../core/settings_ui.js";
import { saveVersionedSetting } from "../core/settings_write.js";

const PATH = "/api/config/flow_rules";
const WAN = 10000;
const LOT = 1000;
// The reference prices the preview shows: from a penny stock to a 萬元股.
export const PREVIEW_PRICES = [5, 10, 20, 30, 50, 70, 100, 200, 500, 1000, 2250, 5000, 10000];
// An attack's member is a print of at least this share of the cutoff (member_min_fraction).
export const MEMBER_CHOICES = [0.1, 0.2, 0.3, 0.4, 0.5, 0.6, 0.7, 0.8, 0.9, 1];

let generation = 0;
let config = null;   // GET /api/config/flow_rules

function recordFailure(operation, target, detail) {
  console.warn(`[settings/large order: ${operation} ${target}] failed`, detail);
}

function setMessage(text, isError = false) {
  setNote($("largeOrderMessage"), text, isError);
}

const isTaiwanStock = (rule) => rule?.match?.source === "shioaji" && rule?.match?.market === "STK";
const unitOf = (rule) => Number(rule?.unit_size) || LOT;

/** The Taiwan stock rule of a flow_rules revision's values, or null. */
export function taiwanRule(values) {
  return (Array.isArray(values?.rules) ? values.rules : []).find(isTaiwanStock) || null;
}

/** The editor's points from a rule: each a reference price (元) and the lots that are large there. A rule that is not
 *  a price curve gives two empty points to fill in. */
export function draftFromRule(rule) {
  const unit = unitOf(rule);
  const points = rule?.threshold_type === "amount_by_price" && Array.isArray(rule.price_points)
    ? rule.price_points.map((p) => ({ price: Number(p?.price), lots: Number(p?.amount) / (Number(p?.price) * unit) }))
    : [{ price: NaN, lots: NaN }, { price: NaN, lots: NaN }];
  return { points, member: Number(rule?.member_min_fraction ?? 0.5) };
}

/** The draft's points as Rust B reads them: {price, amount} by rising price. */
export function curvePoints(draft, unit = LOT) {
  return [...draft.points].sort((a, b) => a.price - b.price).map((p) => ({ price: p.price, amount: p.price * p.lots * unit }));
}

/** What keeps the draft from being a curve Rust B can draw (the same checks settings_api makes), "" when none. */
export function draftProblem(draft) {
  const positive = (value) => Number.isFinite(value) && value > 0;
  if (draft.points.length < 2) return "至少要兩個基準點";
  if (!draft.points.every((p) => positive(p.price) && positive(p.lots))) return "每個基準點的價格與張數都要大於 0";
  const points = curvePoints(draft);
  for (let i = 1; i < points.length; i += 1) {
    if (points[i].price === points[i - 1].price) return `兩個基準點的價格都是 ${points[i].price} 元`;
    if (points[i].amount < points[i - 1].amount) return `${points[i].price} 元的金額不能比 ${points[i - 1].price} 元的少`;
  }
  return "";
}

/** The cutoff (元) at a reference price on the curve through `points` ({price, amount} by rising price). */
export function curveAmount(points, price) {
  if (points.length < 2 || !(price > 0)) return null;
  const upper = points.findIndex((p, i) => i > 0 && price <= p.price);
  const i = upper === -1 ? points.length - 2 : upper - 1;
  const [a, b] = [points[i], points[i + 1]];
  const exponent = Math.log(b.amount / a.amount) / Math.log(b.price / a.price);
  const amount = a.amount * (price / a.price) ** exponent;
  return Number.isFinite(amount) && amount > 0 ? amount : null;
}

/** The cutoff (元) at a reference price on the draft's curve; null when the draft is not a curve. */
export function curveCutoff(draft, price) {
  return draftProblem(draft) ? null : curveAmount(curvePoints(draft), price);
}

const oneDecimal = (value) => (Math.round(value * 10) / 10).toLocaleString("zh-TW", { maximumFractionDigits: 1 });

/** The preview: per reference price, the cutoff in 萬 and in lots at that price. */
export function previewRows(draft, prices = PREVIEW_PRICES) {
  return prices.map((price) => {
    const cutoff = curveCutoff(draft, price);
    return { price, text: cutoff == null ? "—" : `${oneDecimal(cutoff / WAN)} 萬・${oneDecimal(cutoff / (price * LOT))} 張` };
  });
}

/** The domain's values with the Taiwan stock rule drawn from the draft; every other rule and field kept. */
export function valuesWithDraft(values, draft) {
  const rule = taiwanRule(values);
  const unit = unitOf(rule);
  const edited = {
    rule_id: rule?.rule_id || "tw-stock-large-amount-by-price",
    match: { source: "shioaji", market: "STK" },
    threshold_type: "amount_by_price",
    price_points: curvePoints(draft, unit),
    unit: rule?.unit || "lot",
    unit_size: unit,
    currency: "TWD",
    episode_gap_ms: rule?.episode_gap_ms ?? 1500,
    episode_max_ms: rule?.episode_max_ms ?? 3000,
    member_min_fraction: draft.member,
  };
  const rules = Array.isArray(values?.rules) ? values.rules : [];
  const kept = rules.map((r) => (isTaiwanStock(r) ? edited : r));
  return { ...(values || {}), rules: rule ? kept : [...kept, edited] };
}

const valueText = (value) => (Number.isFinite(value) ? String(Math.round(value * 100) / 100) : "");

/** One point's row: its price and lots are typed in; the money they make is shown beside them. */
function pointRow(point) {
  const row = document.createElement("div");
  row.className = "settings-item";
  row.dataset.point = "";
  // The money sits beside the label, where its changing width cannot push the inputs out of their columns.
  row.innerHTML = `<span class="settings-item-main"><b>基準點</b><span class="settings-item-value" data-point-amount></span></span>`
    + `<input class="settings-input is-short" data-point-price type="number" min="0" step="any" inputmode="decimal" aria-label="參考價" /><span class="settings-item-code">元</span>`
    + `<input class="settings-input is-short" data-point-lots type="number" min="0" step="any" inputmode="decimal" aria-label="張數" /><span class="settings-item-code">張</span>`
    + `<button class="btn is-compact" data-point-remove type="button">刪除</button>`;
  row.querySelector("[data-point-price]").value = valueText(point.price);
  row.querySelector("[data-point-lots]").value = valueText(point.lots);
  return row;
}

const pointRows = () => [...($("largeOrderPoints")?.querySelectorAll("[data-point]") || [])];

function draft() {
  const number = (input) => Number(String(input?.value ?? "").trim() || NaN);
  return { points: pointRows().map((row) => ({ price: number(row.querySelector("[data-point-price]")), lots: number(row.querySelector("[data-point-lots]")) })),
    member: Number($("largeOrderMember")?.value) };
}

const savedValues = () => config?.latest?.values || null;
function sameDraft(a, b) {
  const pa = curvePoints(a);
  const pb = curvePoints(b);
  return Math.abs(a.member - b.member) < 1e-9 && pa.length === pb.length
    && pa.every((p, i) => Math.abs(p.price - pb[i].price) < 1e-9 && Math.abs(p.amount - pb[i].amount) < 1e-3);
}

// 儲存's one writer: usable once the domain is read, while nothing is being saved, when the draft is a curve and
// differs from what is saved.
function update() {
  const current = draft();
  const problem = draftProblem(current);
  const button = $("largeOrderSaveBtn");
  if (button) button.disabled = !config || inFlight(button) || Boolean(problem) || sameDraft(current, draftFromRule(taiwanRule(savedValues())));
  const note = $("largeOrderMessage");
  if (problem) setMessage(problem, true);
  else if (note?.dataset.draftProblem === "1") setMessage("");
  if (note) note.dataset.draftProblem = problem ? "1" : "";
  pointRows().forEach((row, i) => {
    const { price, lots } = current.points[i];
    const text = price > 0 && lots > 0 ? `金額 ${oneDecimal(price * lots * LOT / WAN)} 萬` : "";
    const cell = row.querySelector("[data-point-amount]");
    if (cell && cell.textContent !== text) cell.textContent = text;
  });
  const host = $("largeOrderPreview");
  if (host) morphInto(host, previewRows(current).map((row) => `<div class="settings-item" data-morph-key="${row.price}">`
    + `<span class="settings-item-main"><b>${escapeHtml(row.price.toLocaleString("zh-TW"))} 元</b></span>`
    + `<span class="settings-item-number">${escapeHtml(row.text)}</span></div>`).join(""));
}

// The saved points, by rising price: after a read or a save, the rows are the saved curve.
function fill() {
  const values = draftFromRule(taiwanRule(savedValues()));
  const sorted = [...values.points].sort((a, b) => (a.price || 0) - (b.price || 0));
  $("largeOrderPoints")?.replaceChildren(...sorted.map(pointRow));
  const member = $("largeOrderMember");
  if (member) member.value = String(values.member);
  update();
}

async function load(gen) {
  const result = await apiGet(PATH);
  if (gen !== generation) return;
  config = result?.ok ? result : null;
  if (!config) {
    recordFailure("reading", `GET ${PATH}`, result?.error ?? result);
    setMessage(`讀取失敗：${result?.error || "設定服務沒有回應"}`, true);
  } else if (taiwanRule(savedValues())?.threshold_type !== "amount_by_price") {
    setMessage("目前的台股大單規則不是依參考價的金額曲線，填入基準點後儲存就會改用曲線", true);
  }
  fill();
}

async function save(gen) {
  const values = valuesWithDraft(savedValues(), draft());
  const outcome = await saveVersionedSetting({ path: PATH, expectedRevision: config?.pointer?.latest, values, label: "大單門檻", recordFailure });
  if (gen !== generation) return;
  if (outcome.ok) showToast("大單門檻已儲存並生效：之後的成交照新門檻判斷");
  else setMessage(outcome.text, true);
  await load(gen);
}

export function initLargeOrderSettings() {
  generation += 1;
  const gen = generation;
  const member = $("largeOrderMember");
  if (member && !member.options.length) member.replaceChildren(...MEMBER_CHOICES.map((value) => new Option(`門檻的 ${Math.round(value * 100)}%`, String(value))));
  member?.addEventListener("change", update);
  const points = $("largeOrderPoints");
  points?.addEventListener("input", update);
  points?.addEventListener("click", (event) => {
    const remove = event.target.closest?.("[data-point-remove]");
    if (!remove) return;
    remove.closest("[data-point]")?.remove();
    update();
  });
  $("largeOrderAddPointBtn")?.addEventListener("click", () => {
    const row = pointRow({ price: NaN, lots: NaN });
    points?.append(row);
    update();
    row.querySelector("[data-point-price]")?.focus();
  });
  const button = $("largeOrderSaveBtn");
  button?.addEventListener("click", () => {
    const clicked = generation;
    setMessage("");
    const flight = runSingleFlight(button, () => save(clicked));
    update();
    flight
      .catch((error) => {
        recordFailure("reloading after saving", "large order settings", error);
        if (clicked === generation) setMessage(`讀取失敗：${error?.message || error}`, true);
      })
      .then(() => { if (clicked === generation) update(); });
  });
  load(gen).catch((error) => {
    recordFailure("reading", "large order settings", error);
    if (gen === generation) setMessage(`讀取失敗：${error?.message || error}`, true);
  });
}

export function disposeLargeOrderSettings() {
  generation += 1;
}
