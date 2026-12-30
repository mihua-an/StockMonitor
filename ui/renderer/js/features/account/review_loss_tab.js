// 當沖's 賠錢的單: the losing stocks at the left (all, or those lost for one reason), the chosen one's losing trades at
// the right, and the chosen trade drawn through its day -- where the stop was, and what the market did meanwhile.
import { ACCOUNT_REVIEW_LOSS_COLUMNS } from "../../core/column_schemas.js";
import { emptyStateHtml } from "../../core/load_state_view.js";
import { MISSING, dayText, minutesText, price, profit, returnRate } from "./account_format.js";
import { pageState } from "./account_state.js";
import { countBarHtml } from "./daytrade_rows.js";
import { act, headHtml, linkHtml, pairEnds, pairKindHtml, panelHtml, rowHtml, stockHtml, tableHtml } from "./page_markup.js";
import { sharesHtml, tip } from "./review_charts.js";
import { wordsOf } from "./review_parts.js";
import { tradeDayHtml } from "./review_trade.js";

const state = pageState.daytrade;
const WAYS = [["market", "市場反向，還是只有這檔"], ["outcome", "抱到收盤，方向對不對"], ["discipline", "有沒有停損"]];
const SHORT = { all: "都反向", part: "一個反向", stock: "只有這檔", unknown: "沒有大盤", held: "還抱著", kept: "有守", inside: "沒碰到" };
/** The list's column beside the detail, the gap between them and the panel's padding (account.css .account-split). */
const BESIDE = { wide: 284 + 14 + 32, narrow: 230 + 14 + 32 };

const reasonOf = (losses) => WAYS.flatMap(([way]) => losses[way].map((group) => ({ ...group, id: `${way}:${group.key}` }))).find((group) => group.id === state.reason && group.count);

function reasonsHtml(losses, ticks) {
  return `<div class="account-row is-thirds">${WAYS.map(([way, title]) => panelHtml(headHtml(way === "discipline" ? `${title}（${ticks} Tick${state.slip === "0" ? "" : `，滑價 ${state.slip} Tick`}）` : title) + sharesHtml(losses[way].map((group) => (
    { label: group.label, count: group.count, profit: group.profit, note: profit(group.profit), on: state.reason === `${way}:${group.key}`, action: act("reason", `${way}:${group.key}`), tips: [group.label, `${group.count} 筆　${wordsOf(group.profit)}`] }))))).join("")}</div>`;
}

/** The losing stocks, the most lost first: each with how many of its trades lost. */
function stocksHtml(stocks, chosen, whole, title, tools) {
  const most = Math.max(...stocks.map((stock) => -stock.profit));
  return `<div class="account-panel account-stocks"><div class="account-stocks-tools">${headHtml(title, tools)}</div><div class="account-stocks-list">${stocks.map((stock) => `<button class="account-stocks-item${stock.code === chosen ? " is-on" : ""}" type="button" data-morph-key="${stock.code}" ${act("lossStock", stock.code)} ${tip(`賠錢 ${stock.count} 筆　${wordsOf(stock.profit)}`, `全部 ${whole.get(stock.code).all_count} 筆　${wordsOf(whole.get(stock.code).all_profit)}`)}>
    <span>${stockHtml(stock)}</span><span>${profit(stock.profit)}</span><span class="account-stocks-figures">${countBarHtml(0, -stock.profit, most)}<span>賠 ${stock.count} / ${whole.get(stock.code).all_count} 筆</span></span></button>`).join("")}</div></div>`;
}

export function lossPart({ losses, stop, pairs }, { width, narrow }) {
  if (!losses.count) return emptyStateHtml("沒有賠錢的當沖");
  const reason = reasonOf(losses), stocks = reason ? reason.stocks : losses.stocks, stock = stocks.find(({ code }) => code === state.lossStock) || stocks[0];
  const whole = new Map(losses.stocks.map((item) => [item.code, item])), every = whole.get(stock.code);
  const whys = new Map(losses.trades.map((why) => [why.id, why])), ids = new Set(stock.pair_ids), trades = pairs.filter((pair) => ids.has(pair.id)).sort((a, b) => a.profit - b.profit);
  const chosen = trades.find((pair) => String(pair.id) === state.lossTrade) || trades[0];
  const rows = trades.map((pair) => {
    const [entry, exit] = pairEnds(pair), why = whys.get(pair.id), said = (way) => (why ? SHORT[why[way]] : MISSING);
    return rowHtml([dayText(pair.realized_date), pairKindHtml(pair), `${entry.time} ${price(entry.price)}`, `${exit.time} ${price(exit.price)}`, minutesText(pair.hold_period), profit(pair.profit), returnRate(pair.roi), said("market"), said("discipline")],
      { attrs: act("lossTrade", pair.id), state: pair === chosen ? "is-on" : "", key: `loss:${pair.id}` });
  });
  return `${reasonsHtml(losses, stop.ticks)}
    <div class="account-split">${stocksHtml(stocks, stock.code, whole, reason ? `${reason.label}　${reason.count} 筆，${stocks.length} 檔` : `賠錢的 ${losses.count} 筆，${stocks.length} 檔`, reason ? linkHtml("看全部", "reason") : profit(losses.profit))}<div class="account-column">
      ${panelHtml(tradeDayHtml(chosen, whys.get(chosen.id), stop.ticks, width - (narrow ? BESIDE.narrow : BESIDE.wide)))}
      ${panelHtml(`${headHtml(`${stockHtml(stock)}　賠 ${trades.length} 筆`, `<span>這檔全部 ${every.all_count} 筆　${profit(every.all_profit)}</span>`)}${tableHtml(ACCOUNT_REVIEW_LOSS_COLUMNS, rows)}`)}</div></div>`;
}
