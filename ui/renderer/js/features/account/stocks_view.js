// 帳務中心 個股數據: the stocks at the left, the chosen one's figures, chart, pairs and trades at the right.
import { ACCOUNT_STOCK_PAIR_COLUMNS, ACCOUNT_STOCK_TRADE_COLUMNS, accountKindColumns } from "../../core/column_schemas.js";
import { emptyStateHtml } from "../../core/load_state_view.js";
import { MISSING, money, percentText, price, profit, qtyText, ratioText, returnRate } from "./account_format.js";
import { account, createKeptSort, pageState, sortRows } from "./account_state.js";
import { ledgerRead } from "./ledger_reads.js";
import { KIND_LABELS, act, barHtml, barScale, dim, figuresHtml, headHtml, linkHtml, pairRowHtml, panelHtml, pendingHtml, rowHtml, searchHtml, segmentsHtml, stockHtml, stockQuery, tableHtml, tradeCells } from "./page_markup.js";
import { tradeMapHtml, tradeMapLegendHtml } from "./trade_map.js";

const state = pageState.stockStats;
const KINDS = ["all", "normal", "daytrade", "long", "short"].map((kind) => [kind, KIND_LABELS[kind]]);
const KIND_TITLES = { all: "全部", normal: "一般", daytrade: "當沖" };
const SORTS = { win: ["total_profit", "desc"], loss: ["total_profit", "asc"], rate: ["win_rate", "desc"], payoff: ["profit_loss_ratio", "desc"] };
const SORT_LABELS = [["win", "最賺"], ["loss", "最賠"], ["rate", "勝率"], ["payoff", "盈虧"]];
const sort = createKeptSort({ key: "actualAccountStockSortKey", direction: "actualAccountStockSortDirection" }, ["total_profit", "win_rate", "profit_loss_ratio"], { columnId: "total_profit", direction: "desc" });
/** The list's column beside the detail, and the gap between them (account.css .account-split). */
const LIST_WIDTH = { wide: 284, narrow: 230 };

const chosenSort = () => Object.keys(SORTS).find((name) => SORTS[name][0] === sort.get().columnId && SORTS[name][1] === sort.get().direction) || "";
// Equal rates: the one of more trades first; equal payoffs: the one that made more.
const TIE_BREAK = { win_rate: "total_count", profit_loss_ratio: "total_profit" };

function sortedStocks(items) {
  const { columnId } = sort.get(), tie = TIE_BREAK[columnId];
  const first = tie ? sortRows(items, { columnId: tie, direction: "desc" }, (item, id) => item[id]) : items;
  return sortRows(first, sort.get(), (item, id) => item[id]);
}

const readStocks = (slot, query) => ledgerRead(slot, "/stocks", { market: account.market, kind: state.kind, query });

/** `items`: every stock, whose bars share one scale; what the search finds of them is listed. */
function listHtml(items, chosen) {
  const scale = barScale(items.map((item) => item.total_profit || 0)), found = readStocks("stocks:found", state.query.trim()), shown = found.state === "ready" ? sortedStocks(found.data.items) : [];
  return `<div class="account-panel account-stocks"><div class="account-stocks-tools">${searchHtml(state.query)}${segmentsHtml("sort", SORT_LABELS, chosenSort(), { fill: true })}</div>
    <div class="account-stocks-list">${pendingHtml(found)}${shown.map((item) => `<button class="account-stocks-item${item.code === chosen ? " is-on" : ""}" type="button" data-morph-key="${item.code}" ${act("stock", item.code)}>
      <span>${stockHtml(item)}</span><span>${profit(item.total_profit)}</span><small><span>勝率 ${percentText(item.win_rate, 0)}</span><span>盈虧比 ${ratioText(item.profit_loss_ratio)}</span></small>${barHtml(item.total_profit, scale)}</button>`).join("")}</div></div>`;
}

const RESULT_LINES = [
  ["損益", (c) => profit(c.total_profit)], ["報酬率", (c) => returnRate(c.return_rate)], ["勝率", (c) => percentText(c.win_rate)],
  ["筆數（賺／賠）", (c) => `${c.total_count}（${c.win_count}／${c.loss_count}）`], ["盈虧比", (c) => ratioText(c.profit_loss_ratio)],
  ["平均每筆", (c) => profit(c.expectancy)], ["平均賺", (c) => money(c.avg_win)], ["平均賠", (c) => money(c.avg_loss)],
];
const AMOUNT_LINES = [
  ["買進均價", (c) => price(c.buy_avg)], ["賣出均價", (c) => price(c.sell_avg)], ["買進股數", (c) => qtyText(c.buy_qty)], ["賣出股數", (c) => qtyText(c.sell_qty)],
  ["買進金額", (c) => money(c.buy_amount)], ["賣出金額", (c) => money(c.sell_amount)], ["手續費", (c) => money(c.fee)], ["交易稅", (c) => money(c.tax)],
];

function kindTable(lines, columns) {
  const header = accountKindColumns(columns.map(({ kind }) => ({ id: kind, title: KIND_TITLES[kind] })));
  return tableHtml(header, lines.map(([label, value]) => rowHtml([dim(label), ...columns.map(value)])));
}

function factsHtml(figures) {
  const fact = (label, value, more) => `<div><span>${label}</span><b>${value}</b><span>${more}</span></div>`;
  const even = figures.breakeven_rate === null ? "" : `　損平 ${percentText(figures.breakeven_rate)}`;
  return `<div class="account-facts">${fact("損益", figures.total_count ? profit(figures.total_profit) : MISSING, `報酬率 ${returnRate(figures.return_rate)}`)}
    ${fact("勝率", percentText(figures.win_rate), `賺 ${figures.win_count}　賠 ${figures.loss_count}${even}`)}
    ${fact("盈虧比", ratioText(figures.profit_loss_ratio), `平均賺 ${money(figures.avg_win)}　平均賠 ${money(figures.avg_loss)}`)}</div>`;
}

function detailHtml(code, kind, width) {
  const read = ledgerRead("stocks:detail", "/stock", { market: account.market, code, kind });
  if (read.state !== "ready") return panelHtml(pendingHtml(read));
  const stock = read.data, { position, columns, pairs, trades } = stock, figures = columns.find((column) => column.kind === kind) || columns[0];
  // 多單 / 空單 have figures of their own; their amounts are part of 當沖's unless one of them is what is shown.
  const amounts = kind === "all" ? columns.filter((column) => !["long", "short"].includes(column.kind)) : columns;
  const rows = state.tab === "pairs"
    ? tableHtml(ACCOUNT_STOCK_PAIR_COLUMNS, pairs.map((pair) => pairRowHtml(pair, { stock: false })), { empty: "沒有已實現配對", sticky: true })
    : tableHtml(ACCOUNT_STOCK_TRADE_COLUMNS, trades.map((trade) => rowHtml(tradeCells(trade, { stock: false }), { key: trade.trade_id })), { empty: "沒有交易", sticky: true });
  return panelHtml(`${headHtml(`<span class="account-title">${stockHtml(stock)}</span>`, figuresHtml([["庫存", `${qtyText(position.qty)} 股`], ["庫存成本", money(position.cost_amount)], ["每股成本", position.qty ? price(position.avg_cost) : MISSING]]))}
      ${factsHtml(figures)}${trades.length ? tradeMapLegendHtml() + tradeMapHtml(trades, width) : emptyStateHtml("這檔沒有這類交易")}`)
    + `<div class="account-row${columns.length > 3 ? " is-single" : ""}">${kindTable(RESULT_LINES, columns)}${kindTable(AMOUNT_LINES, amounts)}</div>`
    + panelHtml(`${headHtml(segmentsHtml("tab", [["pairs", `配對 ${pairs.length}`], ["trades", `成交 ${trades.length}`]], state.tab), linkHtml("到交易明細對帳", "toTrades", stockQuery(stock)))}${rows}`);
}

/** 一般 / 當沖 / 多單 / 空單 only where the market has 當沖 at all. */
let daytradeMarket = false;

export const stocksView = {
  actionsHtml: () => (daytradeMarket ? segmentsHtml("kind", KINDS, state.kind) : ""),

  html(layout) {
    const { width, narrow } = layout();
    const read = readStocks("stocks", "");
    if (read.state !== "ready") return pendingHtml(read);
    daytradeMarket = read.data.has_daytrade;
    const { items } = read.data;
    if (!items.length && !state.code) return emptyStateHtml("尚無個股數據");
    const code = state.code || sortedStocks(items)[0].code;
    return `<div class="account-split">${listHtml(items, code)}<div class="account-column">${detailHtml(code, state.kind, width - (narrow ? LIST_WIDTH.narrow : LIST_WIDTH.wide) - 34)}</div></div>`;
  },

  actions: {
    kind(value) { state.kind = value; },
    stock(value) { state.code = value; },
    tab(value) { state.tab = value; },
    sort(value) { sort.set(...SORTS[value]); },
  },

  input(name, value) { state[name] = value; },
};
