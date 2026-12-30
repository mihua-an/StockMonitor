// The parts 帳務中心's pages are drawn from: switches, figure lines, bars, tables and the cells of a trade and a pair.
// Pure markup from the ledger's own figures; a click is named by data-account-do (what) and data-account-value (which),
// and pages/account.js hands it to the page's `actions`.
import {
  ACCOUNT_DAY_PAIR_COLUMNS, ACCOUNT_DAY_TRADE_COLUMNS, ACCOUNT_PAIR_LIST_COLUMNS,
} from "../../core/column_schemas.js";
import { renderColumnHeaderHtml } from "../../core/column_title.js";
import { emptyStateHtml, loadStateHtml } from "../../core/load_state_view.js";
import { segmentedHtml } from "../../core/settings_ui.js";
import { escapeHtml } from "../../core/utility.js";
import { MISSING, dayText, minutesText, money, percentText, price, profit, qtyText, returnRate } from "./account_format.js";
import { account } from "./account_state.js";
import { isBuyAction, isShortDirection } from "./trade_semantics.js";

export const act = (name, value = "") => `data-account-do="${name}" data-account-value="${escapeHtml(value)}"`;

/** A segmented choice: `items` are [value, label html]; the click is `name` with the value; `fill`: its place's whole width. */
export function segmentsHtml(name, items, chosen, { fill = false } = {}) {
  return segmentedHtml(items, chosen, (value) => act(name, value), { state: fill ? "is-fill" : "", group: `data-morph-key="seg:${name}"` });
}

/** Choices a narrow window may have no room for beside each other: they are scrolled to. */
export const scrolledHtml = (choices) => `<div class="account-parts">${choices}</div>`;

export const linkHtml = (label, name, value = "") => `<button class="account-link" type="button" ${act(name, value)}>${label}</button>`;
export const dim = (text) => `<span class="account-dim">${text}</span>`;

/** A line of figures: [label, value html]. */
export function figuresHtml(items) {
  return `<div class="account-figures">${items.map(([label, value]) => `<span>${label}<b>${value}</b></span>`).join("")}</div>`;
}

export const headHtml = (left, right = "") => `<div class="account-head"><span>${left}</span>${right}</div>`;
export const panelHtml = (content, className = "") => `<div class="account-panel${className ? ` ${className}` : ""}">${content}</div>`;

/** What stands in the place of an answer that is not there, "" when it is. */
export function pendingHtml(read) {
  return read.state === "ready" ? "" : loadStateHtml(read.state, read.error);
}

export const LONG = '<span class="price-up">多單</span>', SHORT = '<span class="price-down">空單</span>';
/** The kinds of trade as the ledger's filters name them. */
export const KIND_LABELS = { all: "全部", normal: "一般", daytrade: "當沖", long: LONG, short: SHORT };

/** A stock: 台股 its code dimmed before its name, 美股 its symbol alone. */
export function stockHtml({ code, name }) {
  return account.market === "美股" ? escapeHtml(code) : `<span class="account-code">${escapeHtml(code)}</span>${escapeHtml(name || "")}`;
}

/** The text the search box holds for one stock. */
export const stockQuery = ({ code, name }) => (account.market === "美股" ? String(code) : `${code} ${name || ""}`.trim());

export const sideHtml = (action) => (isBuyAction(action) ? '<span class="price-up">買進</span>' : '<span class="price-down">賣出</span>');

// ---- bars

/** One scale for bars around a zero line: all positive (or all negative) values put the line at an edge. */
export function barScale(values) {
  const high = Math.max(0, ...values), low = Math.min(0, ...values), span = high - low || 1;
  return { zero: -low / span * 100, share: (value) => Math.abs(value) / span * 100 };
}

export function barHtml(value, scale) {
  const fill = value ? `<i class="${value > 0 ? "is-up" : "is-down"}" style="width:${scale.share(value).toFixed(2)}%"></i>` : "";
  return `<div class="account-bar" style="--account-zero:${scale.zero.toFixed(2)}%">${fill}</div>`;
}

/** A cell coloured by its profit: the state class, and its strength against the largest in `most`. A colour-weak
 * eye does not tell red from green on a filled cell: its amount carries its sign (`signedMoney`). */
export function heatOf(value, most) {
  if (!value) return { className: "", style: "" };
  const strength = 24 + 38 * Math.sqrt(Math.min(1, Math.abs(value) / (most || 1)));
  return { className: value > 0 ? "is-up" : "is-down", style: ` style="--account-heat:${strength.toFixed(0)}%"` };
}

/** The win rate reached, with the rate that breaks even marked on it. */
export function winMeterHtml({ win_rate: rate, breakeven_rate: breakeven }) {
  if (rate === null || rate === undefined) return "";
  const even = breakeven === null || breakeven === undefined ? "" : `<u style="left:${(breakeven * 100).toFixed(2)}%"></u>`
    + `<span style="left:${Math.min(88, Math.max(12, breakeven * 100)).toFixed(2)}%">損平 ${percentText(breakeven)}</span>`;
  return `<div class="account-meter"><i style="width:${(rate * 100).toFixed(2)}%"></i>${even}</div>`;
}

/** Two amounts against each other: [label, value, text] for the winning and the losing side. */
export function versusHtml(win, loss) {
  const most = Math.max(Math.abs(win[1] || 0), Math.abs(loss[1] || 0)) || 1;
  const line = ([label, value, text], side) => `<span>${label}</span><i class="${side}" style="width:${(Math.abs(value || 0) / most * 100).toFixed(2)}%"></i><span class="account-number">${text}</span>`;
  return `<div class="account-versus">${line(win, "is-up")}${line(loss, "is-down")}</div>`;
}

export const averageVersusHtml = (figures) => versusHtml(["平均賺", figures.avg_win, money(figures.avg_win)], ["平均賠", figures.avg_loss, money(figures.avg_loss)]);

// ---- tables

/**
 * A table of `columns` (core/column_schemas.js) with `rows` (row markup). `sticky`: its title row stays in view under the
 * page's filter while the page scrolls. `sort` ({name, columnId, direction}): a sortable title's click is `name` with
 * the column's id.
 */
export function tableHtml(columns, rows, { empty = "沒有資料", sort = null, sticky = false } = {}) {
  if (!rows.length) return emptyStateHtml(empty);
  const sorted = sort ? ` data-account-sort="${sort.name}"` : "";
  return `<div class="table-card account-table${sticky ? " is-sticky" : ""}"${sorted}><table>${renderColumnHeaderHtml(columns, { sortState: sort })}<tbody>${rows.join("")}</tbody></table></div>`;
}

/** A row's cells; the cell under a 股名 title is `stockCell`. */
export const stockCell = (stock) => `<td class="account-stock-cell">${stockHtml(stock)}</td>`;
export const cellsHtml = (cells) => cells.map((cell) => (String(cell).startsWith("<td") ? cell : `<td>${cell}</td>`)).join("");

/** `attrs`: the row's attributes; `state`: its state classes; `key`: what it is, for a list whose rows move. */
export function rowHtml(cells, { attrs = "", state = "", key = "" } = {}) {
  const classes = [attrs.includes("data-account-do") ? "is-clickable" : "", state].filter(Boolean).join(" ");
  return `<tr${classes ? ` class="${classes}"` : ""}${key ? ` data-morph-key="${escapeHtml(key)}"` : ""}${attrs ? ` ${attrs}` : ""}>${cellsHtml(cells)}</tr>`;
}

// ---- a trade


/** A trade's cells in ACCOUNT_TRADE_COLUMNS' order, without the stock when `stock` is false. */
export function tradeCells(trade, { stock = true } = {}) {
  const fills = trade.fills.length > 1 ? ` ${dim(trade.fills.map((fill) => `${qtyText(fill.qty)}@${price(fill.price)}`).join("、"))}` : "";
  return [dayText(trade.date), escapeHtml(trade.time), ...(stock ? [stockCell(trade)] : []), escapeHtml(trade.trade_types.join("＋")), sideHtml(trade.action),
    qtyText(trade.qty), price(trade.avg_price) + fills, money(trade.gross_amount), money(trade.fee), money(trade.tax), profit(trade.cash),
    qtyText(trade.after_qty) + (trade.repeated ? ' <span class="settings-badge">重複？</span>' : ""),
    `<button class="settings-row-btn" type="button" ${act("editTrade", trade.trade_id)}>編輯</button>`];
}

export const toTradesAttrs = (stock) => act("toTrades", stockQuery(stock));

// ---- a pair

export const isDaytrade = (pair) => pair.trade_type === "當沖";
// Only a 當沖 pair has a side.
const isShort = (pair) => isDaytrade(pair) && isShortDirection(pair.direction);
export const pairKindHtml = (pair) => (isDaytrade(pair) ? KIND_LABELS[isShort(pair) ? "short" : "long"] : KIND_LABELS.normal);

/** What names a pair: its two trades (a pair's id is new each time the ledger is computed again). */
export const pairKey = (pair) => `${pair.buy_trade_id}|${pair.sell_trade_id}`;

/** The pair's entry and exit as the ledger names them, each {buy, day, time, price}; a 一般 pair may have no times. */
export const pairEnds = (pair) => [pair.entry, pair.exit];

/** How long the pair was held: minutes for 當沖, days for 一般. */
export function holdText(pair) {
  if (pair.hold_period === null || pair.hold_period === undefined) return MISSING;
  if (isDaytrade(pair)) return minutesText(pair.hold_period);
  return pair.hold_period ? `${pair.hold_period} 天` : "當天";
}

/** A pair's cells in ACCOUNT_PAIR_COLUMNS' order, without the stock when `stock` is false. */
export function pairCells(pair, { stock = true } = {}) {
  const [entry, exit] = pairEnds(pair);
  const when = (end) => (isDaytrade(pair) ? end.time : `${dayText(end.day)} ${end.time}`.trim());
  return [dayText(pair.realized_date), ...(stock ? [stockCell(pair)] : []), pairKindHtml(pair), qtyText(pair.qty), when(entry), price(entry.price),
    when(exit), price(exit.price), holdText(pair), profit(pair.profit), returnRate(pair.roi)];
}

/** A click that shows the pair in 配對明細, opened. */
export const toPairAttrs = (pair) => act("toPair", `${pair.realized_date} ${pairKey(pair)}`);
export const pairRowHtml = (pair, options) => rowHtml(pairCells(pair, options), { attrs: toPairAttrs(pair), key: pairKey(pair) });
export const pairListHtml = (pairs, empty) => tableHtml(ACCOUNT_PAIR_LIST_COLUMNS, pairs.map((pair) => pairRowHtml(pair)), { empty, sticky: true });

const byProfit = (pairs) => [...pairs].sort((a, b) => a.profit - b.profit);
/** A day's pairs, the largest loss first. */
export const dayPairsOf = (day) => byProfit(day.pairs);

/** One day's trades as a short table (beside a calendar, under a day's row). */
export function dayTradesHtml(day) {
  return tableHtml(ACCOUNT_DAY_TRADE_COLUMNS, day.trades.map((trade) => rowHtml([escapeHtml(trade.time) || MISSING, stockCell(trade), sideHtml(trade.action),
    qtyText(trade.qty), price(trade.avg_price)], { key: trade.trade_id })));
}

export function dayPairsHtml(day) {
  return tableHtml(ACCOUNT_DAY_PAIR_COLUMNS, dayPairsOf(day).map((pair) => {
    const [entry, exit] = pairEnds(pair);
    return rowHtml([stockCell(pair), pairKindHtml(pair), qtyText(pair.qty), price(entry.price), price(exit.price), profit(pair.profit)], { attrs: toPairAttrs(pair), key: pairKey(pair) });
  }), { empty: "這一天只有買進，沒有已實現損益" });
}

export const dayTabsHtml = (name, trades, pairs, chosen) => segmentsHtml(name, [["trades", `成交 ${trades}`], ["pairs", `配對 ${pairs}`]], chosen);

// ---- filters

export function inputHtml(name, value, attrs = "", state = "") {
  return `<input class="search is-compact account-input${state ? ` ${state}` : ""}" data-account-input="${name}" value="${escapeHtml(value)}" ${attrs}>`;
}

export const searchHtml = (value) => inputHtml("query", value, 'type="text" placeholder="代號／股名" aria-label="代號或股名"', "is-search");

// The days a filter asks for: `span`, a period the ledger counts from its market's today, or -- "" -- the dates of its own
// in `start` and `end`. With a span the two hold what the ledger said its days are (showSpan).

/** 本月／近三月／全部 and the two dates they are. */
export function spanFilterHtml({ span, start, end }) {
  return `${segmentsHtml("span", [["month", "本月"], ["m3", "近三月"], ["all", "全部"]], span)}${inputHtml("start", start, 'type="date" aria-label="開始日期"')}${dim("～")}${inputHtml("end", end, 'type="date" aria-label="結束日期"')}`;
}

export function setSpan(filter, span) {
  filter.span = span;
}

/** What names the filter's days to the ledger. */
export const spanParams = ({ span, start, end }) => (span ? { period: span === "all" ? "" : span } : { start, end });

/** The days of the filter's span as the ledger's `answer` gives them. */
export function showSpan(filter, answer) {
  if (filter.span) Object.assign(filter, { start: answer.start, end: answer.end });
}

/** What was typed into a filter: a date of its own is none of the named spans. */
export function setFilterInput(filter, name, value) {
  filter[name] = value;
  if (name === "start" || name === "end") filter.span = "";
}
