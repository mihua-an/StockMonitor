// The finished round: every stock traded in one row, the picked one with its day's line, its trips, and -- when the user
// really traded it that day -- the trips really made and what those entries would have made by rule. Below, the record of
// the rounds practised, a book of its own.
import { morphInto } from "../../core/dom_morph.js";
import { segmentedHtml, syncAllSegmented } from "../../core/settings_ui.js";
import { escapeHtml } from "../../core/utility.js";
import { clockOf } from "./engine/units.js";

const STOPS = [[0, "不設"], [3, "3 檔"], [5, "5 檔"], [10, "10 檔"]], TAKES = [[0, "不設"], [5, "5 檔"], [10, "10 檔"], [20, "20 檔"]];
const ROUNDS_SHOWN = 12;
const sum = (trips) => trips.reduce((total, trip) => total + trip.profit, 0), roundTotal = (round) => round.stocks.reduce((total, stock) => total + stock.mine, 0);
const amount = (value) => `${value > 0 ? "+" : value < 0 ? "−" : ""}${Math.abs(Math.round(value)).toLocaleString("en-US")}`;
const tone = (value) => (value > 0 ? "price-up" : value < 0 ? "price-down" : "");
const lots = (shares) => (shares % 1000 ? `${shares.toLocaleString("en-US")} 股` : `${shares / 1000} 張`);
const money = (value) => `<span class="simulator-money ${tone(value)}">${amount(value)}</span>`;
const tile = (label, value, cls = "") => `<div class="settings-tile"><div class="settings-tile-label">${label}</div><div class="settings-tile-value is-mid ${cls}">${value}</div></div>`;
const price = (value) => Number(value.toFixed(2));

const W = 520, H = 150, PAD = 14;
/** The day's line with each trip on it; a buy points up and a sell down, not told by colour alone. */
function chartHtml({ closes, reference }, trips, { open, close: last }) {
  const prices = [...closes.map(([, close]) => close), ...trips.flatMap((trip) => [trip.entry, trip.exit]), reference].filter(Boolean), low = Math.min(...prices), high = Math.max(...prices);
  const x = (minute) => ((Math.min(minute, last) - open) / (last - open)) * W, y = (value) => PAD + ((high - value) / (high - low || 1)) * (H - PAD * 2), at = (ms) => x(ms / 60000);
  const mark = (ms, value, side) => { const up = side > 0 ? 1 : -1, cy = y(value) + 9 * up; return `<path class="simulator-mark ${side > 0 ? "buy" : "sell"}" d="M${at(ms).toFixed(1)} ${(cy - 6 * up).toFixed(1)}l5 ${9 * up}h-10z"></path>`; };
  const path = closes.map(([minute, close], i) => `${i ? "L" : "M"}${x(minute).toFixed(1)} ${y(close).toFixed(1)}`).join("");
  return `<svg class="simulator-chart" viewBox="0 0 ${W} ${H}" role="img" aria-label="當天走勢與進出">${reference ? `<line class="simulator-reference" x1="0" x2="${W}" y1="${y(reference).toFixed(1)}" y2="${y(reference).toFixed(1)}"/>` : ""}<path class="simulator-line" d="${path}"/>${trips.map((trip) => `<line class="simulator-trip ${tone(trip.profit)}" x1="${at(trip.inAt).toFixed(1)}" y1="${y(trip.entry).toFixed(1)}" x2="${at(trip.outAt).toFixed(1)}" y2="${y(trip.exit).toFixed(1)}"/>${mark(trip.inAt, trip.entry, trip.side)}${mark(trip.outAt, trip.exit, -trip.side)}`).join("")}</svg>`;
}

const tripHtml = (trip) => `<div class="settings-item simulator-row"><span class="settings-badge ${trip.side > 0 ? "is-buy" : "is-sell"}">${trip.side > 0 ? "多" : "空"}</span><div class="settings-item-main simulator-trip-main"><b>${lots(trip.qty)}</b><span class="settings-item-number">${clockOf(trip.inAt).slice(0, 5)} ${price(trip.entry)} → ${clockOf(trip.outAt).slice(0, 5)} ${price(trip.exit)}</span></div>${trip.why ? `<span class="settings-badge">${trip.why}</span>` : ""}${money(trip.profit)}</div>`;

function cardHtml(stock, title, trips, hours, rule = null) {
  const total = sum(trips), worst = Math.min(0, ...trips.map((trip) => trip.profit));
  const choice = (name, options, picked) => `<span>${name === "stop" ? "停損" : "停利"}</span>${segmentedHtml(options, picked, (value) => `data-value="${value}"`, { group: `data-choice="${name}"` })}`;
  return `<div><section class="simulator-card settings-group"><div class="simulator-card-head"><span>${title}</span>${rule ? '<span class="settings-badge">示意規則</span>' : ""}</div><div class="simulator-total ${tone(total)}">${amount(total)}</div>
    <div class="settings-tiles simulator-three is-compact">${tile("幾趟", trips.length)}${tile("賺的", `${trips.filter((trip) => trip.profit > 0).length} 趟`)}${tile("最大一筆虧", worst ? amount(worst) : "--", tone(worst))}</div>${chartHtml(stock, trips, hours)}
    ${rule ? `<div class="simulator-rule">${choice("stop", STOPS, rule.stop)}${choice("take", TAKES, rule.take)}</div>` : ""}<div>${trips.map(tripHtml).join("")}</div></section></div>`;
}

function recordHtml(rounds, error) {
  if (error) return `<h3 class="settings-group-title">練習紀錄</h3><div class="settings-group"><div class="settings-item"><div class="settings-item-main">這一輪沒有存進練習紀錄：${escapeHtml(error)}</div></div></div>`;
  if (!rounds.length) return "";
  const total = rounds.reduce((all, round) => all + roundTotal(round), 0);
  return `<h3 class="settings-group-title">練習紀錄</h3><div class="settings-tiles simulator-three simulator-tiles">${tile("練了幾輪", rounds.length)}${tile("賺錢的", `${rounds.filter((round) => roundTotal(round) > 0).length} 輪`)}${tile("合計", amount(total), tone(total))}</div>
    <div class="settings-group simulator-record">${rounds.slice(0, ROUNDS_SHOWN).map((round) => `<div class="settings-item simulator-row"><div class="settings-item-main"><b>${round.stocks.map((stock) => `${stock.code} ${escapeHtml(stock.name)}`).join("、")}</b></div><span class="settings-item-number">${round.stocks.reduce((all, stock) => all + stock.count, 0)} 趟</span>${money(roundTotal(round))}</div>`).join("")}</div>`;
}

function stockRowHtml(stock, picked) {
  const mine = sum(stock.mine), before = sum(stock.actual);
  return `<div class="settings-item simulator-row is-clickable${picked ? " is-selected" : ""}" data-stock="${stock.code}"><div class="settings-item-main"><b>${stock.code} ${escapeHtml(stock.name)}</b><span class="settings-item-number">${stock.mine.length} 趟</span></div>${money(mine)}${stock.actual.length ? `<span class="settings-item-number">當時</span>${money(before)}<span class="settings-item-number">差</span>${money(mine - before)}` : ""}</div>`;
}

/** `result`: { stocks, hours, rounds, error } of the engine; `byRule(code, { stop, take })` its answer for the really made entries. */
export function renderResult(container, { stocks, hours, rounds, error = "" }, { byRule, again, another }) {
  const mine = stocks.flatMap((stock) => stock.mine), rule = { stop: 5, take: 0 };
  let shown = stocks[0], ruled = [], asked = 0;
  const draw = () => {
    morphInto(container, `<div class="simulator-ended"><div class="settings-page-head"><h1 class="settings-page-title is-inline">這次的結果</h1><div class="settings-page-head-actions"><button class="btn is-compact" type="button" data-go="again">同一天再做一次</button><button class="btn is-compact primary" type="button" data-go="another">換一天</button></div></div>
      <div class="simulator-day"><div class="settings-tiles simulator-three simulator-tiles">${tile("合計", amount(sum(mine)), tone(sum(mine)))}${tile("做了幾檔", `${stocks.length} 檔`)}${tile("賺的", `${mine.filter((trip) => trip.profit > 0).length}／${mine.length} 趟`)}</div>
        <div class="settings-group">${stocks.map((stock) => stockRowHtml(stock, stock === shown)).join("") || '<div class="settings-item"><div class="settings-item-main">委託都沒有成交</div></div>'}</div></div>
      <div class="simulator-result">${shown ? cardHtml(shown, `${shown.code} ${escapeHtml(shown.name)}`, shown.mine, hours) + (shown.actual.length ? cardHtml(shown, "當時的", shown.actual, hours) + cardHtml(shown, "當時的進場，照規則出場", ruled, hours, rule) : "") : ""}</div>
      <div class="simulator-day">${recordHtml(rounds, error)}</div></div>`);
    syncAllSegmented(container.querySelectorAll(".settings-seg"));
  };
  const recount = async () => {
    const turn = ++asked;
    if (shown?.actual.length) { const trips = await byRule(shown.code, rule); if (turn !== asked) return; ruled = trips; }
    draw();
  };
  const redraw = () => recount().catch((problem) => console.error("[trade simulator] counting the trips by rule failed", problem));
  container.addEventListener("click", (event) => {
    const go = event.target.closest("[data-go]")?.dataset.go, row = event.target.closest("[data-stock]"), choice = event.target.closest("[data-value]");
    if (go) { (go === "again" ? again : another)(); return; }
    if (row) shown = stocks.find((stock) => stock.code === row.dataset.stock); else if (choice) rule[choice.closest("[data-choice]").dataset.choice] = Number(choice.dataset.value); else return;
    redraw();
  });
  container.replaceChildren();
  redraw();
}
