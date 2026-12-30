// 當沖's 抱著 and 停損: the one other way of leaving a trade that its pages try -- which way, and how many Tick or minutes
// (service/account/daytrade_holding.py) -- with what it is set on and its words.
import { minutesText } from "./account_format.js";
import { pageState } from "./account_state.js";
import { act, headHtml, panelHtml, scrolledHtml, segmentsHtml } from "./page_markup.js";
import { columnsHtml } from "./review_charts.js";
import { axisMoney, hundredthsText, moreOf, stepperHtml } from "./review_parts.js";

const state = pageState.daytrade;
const WAYS = { stop: "賠幾 Tick", percent: "賠幾 %", notyet: "到時還沒賺過", losing: "到時還在賠", take: "停利", trail: "高點跌回", back: "跌回進場價", under: "連續賠", any: "時間到", longer: "賺錢多抱" };
const SAID = {
  stop: (value) => `第 ${value} 個 Tick 變賣一，就賣在買一`, percent: (value) => `賠到投入金額的 ${hundredthsText(value)} 就出場`, notyet: (value) => `抱到 ${minutesText(value)} 還沒賺過，就出場`, take: (value) => `賺到 ${value} Tick 就出場`, trail: (value) => `賺到 ${value} Tick 後，從最高點跌回 ${value} Tick 就出場`, back: (value) => `賺到 ${value} Tick 後，回到進場價就出場`,
  losing: (value) => `抱到 ${minutesText(value)} 還在賠，就出場`, under: (value) => `連續賠 ${minutesText(value)} 沒回來，就出場`, any: (value) => `抱到 ${minutesText(value)} 就出場`,
  longer: (value) => (value === null ? "賺錢的單抱到收盤" : `賺錢的單多抱 ${minutesText(value)}`),
};
/** The same over a bar, where there is room for a few words. */
const SHORT = {
  stop: (value) => `停損 ${value} Tick`, percent: (value) => `停損 ${hundredthsText(value)}`, notyet: (value) => `${minutesText(value)}沒賺過`, losing: (value) => `${minutesText(value)}還在賠`, take: (value) => `停利 ${value} Tick`, trail: (value) => `高點跌回 ${value} Tick`,
  back: (value) => `賺 ${value} Tick 跌回進場價`, under: (value) => `連賠 ${minutesText(value)}`, any: (value) => `抱 ${minutesText(value)}`, longer: (value) => (value === null ? "抱到收盤" : `多抱 ${minutesText(value)}`),
};
const BARS = { stop: "停損幾 Tick", percent: "賠到投入的幾 %", notyet: "抱多久", take: "賺到幾 Tick 就出場", trail: "先賺到，再從最高點跌回幾 Tick", back: "先賺到幾 Tick，再跌回進場價", losing: "抱多久", under: "連續賠多久", any: "抱多久", longer: "多抱多久" };
const TICK_WAYS = new Set(["stop", "take", "trail", "back"]);
export const inTicks = (way) => TICK_WAYS.has(way);
/** The values of `percent` (daytrade_holding.py PERCENTS). */
const PERCENTS = Array.from({ length: 19 }, (_, index) => 50 + index * 25);
const atText = (way, value) => (value === null ? "收盤" : way === "percent" ? hundredthsText(value) : inTicks(way) ? String(value) : minutesText(value));

export const sayWay = (way, value) => SAID[way](value);
export const shortWay = (way, value) => SHORT[way](value);

/** The values the chosen way can take. `steps`: the minutes, the last of them the close: only a winner held on goes there. */
export const valuesOf = (steps) => (inTicks(state.way) ? Array.from({ length: 30 }, (_, index) => index + 1) : state.way === "percent" ? PERCENTS : state.way === "longer" ? steps : steps.slice(0, -1));
/** Which of `values` is chosen. */
export const chosenAt = (values) => (inTicks(state.way) ? state[state.way] - 1 : state.way === "percent" ? PERCENTS.indexOf(state.percent) : Math.min(state.hold, values.length - 1));

/** The chosen way as 調整試算 takes it, for the sides it is of; null for what is no change there. */
export function planOf(value, sides = ["long", "short"]) {
  const { way } = state;
  if (way === "longer") return value === null ? null : { on: sides.map((side) => `longer_${side}`), ...Object.fromEntries(sides.map((side) => [`longer_${side}`, value])) };
  return inTicks(way) || way === "percent" ? { on: [way], [way]: value } : { on: ["cut"], cut: value, cut_way: way };
}

export const sliderHtml = (name, label, text, value, min, max) => `<label class="account-slider"><span>${label}</span><b>${text}</b><input type="range" min="${min}" max="${max}" step="1" value="${value}" data-account-input="${name}" aria-label="${label}"></label>`;
const ticksHtml = (way, label) => `<div class="account-setting"><span>${label}</span>${stepperHtml(label, state[way], [1, 30], (next) => act(way, next))}</div>`;
export const stopTicksHtml = (label) => panelHtml(ticksHtml("stop", label));

/** `ways`: those offered. */
export function leavingHtml(steps, ways = Object.keys(WAYS), title = "換一種出場") {
  const { way } = state, values = valuesOf(steps), at = chosenAt(values);
  const bar = inTicks(way) ? ticksHtml(way, BARS[way]) : sliderHtml(way === "percent" ? "percent" : "hold", BARS[way], atText(way, values[at]), at, 0, values.length - 1);
  return panelHtml(`${headHtml(title, scrolledHtml(segmentsHtml("way", ways.map((key) => [key, WAYS[key]]), way)))}${bar}`);
}

/** A value under its bar: without its unit, but for a percent. */
export const barText = (way, value) => (value === null ? "收盤" : way === "percent" ? hundredthsText(value) : String(value));
/** The click that chooses a value of the way. */
export const valueAct = (way, value, index) => act(inTicks(way) ? way : way === "percent" ? "percent" : "hold", inTicks(way) ? value : index);

/** The chosen way at every value: `change(index)` beyond what was made, `tips(index)` its further words. A bar chooses its value. */
export function everyValueHtml(steps, change, tips, { width, height }) {
  const { way } = state, values = valuesOf(steps), at = chosenAt(values);
  return columnsHtml(values.map((value, index) => ({ key: index, label: barText(way, value), value: change(index), on: index === at, faded: index !== at,
    action: valueAct(way, value, index), tips: [shortWay(way, value), `比實際 ${moreOf(change(index))}`, ...tips(index)] })), { width, height, text: axisMoney, everyLabel: inTicks(way) ? 5 : width > 500 ? 2 : 4 });
}

/** Another value of `key`: a pick of the trades the old one touched is no longer one of them. */
function choose(key, value) {
  state[key] = value;
  if (state.pick.startsWith("cut-")) state.pick = "";
}

export const leavingActions = {
  way(value) { choose("way", value); },
  hold(value) { choose("hold", Number(value)); },
  /** By its place among them, as `hold`. */
  percent(value) { choose("percent", PERCENTS[Number(value)]); },
  take(value) { choose("take", Number(value)); },
  trail(value) { choose("trail", Number(value)); },
  back(value) { choose("back", Number(value)); },
};
