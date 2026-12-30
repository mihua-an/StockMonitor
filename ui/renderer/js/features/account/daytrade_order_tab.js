// 當沖's 第幾筆: how the first, the second and the third trade of a day went, and how each went after a win or a loss
// before it (service/account/daytrade_order.py). Every card and row picks its trades below.
import { emptyStateHtml } from "../../core/load_state_view.js";
import { MISSING, percentText, profit } from "./account_format.js";
import { pageState } from "./account_state.js";
import { groupRowHtml, groupTradesHtml, isGroup, pickGroup } from "./daytrade_rows.js";
import { ledgerRead } from "./ledger_reads.js";
import { headHtml, panelHtml, pendingHtml } from "./page_markup.js";
import { countedParams, noteHtml, tilesHtml } from "./review_parts.js";

const said = (path) => [...path].map((result) => (result === "W" ? "賺" : "賠")).join(" → ");
const ORDINAL = ["第 1 筆", "第 2 筆", "第 3 筆"];

/** A group as a card that picks its trades: its win rate, and the figures under it. */
function cardHtml(key, title, { count, win_rate: rate, pair_ids: ids }, tiles) {
  return `<button type="button" class="account-panel account-card-pick${isGroup(key) ? " is-on" : ""}" data-morph-key="${key}" aria-pressed="${isGroup(key)}" ${count ? pickGroup(key, title, ids) : "disabled"}>${headHtml(title)}
    <span class="account-lead">${count ? percentText(rate) : MISSING}</span>${tilesHtml(tiles)}</button>`;
}

function placeCard(place) {
  return cardHtml(`place:${place.key}`, place.label, place, [["做了", `${place.count} 筆`], ["賺錢", `${place.wins} 筆`], ["賠錢", `${place.count - place.wins} 筆`], ["合計", profit(place.profit)]]);
}

function afterCard(item) {
  const next = ORDINAL[item.path.length], before = item.path.length === 1 ? `第 1 筆${said(item.path)}錢後` : `前兩筆 ${said(item.path)} 後`;
  return cardHtml(`after:${item.path}`, `${before}，${next}`, item, [["有再做", `${item.count} 天`], ["賺錢", `${item.wins} 筆`], ["賠錢", `${item.count - item.wins} 筆`], [`${next}合計`, profit(item.profit)], [`${ORDINAL.slice(0, item.path.length + 1).length} 筆加起來`, profit(item.whole)], ["沒有再做", `${item.stopped} 天`]]);
}

function lostPanel(items) {
  const most = Math.max(...items.flatMap((item) => [item.won.pair_ids.length ? item.wins : 0, item.count - item.wins]));
  const rows = items.flatMap((item) => [["won", "做對了", item.wins, item.won], ["lost", "也賠", item.count - item.wins, item.lost]].map(([result, words, count, group]) => {
    const key = `lost:${item.key}:${result}`, label = `${item.label}，${words}`;
    return groupRowHtml({ key, label, wide: true, count, most, unit: "天", share: item.count ? count / item.count : null, amount: group.whole, on: isGroup(key), action: pickGroup(key, `第 1 筆賠錢，第 2 筆${label}`, group.pair_ids) });
  }));
  return panelHtml(`${headHtml("第 1 筆賠錢，第 2 筆怎麼做", "兩筆加起來")}${rows.join("")}`);
}

function pathsPanel(title, paths) {
  const most = Math.max(...paths.map((path) => path.days));
  return panelHtml(`${headHtml(title, "加起來")}${paths.map((path) => { const key = `path:${path.path}`; return groupRowHtml({ key, label: said(path.path), count: path.days, most, unit: "天", amount: path.profit, on: isGroup(key), action: pickGroup(key, said(path.path), path.pair_ids) }); }).join("")}`);
}

export function orderTab(review, { width }) {
  const read = ledgerRead("daytradeOrder", "/daytrade-review/order", { ...countedParams(), scope: "" });
  if (read.state !== "ready") return pendingHtml(read);
  const { places, after, lost_next: lost, paths, pairs, days } = read.data, of = (size) => paths.filter(({ path }) => path.length === size), next = (size) => after.filter(({ path }) => path.length === size);
  if (!days) return emptyStateHtml("尚無當沖資料");
  return `${pageState.daytrade.scope === "all" ? "" : noteHtml("多空一起算")}<div class="account-row is-fourths">${places.map(placeCard).join("")}</div>
    <div class="account-row">${next(1).map(afterCard).join("")}</div>
    <div class="account-row is-paths">${lostPanel(lost)}${pathsPanel("第 1 筆 → 第 2 筆", of(2))}</div>
    <div class="account-row">${next(2).map(afterCard).join("")}</div>
    ${pathsPanel("第 1 筆 → 第 2 筆 → 第 3 筆", of(3))}
    ${groupTradesHtml(pairs, "全部的交易", review, width)}`;
}
