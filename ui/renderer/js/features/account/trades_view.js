// 帳務中心 交易明細: every trade of the ledger, filtered by the backend, and -- with one stock found -- what the broker
// holds against what the ledger holds.
import { ACCOUNT_TRADE_COLUMNS } from "../../core/column_schemas.js";
import { numberOrNull } from "../../core/numbers.js";
import { money, profit, qtyText } from "./account_format.js";
import { account, pageState } from "./account_state.js";
import { ledgerRead } from "./ledger_reads.js";
import { figuresHtml, inputHtml, linkHtml, panelHtml, pendingHtml, rowHtml, searchHtml, segmentsHtml, setFilterInput, setSpan, showSpan, spanFilterHtml, spanParams, tableHtml, toTradesAttrs, tradeCells } from "./page_markup.js";

const state = pageState.trades;
const KINDS = [["all", "全部"], ["normal", "一般"], ["daytrade", "當沖"]];
const SIDES = [["all", "買賣"], ["buy", "買進"], ["sell", "賣出"]];
// 日期 is the only order the list has: the newest first, or the oldest.
let direction = "desc";

function filterHtml() {
  return `<div class="account-filter" data-morph-key="filter">${searchHtml(state.query)}${spanFilterHtml(state)}${segmentsHtml("kind", KINDS, state.kind)}${segmentsHtml("side", SIDES, state.side)}${linkHtml("清除", "clear")}</div>`;
}

/** What the broker's holding says of the ledger: { text, suspects } (the trades whose quantity explains the difference). */
function reconcile(stock) {
  const typed = state.broker.trim().replaceAll(",", "");
  if (!typed) return { text: "", suspects: [] };
  if (numberOrNull(typed) === null) return { text: "請輸入數字", suspects: [] };
  const read = ledgerRead(`trades:broker:${stock.code}`, "/reconciliation", { market: account.market, code: stock.code, broker_qty: typed });
  if (read.state !== "ready") return { text: pendingHtml(read), suspects: [] };
  const { difference, suspects } = read.data;
  if (!difference) return { text: "一致", suspects };
  const more = difference > 0, found = suspects.length ? `；數量吻合的 ${suspects.length} 筆已標示` : "；沒有數量吻合的紀錄";
  return { text: `帳本${more ? "多" : "少"} ${qtyText(Math.abs(difference))} 股，可能${more ? "漏記賣出或多記買進" : "漏記買進或多記賣出"}${found}`, suspects };
}

function summaryHtml({ stock, totals }, verdict) {
  const broker = stock ? `<div class="account-figures is-reconcile"><span>帳本庫存<b>${qtyText(stock.qty)} 股</b></span><label>券商庫存 ${inputHtml("broker", state.broker, 'type="text" inputmode="decimal"', "is-short")} 股</label><strong>${verdict}</strong></div>` : "";
  return panelHtml(broker + figuresHtml([["筆數", totals.count.toLocaleString("en-US")], ...(stock ? [["買進股數", qtyText(totals.buy_qty)], ["賣出股數", qtyText(totals.sell_qty)]] : []),
    ["買進", money(totals.buy_amount)], ["賣出", money(totals.sell_amount)], ["手續費＋稅", money(totals.cost)], ["應收付", profit(totals.cash)]]));
}

export const tradesView = {
  html() {
    const read = ledgerRead("trades", "/trades", { market: account.market, query: state.query.trim(), ...spanParams(state), kind: state.kind, side: state.side });
    if (read.state !== "ready") return filterHtml() + pendingHtml(read);
    showSpan(state, read.data);
    const { items, stock } = read.data, { text, suspects } = stock ? reconcile(stock) : { text: "", suspects: [] };
    const marked = new Set(suspects), shown = direction === "desc" ? items : [...items].reverse();
    const rows = shown.map((trade) => rowHtml(tradeCells(trade), { attrs: stock ? "" : toTradesAttrs(trade), state: marked.has(trade.trade_id) ? "is-on" : "", key: trade.trade_id }));
    return filterHtml() + summaryHtml(read.data, text)
      + tableHtml(ACCOUNT_TRADE_COLUMNS, rows, { empty: "沒有符合的交易", sticky: true, sort: { name: "sort", columnId: "date", direction } });
  },

  actions: {
    span: (value) => setSpan(state, value),
    kind(value) { state.kind = value; },
    side(value) { state.side = value; },
    sort() { direction = direction === "desc" ? "asc" : "desc"; },
    clear() { showTradesOf(""); },
  },

  input(name, value) {
    setFilterInput(state, name, value);
    if (name === "query") state.broker = "";
  },
};

/** The page's filter for one stock's every trade ("" for every stock's). */
export function showTradesOf(query) {
  Object.assign(state, { query, kind: "all", side: "all", broker: "" });
  setSpan(state, "all");
}
