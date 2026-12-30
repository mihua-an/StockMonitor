// 帳務中心 委託紀錄 (模擬帳務 only): every 模擬下單 order of the last year (docs/system-architecture/11 §12); a row opens
// on its 經過 and its fills. View only: 刪改 is the 模擬帳務 component's. app_api filters, counts and totals them.
import { PAPER_HISTORY_ORDER_COLUMNS } from "../../core/column_schemas.js";
import { paperOrdersStore } from "../../core/paper_orders_store.js";
import { escapeHtml } from "../../core/utility.js";
import { taipeiDateKey } from "../../market_data/taipei_time.js";
import { dayText, money, price, qtyText } from "./account_format.js";
import { accountHooks, createPageRecords, pageState } from "./account_state.js";
import { ledgerRead } from "./ledger_reads.js";
import { cellsHtml, dim, figuresHtml, panelHtml, pendingHtml, searchHtml, segmentsHtml, sideHtml, stockCell, tableHtml } from "./page_markup.js";

const state = pageState.orders;
/** The days read: a year, which is what app_api answers at most. */
const HISTORY_DAYS = 365;
const DAY_MS = 86_400_000;
const STATES = [["all", "全部"], ["working", "委託中"], ["filled", "全部成交"], ["partial", "部分成交"], ["cancelled", "已取消"], ["expired", "已失效"], ["rejected", "拒絕"]];
const KINDS = [["all", "全部"], ["現股", "現股"], ["當沖", "當沖"], ["零股", "零股"]];

const records = createPageRecords("orders");

// The orders' revision the desk last pushed: a newer one reads the list again while the page is shown.
let revision = "";
let stopFollowing = null;

function filterHtml(counts) {
  return `<div class="account-filter" data-morph-key="filter">${searchHtml(state.query)}${segmentsHtml("state", STATES.map(([id, label]) => [id, counts ? `${label} ${counts[id]}` : label]), state.state)}${segmentsHtml("kind", KINDS, state.kind)}</div>`;
}

const step = (time, text) => `${dim(escapeHtml(time))}<span>${text}</span>`;

function detailHtml(order) {
  return `<div class="account-detail"><div class="account-steps">${order.steps.map((item) => step(item.time, escapeHtml(item.text))).join("")}
    ${order.fills.map((fill) => step(fill.time, `成交 ${qtyText(fill.qty)} 股 @ ${price(fill.price)}`)).join("")}</div></div>`;
}

function orderCells(order) {
  return cellsHtml([dayText(order.trading_date), escapeHtml(String(order.created_at || "").slice(0, 8)), stockCell(order), sideHtml(order.side), escapeHtml(order.kind),
    order.price === null ? "市價" : price(order.price), `${qtyText(order.filled)}／${qtyText(order.qty)}`, price(order.avg_price), escapeHtml(order.tif), escapeHtml(order.state_label), escapeHtml(order.reason)]);
}

export const ordersView = {
  records,

  html() {
    const today = Date.now();
    const read = ledgerRead("orders", "/orders/history", { start: taipeiDateKey(today - (HISTORY_DAYS - 1) * DAY_MS), end: taipeiDateKey(today), query: state.query.trim(), kind: state.kind, state: state.state }, revision);
    if (read.state !== "ready") return filterHtml(null) + pendingHtml(read);
    const { orders, counts, totals } = read.data;
    const rows = orders.map((order) => records.rowHtml(order.order_id, orderCells(order), { className: "is-clickable" }) + records.detailHtml(order.order_id, PAPER_HISTORY_ORDER_COLUMNS.length, () => detailHtml(order)));
    return filterHtml(counts) + panelHtml(figuresHtml([["委託", totals.count], ["有成交", totals.filled_count], ["委託股數", qtyText(totals.qty)], ["成交股數", qtyText(totals.filled_qty)], ["成交金額", money(totals.filled_amount)]]))
      + tableHtml(PAPER_HISTORY_ORDER_COLUMNS, rows, { empty: "沒有符合的委託", sticky: true });
  },

  shown() {
    stopFollowing ??= paperOrdersStore.subscribe((orders) => {
      const next = orders.loaded ? String(orders.revision) : revision;
      if (next === revision) return;
      revision = next;
      accountHooks.redraw();
    });
  },

  left() {
    stopFollowing?.();
    stopFollowing = null;
  },

  actions: {
    state(value) { state.state = value; },
    kind(value) { state.kind = value; },
  },

  input(name, value) { state[name] = value; },
};
