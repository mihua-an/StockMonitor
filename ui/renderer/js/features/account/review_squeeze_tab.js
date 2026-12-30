// 當沖's 被軋時怎麼做: what to do when a trade goes against its entry -- out, held on, added to or turned round
// from the same minute, and the same by what could be seen then (service/account/daytrade_squeeze.py).
import { ACCOUNT_REVIEW_SQUEEZE_COLUMNS, ACCOUNT_REVIEW_SQUEEZED_COLUMNS } from "../../core/column_schemas.js";
import { emptyStateHtml } from "../../core/load_state_view.js";
import { dayText, minutesText, money, price, profit } from "./account_format.js";
import { pageState } from "./account_state.js";
import { act, headHtml, linkHtml, pairKindHtml, panelHtml, rowHtml, segmentsHtml, stockCell, tableHtml } from "./page_markup.js";
import { columnsHtml, momentText } from "./review_charts.js";
import { axisMoney, inner, pick, tilesHtml, triedHtml, tryHtml, wordsOf } from "./review_parts.js";
import { stopTicksHtml } from "./review_leaving.js";
import { tradeTableHtml } from "./review_trade.js";

const state = pageState.daytrade;
const SHOWN = 15;
const WAYS = { stop: "停損出場", hold: "照原本方向抱著", add: "照原本方向加碼一倍", turn: "停損後反過來做" };
const REVERSE = { exit: "原本出場時平掉", close: "抱到收盤", stop: "再碰到停損就出場", flip: "每次碰到都再反手" };
const untilText = (minutes) => (minutes === null ? "收盤" : `${minutesText(minutes)}後`);

function wayPanel({ key, profit: made, extra, wins, losses, worst, deepest, without_best: rest, first_half: first, second_half: second }, ticks) {
  const beyond = key === "stop" ? [] : [["比停損", profit(extra)], ["比停損，前半段日子", profit(first)], ["比停損，後半段日子", profit(second)], ["比停損，拿掉最好的 5 筆", profit(rest)]];
  return panelHtml(`${headHtml(WAYS[key], key === "stop" ? tryHtml({ on: ["stop"], stop: ticks }) : key === "turn" ? tryHtml({ on: ["stop", "turn"], stop: ticks, turn: "close" }) : "")}<div class="account-lead">${profit(made)}</div>
    ${tilesHtml([["賺錢", `${wins} 筆`], ["賠錢", `${losses} 筆`], ["最慘一筆", profit(worst)], ["過程中最多賠", profit(deepest)], ...beyond])}`);
}

function conditionRows({ key, label, values }, minutes) {
  return values.filter((value) => value.count).map((value, index) => {
    const id = `squeeze:${key}:${value.key}`;
    return rowHtml([index ? "" : label, value.label, `${value.count} 筆`, `${value.days} 天`, ...["hold", "add", "turn"].flatMap((way) => [profit(value[way].average), `${value[way].better} 筆`])],
      { attrs: pick(id, `被軋時${label}${value.label}（看到${untilText(minutes)}）`, value.pair_ids), state: state.pick === id ? "is-on" : "", key: id });
  });
}

function reversePanel({ stop }, ticks, width) {
  const chosen = stop.rows.find((row) => row.ticks === ticks), turned = chosen.reverse[state.reverse], { loss, win } = turned.by_actual;
  const bars = stop.rows.map((row) => ({ key: row.ticks, label: row.ticks, value: row.reverse[state.reverse].made, on: row === chosen, faded: row !== chosen, action: act("stop", row.ticks),
    tips: [`停損 ${row.ticks} Tick 反手`, `${row.reverse[state.reverse].pairs} 筆　賺錢 ${row.reverse[state.reverse].wins} 筆`, `反手合計 ${wordsOf(row.reverse[state.reverse].made)}`] }));
  return panelHtml(`${headHtml("反過來做之後，怎麼出場", segmentsHtml("reverse", Object.entries(REVERSE), state.reverse))}
    ${tilesHtml([["反手賺錢", `${turned.wins} 筆`], ["反手沒賺", `${turned.pairs - turned.wins} 筆`], ["反手那邊合計", profit(turned.made)], ["拿掉最賺的 5 筆", profit(turned.without_best)], ["原本會賠的，反手那邊", profit(loss.made), loss.count], ["原本會賺回來的，反手那邊", profit(win.made), win.count]])}
    ${headHtml("每一種停損，反手那邊合計")}${columnsHtml(bars, { width, height: 200, text: axisMoney, everyLabel: 5 })}`);
}

function tradesPanel(data, at, width) {
  const { trades, ticks } = data.squeeze, byId = new Map(data.pairs.map((pair) => [pair.id, pair])), shown = state.allStopped ? trades : trades.slice(0, SHOWN);
  const rows = shown.map((item) => {
    const pair = byId.get(item.id), made = item.made[at];
    return [pair, [dayText(pair.realized_date), stockCell(pair), pairKindHtml(pair), `${momentText(item.minute)} ${price(item.price)}`, profit(pair.profit), ...Object.keys(WAYS).map((way) => profit(made[way]))]];
  });
  return panelHtml(`${headHtml(`被軋 ${ticks} Tick 的 ${trades.length} 筆`)}${tradeTableHtml("squeezed", ACCOUNT_REVIEW_SQUEEZED_COLUMNS, rows, data, width, { empty: "沒有被軋到這麼多的交易" })}
    ${trades.length > SHOWN ? `<div class="account-finding-more">${linkHtml(state.allStopped ? "只看最近的" : `全部 ${trades.length} 筆`, "allStopped")}</div>` : ""}`);
}

export function squeezePart(data, { width }) {
  const { squeeze } = data, at = state.until, until = squeeze.until[at], choose = headHtml("過多久看結果", segmentsHtml("until", squeeze.until.map(({ minutes }, index) => [String(index), untilText(minutes)]), String(at)));
  if (!squeeze.count) return `${stopTicksHtml("被軋幾 Tick")}${panelHtml(emptyStateHtml("沒有被軋到這麼多的交易"))}`;
  const rows = until.conditions.flatMap((condition) => conditionRows(condition, until.minutes)), ways = until.ways.map((way) => wayPanel(way, squeeze.ticks));
  return `${stopTicksHtml("被軋幾 Tick")}
    ${panelHtml(`${choose}${tilesHtml([["被軋的單", `${squeeze.count} 筆`], ["實際最後賺", `${squeeze.wins} 筆`], ["實際最後賠", `${squeeze.count - squeeze.wins} 筆`], ["實際損益", profit(squeeze.actual)], ["平均每筆投入", money(squeeze.invested)], ["加碼一倍再拿出", money(squeeze.added)]])}`)}
    <div class="account-row">${ways.slice(0, 2).join("")}</div><div class="account-row">${ways.slice(2).join("")}</div>
    ${panelHtml(`${headHtml("被軋時看到的情況，平均一筆比停損差多少")}${tableHtml(ACCOUNT_REVIEW_SQUEEZE_COLUMNS, rows)}`)}
    ${reversePanel(data, squeeze.ticks, inner(width))}
    ${tradesPanel(data, at, width)}
    ${triedHtml(data.coverage)}`;
}
