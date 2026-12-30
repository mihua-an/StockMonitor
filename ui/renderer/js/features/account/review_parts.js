// What every page of 當沖 is drawn with: the one choice of trades they all count (days, side, the ones left out), the
// rows that pick their trades, the tiles its figures stand in, and the button that takes a group to 調整試算. The pages show
// figures and how many trades each is of; they never say what to make of them: that differs with who reads them.
import { escapeHtml } from "../../core/utility.js";
import { MISSING, dayText, minutesText, money, percentText, price, profit, ratioText, returnRate } from "./account_format.js";
import { account, pageState } from "./account_state.js";
import { act, headHtml, linkHtml, pairEnds, pairKey, panelHtml, segmentsHtml, setFilterInput, setSpan, spanFilterHtml, spanParams } from "./page_markup.js";
import { tip } from "./review_charts.js";
import { isShortDirection } from "./trade_semantics.js";

const state = pageState.daytrade;

export const toggled = (list, item) => (list.includes(item) ? list.filter((other) => other !== item) : [...list, item]);

// ---- the trades counted

/** What names them to the ledger, on every read of the page. */
export const countedParams = () => ({ market: account.market, ...spanParams(state.span), scope: state.scope === "all" ? "" : state.scope, without: state.without.join(",") });

/** 滑價: how many Tick worse every tried fill is taken to be, and a real stop may be filled and still be kept to. */
export const slipHtml = () => `<span class="account-slip">滑價 Tick${segmentsHtml("slip", [["0", "照實際"], ["1", "+1"], ["2", "+2"], ["3", "+3"]], state.slip)}</span>`;
/** What a read that 滑價 counts in is asked with. */
export const slipParams = () => ({ slip: state.slip === "0" ? "" : state.slip });

/** `tried`: whether the page tries other ways of trading. */
export function countedHtml(tried) {
  return `<div class="account-filter" data-morph-key="filter">${spanFilterHtml(state.span)}${segmentsHtml("scope", [["all", "多空"], ["long", "多單"], ["short", "空單"]], state.scope)}${tried ? slipHtml() : ""}</div>`;
}

/** The pairs left out of every figure, each to be counted again. */
export function withoutHtml(pairs) {
  if (!pairs.length) return "";
  const chips = pairs.map((pair) => `<button type="button" class="account-chip is-on" ${act("without", pairKey(pair))}>${dayText(pair.realized_date)} ${escapeHtml(pair.name)} ${profit(pair.profit)} ✕</button>`).join("");
  return panelHtml(`${headHtml(`不算的交易　${pairs.length} 筆`, linkHtml("全部算回來", "withAll"))}<div class="account-plan-parts">${chips}</div>`);
}

export const countedActions = {
  span(value) { setSpan(state.span, value); },
  scope(value) { Object.assign(state, { scope: value, pick: "", rowGroup: "", spreadPick: null }); },
  slip(value) { state.slip = value; },
  without(key) { state.without = toggled(state.without, key); },
  /** Several pairs left out at once (their keys: written on the button). */
  withoutAll(keys) { state.without = [...new Set([...state.without, ...keys.split(",").filter(Boolean)])]; },
  withAll() { state.without = []; },
};
export const countedDay = (name, value) => setFilterInput(state.span, name, value);

// ---- rows that pick their trades: each row's label and pair ids, collected while the page is written

let found = new Map();
export const forgetPicks = () => { found = new Map(); };
export const picked = () => found.get(state.pick);
export const pick = (key, label, ids) => { found.set(key, { label, ids }); return act("pick", key); };
export const isPicked = (key) => (state.pick === key ? " is-on" : "");

// ---- words

/** An amount in a chart's words, where there is no colour to say which way it went. */
export const wordsOf = (value) => `${value > 0 ? "賺 " : value < 0 ? "賠 " : ""}${money(value)}`;
/** The same of what another way would make beyond what was made. */
export const moreOf = (value) => `${value > 0 ? "多 " : value < 0 ? "少 " : ""}${money(value)}`;
/** Hundredths of a percent, as the ledger names a stop by the money put in. */
export const hundredthsText = (value) => `${value / 100}%`;
export const axisMoney = (value) => (Math.abs(value) >= 10000 ? `${Number((value / 10000).toFixed(1))} 萬` : `${value < 0 ? "-" : ""}${money(value)}`);
export const sideOf = (direction) => (isShortDirection(direction) ? "空單" : "多單");
export const inner = (width) => width - 32;
/** A panel of a row of two, which stay beside each other on a narrow window too. */
export const half = (width) => Math.floor((width - 14) / 2) - 32;

export function pairTips(pair) {
  const [entry, exit] = pairEnds(pair);
  return [`${pair.realized_date}　${pair.code} ${pair.name}　${sideOf(pair.direction)}`, `${entry.time} ${price(entry.price)} → ${exit.time} ${price(exit.price)}`, `抱 ${minutesText(pair.hold_period)}　${wordsOf(pair.profit)}（${percentText(pair.roi, 2)}）`];
}

/** How a trade set off (service/account/daytrade_course.py FIRST). */
export const FIRST_LABELS = { up: "先往賺", brief: "短暫賺過才走錯", bit: "先對一點才走錯", straight: "直接走錯" };
export const waitText = (minutes) => (minutes === null ? MISSING : minutes < 10 ? minutesText(Number(minutes.toFixed(2))) : minutesText(Math.round(minutes)));
/** What a filled area's colours stand for: [tone, label, strength]; a line that is of neither side ("") is white. */
export const shareKeyHtml = (items) => `<span class="account-key">${items.map(([tone, label, strength = 88]) => (tone ? `<i class="is-share ${tone}" style="--account-share:${strength}%"></i>${label}` : `<i class="is-big"></i>${label}`)).join("")}</span>`;

// ---- a number set one at a time

/** − value ＋: `label` says what it counts. `step(next)`: the action that sets `next`. */
export function stepperHtml(label, value, [least, most], step) {
  const button = (next, sign, said) => `<button type="button" aria-label="${label}${said}" ${next < least || next > most ? "disabled" : step(next)}>${sign}</button>`;
  return `<span class="account-stepper" role="group" aria-label="${label}">${button(value - 1, "−", "減一")}<b>${value}</b>${button(value + 1, "＋", "加一")}</span>`;
}

// ---- figures

/** Figures as tiles: [label, value html, how many trades it is of (left out: it says so itself)]. Their number says how many stand beside each other, so that no row is left half empty. */
export const tilesHtml = (items) => `<span class="account-tiles is-${items.length}"><span>${items.map(([label, value, count]) => `<span class="account-tile"><span>${label}</span><b>${value}</b>${count === undefined ? "" : `<i>${count} 筆</i>`}</span>`).join("")}</span></span>`;
/** An opened trade's figures in groups under each other, in the same columns: [name, cells]; a cell: [label, value html, {under, long}], null where there is nothing to say. */
export const sheetHtml = (groups) => `<div class="account-sheet">${groups.map(([name, cells]) => [name, cells.filter(Boolean)]).filter(([, cells]) => cells.length).map(([name, cells]) => `<div class="account-sheet-group" data-morph-key="sheet:${name}"><span>${name}</span><div>${cells
  .map(([label, value, { under = "", long = false } = {}]) => `<span class="account-sheet-item${long ? " is-long" : ""}"><span>${label}</span><b>${value}</b>${under ? `<i>${under}</i>` : ""}</span>`).join("")}</div></div>`).join("")}</div>`;
/** What the reader has to know of how the figures were made. */
export const noteHtml = (text) => `<div class="account-note">${text}</div>`;
/** Said only of trades without their day's prints: what came first inside a minute is not known of them. */
export const triedHtml = ({ covered, by_print: exact }) => (covered > exact ? noteHtml(`沒成交明細：${covered - exact} 筆用 1 分 K`) : "");

// ---- to 調整試算

/** `change`: what it sets of the plan, `on` the habits it switches on. */
export const tryHtml = (change, label = "拿去試算") => `<button class="settings-row-btn" type="button" ${act("tryPlan", JSON.stringify(change))}>${label}</button>`;

// ---- two sides of a habit beside each other (service/account/daytrade_habits.py)

const VALUES = { minutes: (value) => minutesText(value === null ? null : Math.round(value)), percent: percentText, rate: returnRate, money: profit, times: (value) => (value === null ? MISSING : `${ratioText(value)} 倍`) };

export function relationsHtml(relations, keys) {
  const items = keys.map((key) => relations.find((relation) => relation.key === key)).map(({ key, title, figures, label, pair_ids: ids }) =>
    `<button type="button" class="account-relation${isPicked(`why:${key}`)}" data-morph-key="why:${key}" ${ids.length ? pick(`why:${key}`, label, ids) : "disabled"}><span class="account-relation-head"><b>${title}</b></span>
    ${tilesHtml(figures.map((figure) => [figure.label, VALUES[figure.kind](figure.value), figure.count]))}</button>`);
  return panelHtml(`${headHtml("兩邊放在一起看")}<div class="account-row">${items.join("")}</div>`);
}

// ---- one trait of the trades (service/account/daytrade_markets.py), the winners' share over the losers'

/** `click(value)`: what choosing a value does; `chosen(value)`: whether it is. */
export function traitHtml({ key, label, values }, click, chosen, tail = "") {
  const rows = values.map((value) => {
    const on = chosen(value), bar = (name, share) => `<i class="${name}" style="width:${Math.round((share || 0) * 100)}%"></i>`;
    return `<button type="button" class="account-trait${on ? " is-on" : ""}" aria-pressed="${on}" data-morph-key="trait:${key}:${value.key}" ${value.count || on ? click(value) : "disabled"} ${tip(`${label}：${value.label}`, `${value.count} 筆　${value.days} 天　勝率 ${percentText(value.win_rate)}`, `占賺錢單 ${percentText(value.won_share, 0)}　占賠錢單 ${percentText(value.lost_share, 0)}`, value.count ? `平均 ${wordsOf(value.average)}` : "")}>
      <span>${value.label}</span><span class="account-trait-bars">${bar("is-up", value.won_share)}${bar("is-down", value.lost_share)}</span><span>${value.count} 筆</span><span>${value.count ? `勝 ${percentText(value.win_rate, 0)}` : ""}</span><b>${profit(value.profit)}</b></button>`;
  }).join("");
  return panelHtml(`${headHtml(label, tail)}${rows}`);
}
export const TRAIT_KEY = '<span class="account-key"><i class="is-up"></i>賺錢的單<i class="is-down"></i>賠錢的單</span>';
/** A trait whose values pick their trades: `ids(value)`. */
export const pickedTraitHtml = (trait, tail) => traitHtml(trait, (value) => pick(`trait:${trait.key}:${value.key}`, `${trait.label}：${value.label}`, value.pair_ids), (value) => state.pick === `trait:${trait.key}:${value.key}`, tail);
