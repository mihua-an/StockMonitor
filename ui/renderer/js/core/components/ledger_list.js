// A ledger's list (styles/components/ledger-list.css): the table, a realized pair's row and what the row opens to. 模擬帳務's
// lists and 歷史回放's 交易明細 are drawn from here.
import { escapeHtml } from "../utility.js";
import { loadStateRowHtml } from "../load_state_view.js";
import { renderColumnGroupHtml, renderColumnHeaderHtml } from "../column_title.js";
import { EXPANDABLE_TABLE_ATTRS } from "./expandable_records.js";
import { signedValueClass } from "../market_color_policy.js";
import { MISSING, balanceText, moneyText, percentText, priceText, qtyText } from "../ledger_money.js";

/** A table's 股名 cell: the name only; the code when the ledger has no name for it. */
export const ledgerStockName = (code, name) => name || code;
/** Text in a coloured span: a data-table cell has a colour of its own, so the colour goes on the text it marks. */
export const ledgerTinted = (text, cls) => (cls ? `<span class="${cls}">${escapeHtml(text)}</span>` : escapeHtml(text));
/** A pair leg's time: a 當沖's clock as it was entered, an earlier day's date as MM/DD. */
const legTime = (ref) => (/^\d{4}-\d{2}-\d{2}/.test(String(ref || "")) ? String(ref).slice(5, 10).replace("-", "/") : String(ref || MISSING));

/** A ledger's table; it reads as 載入中… until its owner draws the rows (or the shared empty / failed row). */
export function ledgerTableHtml({ role, wrapRole, columns }) {
  return `<div class="ledger-table-wrap" data-role="${wrapRole}" data-grid-x="hidden" data-grid-variant="card" data-row-stops="1" ${EXPANDABLE_TABLE_ATTRS}>
      <table class="data-table ledger-table">${renderColumnGroupHtml(columns)}${renderColumnHeaderHtml(columns)}
        <tbody data-role="${role}">${loadStateRowHtml(columns.length, "loading")}</tbody></table></div>`;
}

// 價金 is what really moved: the buy's 價金 + 手續費, the sell's 價金 − 手續費 − 交易稅 (the ledger's amounts).
function pairDetailHtml(pair) {
  const buyNet = Number(pair.buy_amount) + Number(pair.buy_fee);
  const sellNet = Number(pair.sell_amount) - Number(pair.sell_fee) - Number(pair.tax);
  const roi = pair.roi === null || pair.roi === undefined ? MISSING : ledgerTinted(percentText(pair.roi, 2), signedValueClass(pair.roi));
  return `<table class="ledger-pair"><thead><tr><th></th><th>買入</th><th>賣出</th></tr></thead><tbody>
          <tr><th>時間</th><td>${escapeHtml(legTime(pair.buy_ref))}</td><td>${escapeHtml(legTime(pair.sell_ref))}</td></tr>
          <tr><th>單價</th><td>${priceText(pair.buy_price)}</td><td>${priceText(pair.sell_price)}</td></tr>
          <tr><th>價金</th><td>${balanceText(buyNet)}</td><td>${balanceText(sellNet)}</td></tr>
          <tr><th>報酬率</th><td colspan="2">${roi}</td></tr></tbody></table>`;
}

/** A realized pair in `records` (an expandable record table): 股名, 股數 (`qtyClass`: its colour), 買價, 賣價, 損益, and
 * 買入 / 賣出 under it while it is open. */
export function ledgerPairRowHtml(pair, records, { key, selected = false, qtyClass = "" }) {
  const cells = `<td class="ledger-name">${escapeHtml(ledgerStockName(pair.code, pair.name))}</td><td>${ledgerTinted(qtyText(pair.qty), qtyClass)}</td><td>${priceText(pair.buy_price)}</td>
          <td>${priceText(pair.sell_price)}</td><td>${ledgerTinted(moneyText(pair.profit), signedValueClass(pair.profit))}</td>`;
  return records.rowHtml(key, cells, { rowClass: "ledger-row", className: selected ? "selected" : "" })
    + records.detailHtml(key, 5, () => pairDetailHtml(pair), { className: "ledger-detail" });
}
