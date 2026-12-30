// 當沖's 損益分布: how the trades went, spread over when they were entered, how long they were held and more; a band or a
// square of the grid picks its trades below.
import { accountBandColumns } from "../../core/column_schemas.js";
import { emptyStateHtml } from "../../core/load_state_view.js";
import { minutesText, money, percentText, profit, ratioText, returnRate, signedMoney } from "./account_format.js";
import { createKeptSort, pageState, sortRows } from "./account_state.js";
import { ledgerRead } from "./ledger_reads.js";
import { act, averageVersusHtml, barHtml, barScale, dim, figuresHtml, headHtml, heatOf, linkHtml, panelHtml, pendingHtml, rowHtml, segmentsHtml, tableHtml, versusHtml, winMeterHtml } from "./page_markup.js";
import { countedParams } from "./review_parts.js";
import { pairTableHtml } from "./review_trade.js";

const state = pageState.daytrade;
const LISTS = { loss: "最賠 10 筆", win: "最賺 10 筆" };
const TOP = 10;
const BAND_COLUMNS = ["bucket_index", "total_profit", "total_count", "win_rate", "expectancy", "avg_win", "avg_loss", "long_profit", "short_profit"];
const FIRST_SORT = { columnId: "bucket_index", direction: "asc" };
const bandSort = (names = null) => createKeptSort(names, BAND_COLUMNS, FIRST_SORT);
// Each spread: its title, its groups in the ledger's answer, and its own sort (進場時間 and 持有時間 keep theirs).
const DIMENSIONS = {
  entry: { title: "進場時間", groups: (data) => data.entry_time, sort: bandSort({ key: "actualAccountDaytradeEntrySortKey", direction: "actualAccountDaytradeEntrySortDirection" }) },
  hold: { title: "持有時間", groups: (data) => data.hold_time, sort: bandSort({ key: "actualAccountDaytradeHoldSortKey", direction: "actualAccountDaytradeHoldSortDirection" }) },
  weekday: { title: "星期", groups: (data) => data.weekdays, sort: bandSort() },
  week: { title: "週", groups: (data) => data.periods.week, sort: bandSort() },
  month: { title: "月", groups: (data) => data.periods.month, sort: bandSort() },
  price: { title: "股價", groups: (data) => data.entry_price, sort: bandSort() },
};

function summaryRow({ summary, mini_report: mini }) {
  const figures = { ...summary, breakeven_rate: mini.breakeven_rate };
  return `<div class="account-row is-thirds">
    ${panelHtml(`${headHtml("當沖損益", dim(`${summary.total_count} 筆`))}<div class="account-lead">${profit(summary.total_profit)}</div>${figuresHtml([["報酬率", returnRate(summary.return_rate)], ["平均每筆", profit(summary.expectancy)], ["每筆成本", money(mini.avg_cost)]])}`)}
    ${panelHtml(`${headHtml(`勝率 ${percentText(summary.win_rate)}`, dim(`賺 ${summary.win_count}　賠 ${summary.loss_count}`))}${winMeterHtml(figures)}${figuresHtml([["盈虧比", ratioText(summary.profit_loss_ratio)], ["損平盈虧比", ratioText(mini.required_payoff_ratio)]])}`)}
    ${panelHtml(`${headHtml("賺賠比較")}${averageVersusHtml(summary)}${versusHtml(["賺抱多久", mini.avg_win_hold, minutesText(mini.avg_win_hold)], ["賠抱多久", mini.avg_loss_hold, minutesText(mini.avg_loss_hold)])}`)}</div>`;
}

const isPicked = (from, label) => state.spreadPick?.from === from && state.spreadPick.label === label;
const pickAttrs = (from, label) => act("spreadPick", `${from} ${label}`);

function bandsPanel(data) {
  const { title, groups, sort } = DIMENSIONS[state.spread], bothSides = state.scope === "all";
  const bands = groups(data).filter((group) => group.total_count), scale = barScale(bands.map((band) => band.total_profit)), by = sort.get();
  // The ledger's order is the bands' own (a clock, a week); its column sorts by that order, not by the text.
  const order = new Map(bands.map((band, index) => [band, index]));
  const shown = sortRows(bands, by, (band, columnId) => (columnId === "bucket_index" ? order.get(band) : band[columnId]));
  const rows = shown.map((band) => rowHtml([band.label, `<td class="account-bar-cell">${barHtml(band.total_profit, scale)}</td>`, profit(band.total_profit), band.total_count, percentText(band.win_rate), profit(band.expectancy),
    money(band.avg_win), money(band.avg_loss), ...(bothSides ? [profit(band.long_profit ?? 0), profit(band.short_profit ?? 0)] : [])],
  { attrs: pickAttrs(state.spread, band.label), state: isPicked(state.spread, band.label) ? "is-on" : "", key: `${state.spread}:${band.label}` }));
  return panelHtml(`${headHtml("損益分布", segmentsHtml("spread", Object.entries(DIMENSIONS).map(([id, dimension]) => [id, dimension.title]), state.spread))}
    ${tableHtml(accountBandColumns(title, bothSides), rows, { sort: { name: "sort", ...by } })}`);
}

const squareLabel = (entry, hold) => `進場 ${entry}、持有 ${hold}`;

function matrixPanel({ matrix }) {
  const most = Math.max(...matrix.rows.flatMap((row) => row.values.map((value) => Math.abs(value || 0))));
  const squares = matrix.rows.map((row) => `<span>${row.label}</span>${matrix.columns.map((column, index) => {
    if (!row.counts[index]) return "<i></i>";
    const label = squareLabel(row.label, column), heat = heatOf(row.values[index], most), classes = [heat.className, isPicked("matrix", label) ? "is-on" : ""].filter(Boolean).join(" ");
    return `<button type="button"${classes ? ` class="${classes}"` : ""}${heat.style} ${pickAttrs("matrix", label)}>${signedMoney(row.values[index])}</button>`;
  }).join("")}`).join("");
  return panelHtml(`${headHtml("進場時間 × 持有時間")}<div class="account-heat is-hours" style="--account-heat-columns:${matrix.columns.length}"><span></span>${matrix.columns.map((column) => `<span>${column}</span>`).join("")}${squares}</div>`);
}

/** The pair ids the pick stands for; null when nothing is picked (or its band is gone). */
function pickedIds(data) {
  if (!state.spreadPick) return null;
  const { from, label } = state.spreadPick;
  if (from !== "matrix") return DIMENSIONS[from].groups(data).find((group) => group.label === label)?.pair_ids || null;
  for (const row of data.matrix.rows) {
    const index = data.matrix.columns.findIndex((column) => squareLabel(row.label, column) === label);
    if (index >= 0) return row.pair_ids[index] || null;
  }
  return null;
}

function tradesPanel(data, review, width) {
  const byId = new Map(data.pairs.map((pair) => [pair.id, pair])), ids = pickedIds(data);
  const picked = ids ? ids.map((id) => byId.get(id)) : data.pairs, worstFirst = [...picked].sort((a, b) => a.profit - b.profit);
  const shown = state.list === "all" ? picked
    : (state.list === "loss" ? worstFirst.filter((pair) => pair.profit < 0) : worstFirst.filter((pair) => pair.profit > 0).reverse()).slice(0, TOP);
  const title = ids ? `${state.spreadPick.label}　${dim(`${picked.length} 筆`)}　${linkHtml("取消篩選", "spreadPick")}` : "交易";
  return `<div class="account-panel" data-account-picked>${headHtml(title, segmentsHtml("list", [...Object.entries(LISTS), ["all", `全部 ${picked.length}`]], state.list))}
    ${pairTableHtml("spread", shown, review, width, "沒有符合的交易")}</div>`;
}

export function spreadTab(review, { width }) {
  const read = ledgerRead("daytradeSpread", "/daytrade-analysis", countedParams());
  if (read.state !== "ready") return pendingHtml(read);
  if (!read.data.summary.total_count) return emptyStateHtml("沒有這樣的當沖");
  return summaryRow(read.data) + bandsPanel(read.data) + matrixPanel(read.data) + tradesPanel(read.data, review, width);
}

export const spreadActions = {
  spread(value) { Object.assign(state, { spread: value, spreadPick: null }); },
  list(value) { state.list = value; },
  sort(columnId) { DIMENSIONS[state.spread].sort.toggle(columnId); },
  spreadPick(value) {
    const at = value.indexOf(" "), from = value.slice(0, at), label = value.slice(at + 1);
    state.spreadPick = !value || isPicked(from, label) ? null : { from, label };
    if (!state.spreadPick) return null;
    state.list = "all";
    return "[data-account-picked]";
  },
};
