// 當沖's trades: a row of any of its lists opens to the trade right there -- what it stood at every minute, its figures in
// groups, its day with where the stop was, what the market did meanwhile, and where all of it was read from. It is the same
// from every list. Reading a trade never leaves the page; its button goes to 配對明細.
import { ACCOUNT_PAIR_LIST_COLUMNS } from "../../core/column_schemas.js";
import { escapeHtml } from "../../core/utility.js";
import { dayText, minutesText, money, price, profit, qtyText, returnRate } from "./account_format.js";
import { account, createPageRecords, pageState } from "./account_state.js";
import { minutesHtml } from "./course_charts.js";
import { ledgerRead } from "./ledger_reads.js";
import { act, cellsHtml, headHtml, pairCells, pairEnds, pairKey, pairKindHtml, pendingHtml, stockHtml, tableHtml, toPairAttrs } from "./page_markup.js";
import { STOP_ROOM, dayChartHtml } from "./pair_story.js";
import { clockText, minuteLinesHtml, momentText } from "./review_charts.js";
import { FIRST_LABELS, axisMoney, noteHtml, shareKeyHtml, sheetHtml, waitText } from "./review_parts.js";
import { isShortDirection } from "./trade_semantics.js";

const state = pageState.daytrade;
const OUTCOME_TEXT = { wrong: "還是錯", right: "是對的" };
/** The paddings between the page's width and a list's opened trade: the panel's and the detail's (account.css). */
const AROUND = 64;

export const reviewRecords = createPageRecords("daytrade");

/** Where a day's prints or bars came from (trade_day_bars.py's sources). */
const SOURCES = { market_runtime: "App 錄的", shioaji: "永豐", kbar_store: "K 線庫" };

function stopCells(why) {
  if (why.stop_minute === null) return [["停損", why.discipline === "kept" ? "出場時碰到" : "沒碰到"]];
  return [["停損出在", price(why.stop_fill), { under: momentText(why.stop_minute) }], ["之後又抱", minutesText(Math.round(why.held_past))]];
}

/** The figures of an opened trade; `why`: a losing one's stop and the market against it; `more`: groups of the list it is opened from. */
function groupsOf(pair, { course, moved, industry }, why, more) {
  const [entry, exit] = pairEnds(pair), short = isShortDirection(pair.direction), at = (minute) => (minute === null ? null : `第 ${waitText(minute)}`);
  const when = (label, value) => (value === null ? null : [label, value]);
  const deal = [["方向", short ? "放空" : "做多"], [short ? "進場（賣）" : "進場（買）", price(entry.price), { under: entry.time }], [short ? "出場（買回）" : "出場（賣）", price(exit.price), { under: exit.time }],
    pair.hold_period === null ? null : ["抱", minutesText(pair.hold_period)], ...(course ? [["最好", profit(course.best)], ["最差", profit(course.worst)]] : []), ["報酬率", returnRate(pair.roi)]];
  const way = course ? [["一進場", FIRST_LABELS[course.first]], when("出方向", at(course.first_at)), when("變錯", at(course.wrong_at)), when("賠後賺錢", at(course.back)), when("撐", course.stay === null ? null : waitText(course.stay)),
    when("又下去", at(course.fell)), [pair.profit > 0 ? "之後一路賺" : "之後一路賠", at(course.settled)]] : [];
  const then = [["大盤", moved.market], ["產業", moved.industry, { under: escapeHtml(industry) }], ["個股", moved.stock]].map(([label, value, rest]) => (value === null ? null : [label, returnRate(value), rest]));
  return [["交易", deal], ["過程", way], ["進場時", then], ...(why ? [["停損", [...stopCells(why), [`收盤${OUTCOME_TEXT[why.outcome]}`, price(why.close)], ["抱著時大盤", returnRate(why.market_moved)], ["抱著時產業", returnRate(why.industry_moved)]]]] : []), ...more];
}

/** The ledger's rows and the day it was read from, once asked for. */
function sourcesHtml(pair, origin) {
  const dayOf = (stamp) => [stamp.slice(0, 10), { under: stamp.slice(11, 16) }];
  const groups = [["帳本", [["編號", pair.id], ["買單", escapeHtml(pair.buy_trade_id), { long: true }], ["賣單", escapeHtml(pair.sell_trade_id), { long: true }]]],
    ["金額", [["股數", qtyText(pair.qty)], ["買進", money(pair.buy_amount)], ["賣出", money(pair.sell_amount)], ["買手續費", money(pair.buy_fee)], ["賣手續費", money(pair.sell_fee)], ["交易稅", money(pair.tax)]]],
    ["行情", origin ? [["成交", origin.prints === null ? "1 分 K" : `${qtyText(origin.prints)} 筆`], ["來自", SOURCES[origin.source] || escapeHtml(origin.source)], ["存檔", ...dayOf(origin.stored_at)], ["買賣價差", origin.source === "market_runtime" && origin.prints !== null ? "當時五檔" : "1 Tick 估"]] : []]];
  return `<div class="account-sources" data-morph-key="sources"><button type="button" class="account-link" aria-expanded="${state.sources}" ${act("sources")}>${state.sources ? "▾" : "▸"} 資料來源</button>${state.sources ? sheetHtml(groups) : ""}</div>`;
}

export const tradeActions = {
  sources() { state.sources = !state.sources; },
};

/** What it would have made if left at each minute, and where it turned. */
function minutesPart(pair, course, width) {
  const turns = [[course.first_at, course.first === "up" ? "往賺" : FIRST_LABELS[course.first]], [course.wrong_at, "變錯"], [course.back, "賺錢"], [course.fell, "又下去"]].filter(([minute]) => minute !== null);
  return `<div class="account-course">${headHtml("進場後每一分鐘，當時出場的賺賠", shareKeyHtml([["is-up", "賺"], ["is-flat", "沒方向", 62], ["is-down", "賠"]]))}
    ${minutesHtml(course, { width, height: 250, text: axisMoney, opened: pair.entry_minute, turns })}</div>`;
}

/** Each minute against the last one at or before `from`. */
function rebased(points, from) {
  const base = (points.findLast(([minute]) => minute <= from) || points[0])[1];
  return points.map(([minute, value]) => [minute, value / base - 1]);
}

/** `pair` through its day. A losing pair has its `why` (the ledger's losses.trades): the stop of `ticks` and the market against it.
 * `counted`: it can be left out of the figures it stands in; `more`: the figures its list has to add, as sheetHtml's groups. */
export function tradeDayHtml(pair, why, ticks, width, { counted = true, more = [] } = {}) {
  const [entry, exit] = pairEnds(pair), head = headHtml(`<span class="account-title">${stockHtml(pair)}</span>　${dayText(pair.realized_date)}　${pairKindHtml(pair)}　${profit(pair.profit)}　${returnRate(pair.roi)}`, `<span class="account-group-links">${counted ? `<button class="account-link" type="button" ${act("without", pairKey(pair))}>不算這筆</button>` : ""}<button class="account-link" type="button" ${toPairAttrs(pair)}>到配對明細</button></span>`);
  const read = ledgerRead(`daytradeReviewDay:${pair.realized_date}:${pair.code}`, "/daytrade-review/day", { market: account.market, date: pair.realized_date, code: pair.code });
  if (read.state !== "ready") return head + pendingHtml(read);
  const day = read.data, told = day.trades.find(({ id }) => id === pair.id);
  // The ledger was computed again: this is the former one's answer until the new one's arrives.
  if (!told) return head + pendingHtml({ state: "loading" });
  const facts = sheetHtml(groupsOf(pair, told, why, more)), sources = sourcesHtml(pair, told.origin);
  if (!told.course) return head + facts + noteHtml("沒走勢　→　按下面「補齊走勢」") + sources;
  const stop = why ? { price: why.stop_price, minute: why.stop_minute === null ? null : clockText(why.stop_minute), label: `停損 ${price(why.stop_price)}` } : null;
  const from = pair.entry_minute, lines = [[pair.name, "", day.stock], ["大盤", "is-other", day.market], [why?.industry || "產業", "is-third", day.industry]].filter(([, , points]) => points.length)
    .map(([name, className, points]) => ({ name, className, points: rebased(points, from) }));
  return `${head}${minutesPart(pair, told.course, width)}${facts}
    ${dayChartHtml(pair, { points: day.stock.map(([minute, value]) => ({ time: clockText(minute), price: value })), prevClose: null }, width, stop)}
    ${headHtml("從進場那刻算起的漲跌", `<span class="account-key">${lines.map((line) => `<i class="${line.className}"></i>${escapeHtml(line.name)}`).join("")}</span>`)}
    ${minuteLinesHtml(lines, { width, height: 190, ...(stop ? { beside: STOP_ROOM } : {}), held: [from, from + pair.hold_period], tone: pair.profit < 0 ? "is-down" : "is-up", tips: [`進場 ${entry.time}　出場 ${exit.time}`] })}${sources}`;
}

/** A table of trades that open in place. `list` names it (a trade may stand in two at once); `rows`: [pair, its cells]; `more(pair)`:
 * the figures the list adds to an opened trade's. */
export function tradeTableHtml(list, columns, rows, { losses, stop }, width, { counted = true, more = () => [], ...options }) {
  const whys = new Map(losses.trades.map((why) => [why.id, why]));
  return tableHtml(columns, rows.map(([pair, cells]) => {
    const key = `${list}:${pair.id}`;
    return reviewRecords.rowHtml(key, cellsHtml(cells), { className: "is-clickable" })
      + reviewRecords.detailHtml(key, columns.length, () => `<div class="account-detail">${tradeDayHtml(pair, whys.get(pair.id), stop.ticks, width - AROUND, { counted, more: more(pair) })}</div>`);
  }), options);
}

export const pairTableHtml = (list, pairs, data, width, empty) => tradeTableHtml(list, ACCOUNT_PAIR_LIST_COLUMNS, pairs.map((pair) => [pair, pairCells(pair)]), data, width, { empty, sticky: true });
