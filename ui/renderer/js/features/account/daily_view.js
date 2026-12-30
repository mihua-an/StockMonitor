// 帳務中心 每日明細: the month as a calendar with the chosen day's trades and pairs, or every day as a table.
import { ACCOUNT_DAILY_COLUMNS, ACCOUNT_TRADE_LIST_COLUMNS } from "../../core/column_schemas.js";
import { emptyStateHtml } from "../../core/load_state_view.js";
import { dayText, ledgerToday, profit, ratioText } from "./account_format.js";
import { account, createKeptSort, createPageRecords, pageState, sortRows } from "./account_state.js";
import { calendarHtml, monthHeadHtml, shownMonth } from "./calendar_view.js";
import { ledgerRead } from "./ledger_reads.js";
import { LONG, SHORT, act, barHtml, barScale, cellsHtml, dayPairsHtml, dayPairsOf, dayTabsHtml, dayTradesHtml, figuresHtml, headHtml, pairListHtml, panelHtml, pendingHtml, rowHtml, segmentsHtml, tableHtml, toTradesAttrs, tradeCells } from "./page_markup.js";

const state = pageState.daily;
const MODES = [["calendar", "月曆"], ["table", "表格"]];
// A column of the table and the field of the ledger's day it shows.
const FIELDS = {
  date: "date", settlement: "settlement", today_realized: "profit", normal_profit: "normal_profit", daytrade_profit: "daytrade_profit", long_profit: "long_profit",
  short_profit: "short_profit", daytrade_profit_loss_ratio: "daytrade_payoff", normal_trade_diff: "normal_trade_diff",
  cumulative_normal_profit: "normal_total", cumulative_daytrade_profit: "daytrade_total",
};
const sort = createKeptSort({ key: "actualAccountDailySortKey", direction: "actualAccountDailySortDirection" }, Object.keys(FIELDS), { columnId: "date", direction: "desc" });

const records = createPageRecords("daily");

const readDay = (date) => ledgerRead(`daily:day:${date}`, "/day", { market: account.market, date });

function dayCell(day, columnId) {
  const value = day[FIELDS[columnId]];
  if (columnId === "date") return dayText(value);
  return columnId === "daytrade_profit_loss_ratio" ? ratioText(value) : profit(value ?? 0);
}

function openDayHtml(date) {
  const read = readDay(date);
  if (read.state !== "ready") return `<div class="account-detail">${pendingHtml(read)}</div>`;
  return `<div class="account-detail is-halves">${dayTradesHtml(read.data)}${dayPairsHtml(read.data)}</div>`;
}

function tableView(days) {
  const rows = sortRows(days, sort.get(), (day, columnId) => day[FIELDS[columnId]]).map((day) =>
    records.rowHtml(day.date, cellsHtml(Object.keys(FIELDS).map((columnId) => dayCell(day, columnId))), { className: "is-clickable" })
      + records.detailHtml(day.date, ACCOUNT_DAILY_COLUMNS.length, () => openDayHtml(day.date)));
  return tableHtml(ACCOUNT_DAILY_COLUMNS, rows, { sticky: true, sort: { name: "sort", ...sort.get() } });
}

function dayPanel(day) {
  const read = readDay(day.date);
  const lines = [["交割款", profit(day.settlement)], ["一般", profit(day.normal_profit)], [LONG, profit(day.long_profit)], [SHORT, profit(day.short_profit)], ["一般買賣差", profit(day.normal_trade_diff)],
    ["一般累積", profit(day.normal_total)], ["當沖累積", profit(day.daytrade_total)], ["當沖盈虧比", ratioText(day.daytrade_payoff)]];
  const head = headHtml(`<span class="account-title">${day.date}　${profit(day.profit)}</span>`, dayTabsHtml("tab", day.trade_count, day.pair_count, state.tab));
  if (read.state !== "ready") return panelHtml(head + figuresHtml(lines) + pendingHtml(read));
  return panelHtml(`${head}${figuresHtml(lines)}${state.tab === "pairs" ? pairListHtml(dayPairsOf(read.data), "這一天沒有已實現配對")
    : tableHtml(ACCOUNT_TRADE_LIST_COLUMNS, read.data.trades.map((trade) => rowHtml(tradeCells(trade), { attrs: toTradesAttrs(trade), key: trade.trade_id })), { sticky: true })}`);
}

function calendarView({ days, months }) {
  const month = shownMonth(months, state.month, ledgerToday()), day = days.find((item) => item.date === state.day) || days[0], scale = barScale(months.map((item) => item.profit));
  return `<div class="account-row is-calendar">${panelHtml(monthHeadHtml(months, month) + calendarHtml(days, month, "day", day.date))}
    ${panelHtml(`${headHtml("各月已實現")}<div class="account-bars">${months.map((item) => `<button class="account-link" type="button" ${act("month", item.month)}>${item.month.replace("-", "/")}</button>${barHtml(item.profit, scale)}<span class="account-number">${profit(item.profit)}</span>`).join("")}</div>`)}</div>
    ${dayPanel(day)}`;
}

export const dailyView = {
  records,
  actionsHtml: () => segmentsHtml("mode", MODES, state.mode),

  html() {
    const read = ledgerRead("daily", "/days", { market: account.market });
    if (read.state !== "ready") return pendingHtml(read);
    if (!read.data.days.length) return emptyStateHtml("尚無每日明細");
    return state.mode === "table" ? tableView(read.data.days) : calendarView(read.data);
  },

  actions: {
    mode(value) { state.mode = value; },
    month(value) { state.month = value; },
    day(value) { state.day = value; },
    tab(value) { state.tab = value; },
    sort(columnId) { sort.toggle(columnId); },
  },
};
