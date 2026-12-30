// 帳務中心 資料檢查: what in the ledger looks wrong, each check opening on the trades it found.
import { ACCOUNT_TRADE_LIST_COLUMNS } from "../../core/column_schemas.js";
import { escapeHtml } from "../../core/utility.js";
import { account, pageState } from "./account_state.js";
import { isPaperWalletMode } from "./account_format.js";
import { formatLastSync } from "./last_sync_format.js";
import { ledgerRead } from "./ledger_reads.js";
import { act, headHtml, panelHtml, pendingHtml, rowHtml, tableHtml, toTradesAttrs, tradeCells } from "./page_markup.js";

const state = pageState.errors;
const CHECKS = {
  errors: ["交易格式或配對錯誤", "筆"], short: ["收盤後庫存變成負數", "筆"], repeated: ["同日、同價、同量的交易", "組"],
  price: ["同一天同一檔的成交價超出漲跌停範圍", "筆"], time: ["當沖沒有成交時間", "筆"],
};

/** The errors of the market shown; one that names no trade belongs to both. */
export function marketErrors() {
  return (account.dashboard?.errors || []).filter((error) => !error.market || error.market === account.market);
}

const errorHtml = (error) => `<div class="settings-item"><span class="settings-item-main">${error.trade_id ? `<b>${escapeHtml(error.trade_id)}</b>` : ""}<span class="account-message">${escapeHtml(error.message)}</span></span></div>`;

export const checksView = {
  html() {
    const read = ledgerRead("checks", "/checks", { market: account.market });
    if (read.state !== "ready") return pendingHtml(read);
    const errors = marketErrors(), checks = [{ id: "errors", count: errors.length }, ...read.data.checks], found = checks.filter((check) => check.count);
    const open = found.find((check) => check.id === state.check) || (state.check ? null : found[0]);
    const synced = isPaperWalletMode() ? "" : `<span>${escapeHtml(formatLastSync(account.dashboard?.status))}</span>`;
    const rows = checks.map(({ id, count }) => `<div class="settings-item${count ? " is-clickable" : ""}${open?.id === id ? " is-selected" : ""}" ${count ? act("check", id) : ""}><span class="settings-item-main"><b>${CHECKS[id][0]}</b></span>
      <span class="settings-item-number${count ? " account-warn" : ""}">${count ? `${count} ${CHECKS[id][1]}` : "沒有"}</span></div>`).join("");
    const detail = !open ? "" : open.id === "errors" ? `<div class="settings-group">${errors.map(errorHtml).join("")}</div>`
      : panelHtml(headHtml(CHECKS[open.id][0]) + tableHtml(ACCOUNT_TRADE_LIST_COLUMNS, open.trades.map((trade) => rowHtml(tradeCells(trade), { attrs: toTradesAttrs(trade), key: trade.trade_id })), { sticky: true }));
    return `<div class="account-figures"><span>檢查 ${read.data.trade_count.toLocaleString("en-US")} 筆交易<b>${found.length ? `${found.length} 項需要看` : "沒有發現問題"}</b></span>${synced}</div>
      <div class="settings-group">${rows}</div>${detail}`;
  },

  actions: { check(value) { state.check = value; } },
};
