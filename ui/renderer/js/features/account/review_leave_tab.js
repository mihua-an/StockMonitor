// 當沖's 停損試算: one rule for when to leave, over one kind of trades, at every value it can take
// (service/account/daytrade_holding.py) -- a stop, a time, or a winner held on, 多單 and 空單 each for itself.
import { ACCOUNT_REVIEW_HOLD_COLUMNS } from "../../core/column_schemas.js";
import { emptyStateHtml } from "../../core/load_state_view.js";
import { dayText, minutesText, money, percentText, price, profit } from "./account_format.js";
import { pageState } from "./account_state.js";
import { KIND_LABELS, headHtml, linkHtml, pairEnds, pairKindHtml, panelHtml, scrolledHtml, segmentsHtml, stockCell } from "./page_markup.js";
import { dateLinesHtml, minuteLinesHtml } from "./review_charts.js";
import { RULE_KEY, ruleBarsHtml } from "./course_tabs.js";
import { barText, chosenAt, everyValueHtml, inTicks, leavingHtml, planOf, sayWay, shortWay, valueAct, valuesOf } from "./review_leaving.js";
import { axisMoney, half, inner, isPicked, moreOf, pick, tilesHtml, triedHtml, tryHtml } from "./review_parts.js";
import { tradeTableHtml } from "./review_trade.js";

const state = pageState.daytrade;
const SHOWN = 15;
const heldText = (minutes) => minutesText(minutes === null ? null : Math.round(minutes));
const stepText = (minutes) => (minutes === null ? "收盤" : minutesText(minutes));

/** The chosen rule at one value: what it makes of the group, where that comes from, and what it makes of every trade. */
function leavePanels(groups, steps, width) {
  const { way } = state, group = groups.find(({ key }) => key === state.held), rows = group.ways[way], at = chosenAt(valuesOf(steps)), row = rows[at], whole = groups[0].ways[way][at], every = inTicks(way) ? 5 : 2;
  const head = panelHtml(headHtml("看哪一種單", scrolledHtml(segmentsHtml("held", groups.map(({ key, label, count }) => [key, `${label} ${count}`]), state.held))));
  if (!group.count) return head + panelHtml(emptyStateHtml("沒有這種單"));
  const chart = panelHtml(`${headHtml(`${group.label}：${sayWay(way, row.value)}，比實際差多少`, RULE_KEY)}${ruleBarsHtml(rows.map((item, index) => ({ key: index, label: index === at || ((index + 1) % every === 0 && Math.abs(index - at) > 1) ? barText(way, item.value) : "", better: item.better.change, worse: item.worse.change, on: index === at, action: valueAct(way, item.value, index),
    tips: [shortWay(way, item.value), `比實際 ${moreOf(item.change)}`, `多拿回 ${money(item.better.change)}（${item.better.count} 筆）`, `會少掉 ${money(item.worse.change)}（${item.worse.count} 筆）`, `提早出場 ${item.count} 筆　原本賺 ${item.by_actual.win.count} 筆`] })), { width: inner(width), height: 260 })}`);
  const rule = sayWay(way, row.value);
  const { loss, win } = row.by_actual, { better, worse, again } = row;
  const part = (key, title, item) => `<button type="button" class="account-relation${isPicked(`cut-${key}`)}" data-morph-key="cut-${key}" ${item.count ? pick(`cut-${key}`, `${group.label}，${rule}：${title}`, item.pair_ids) : "disabled"}><span class="account-relation-head"><b>${title}</b></span>
    ${tilesHtml([["提早出場", item.count ? `${item.count} 筆，${percentText(item.count / row.count, 0)}` : "0 筆"], ...("change" in item ? [["比實際", profit(item.change)]] : [])])}</button>`;
  return `${head}${chart}<div class="account-row">
      ${panelHtml(`${headHtml(rule, tryHtml(planOf(row.value)))}<div class="account-lead">${profit(row.profit)}</div>${tilesHtml([["實際", profit(group.actual)], ["比實際", profit(row.change)], ["提早出場", `${row.count} 筆`], ["前半段日子比實際", profit(row.first_half)], ["後半段日子比實際", profit(row.second_half)], ["拿掉最好的 5 筆", profit(row.without_best)]])}`)}
      ${panelHtml(`${headHtml("提早出場的那些，實際最後")}${part("loss", "賠錢的", loss)}${part("win", "賺錢的", win)}`)}
    </div>
    <div class="account-row is-thirds">${panelHtml(part("better", "停了多拿回", better))}${panelHtml(part("worse", "停了會少掉", worse))}${panelHtml(part("again", "停了之後，股價又回到賺錢", again))}</div>${group.known.includes(way) ? "" : panelHtml(`${headHtml("同一個規則用在全部的單")}${tilesHtml([["比實際", profit(whole.change)], ["拿掉最好的 5 筆", profit(whole.without_best)]])}`)}`;
}

function stopCurvePanel({ stop }, width) {
  const row = stop.rows[state.stop - 1];
  return panelHtml(`${headHtml(`全部的單守 ${row.ticks} Tick 停損，損益怎麼走`, '<span class="account-key"><i></i>實際<i class="is-other"></i>守停損</span>')}${tilesHtml([["實際勝率", percentText(stop.actual_win_rate)], ["守停損的勝率", percentText(row.win_rate)], ["守停損最大一筆虧損", profit(row.biggest_loss)]])}
    ${dateLinesHtml(stop.dates, [{ name: "實際", className: "", values: stop.curve }, { name: "守停損", className: "is-other", values: row.curve }], { width: inner(width), height: 240, text: axisMoney, empty: "有走勢的日子還不到 2 天" })}`);
}

// ---- a winner held on: a long and a short run on differently, so they are never added up

function longerPanel(side, steps, width) {
  const at = chosenAt(steps), row = side.rows[at], last = side.rows.length, line = (name, className, key) => ({ name, className, points: [[0, side.actual], ...side.rows.map((item, index) => [index + 1, item[key]])] });
  if (!side.count) return panelHtml(`${headHtml(KIND_LABELS[side.key])}${emptyStateHtml("沒有賺錢的單")}`);
  const chosen = row.minutes === null ? "抱到收盤" : `多抱 ${stepText(row.minutes)}`;
  return panelHtml(`${headHtml(`${KIND_LABELS[side.key]}　${chosen}`, row.minutes === null ? "" : tryHtml(planOf(row.minutes, [side.key])))}<div class="account-lead">${profit(row.profit)}</div>
    ${tilesHtml([["現在平均抱", heldText(side.held.average)], ["現在中間那一筆", heldText(side.held.middle)], ["多抱後平均", heldText(row.held)]])}
    ${tilesHtml([["賺錢的單", `${side.count} 筆`], ["實際", profit(side.actual)], ["比實際", profit(row.change)], ["賺更多", `${row.better} 筆`], ["賺變少", `${row.less} 筆`], ["變成賠錢", `${row.turned} 筆`], ["拿掉最好的 5 筆", profit(row.without_best)]])}
    ${headHtml("每個時間比實際差多少")}${everyValueHtml(steps, (index) => side.rows[index].change, (index) => [`變多 ${side.rows[index].better} 筆　變少 ${side.rows[index].less} 筆`, `變賠錢 ${side.rows[index].turned} 筆`], { width, height: 190 })}
    ${headHtml("那段時間裡最多和最少", '<span class="account-key"><i class="is-up"></i>最多<i></i>抱到那時<i class="is-down"></i>最少</span>')}${minuteLinesHtml([line("最多", "is-up", "best"), line("抱到那時", "", "profit"), line("最少", "is-down", "worst")],
    { width, height: 210, held: [at + 1, at + 1], span: [0, last], ticks: [0, 8, 14, 20, 26, last], tickText: (place) => (place === 0 ? "出場時" : stepText(side.rows[place - 1].minutes)), text: axisMoney })}`);
}

function winnersPanel(data, width) {
  const { pairs, holding: { longer }, behaviours } = data, byId = new Map(pairs.map((pair) => [pair.id, pair])), shown = state.allHeld ? longer.trades : longer.trades.slice(0, SHOWN), index = chosenAt(longer.steps), [kept, left] = behaviours.exits;
  const rows = shown.map((item) => {
    const pair = byId.get(item.id), exit = pairEnds(pair)[1];
    return [pair, [dayText(pair.realized_date), stockCell(pair), pairKindHtml(pair), minutesText(pair.hold_period), `${exit.time} ${price(exit.price)}`, profit(pair.profit), profit(item.held[index]), profit(item.best[index]), profit(item.worst[index])]];
  });
  return panelHtml(`${headHtml("賺錢的每一筆")}${tilesHtml([["出場後股價還多走的，比賺到的多", money(left.missed), left.count], ["比賺到的少", money(kept.missed), kept.count]])}${tradeTableHtml("held", ACCOUNT_REVIEW_HOLD_COLUMNS, rows, data, width, { empty: "沒有賺錢的當沖" })}
    ${longer.trades.length > SHOWN ? `<div class="account-finding-more">${linkHtml(state.allHeld ? "只看最近的" : `全部 ${longer.trades.length} 筆`, "allHeld")}</div>` : ""}`);
}

export function leavePart(data, { width }) {
  const { longer, cut } = data.holding, { way } = state;
  if (!cut[0].count) return panelHtml(emptyStateHtml("還沒有走勢，先補齊走勢才能試算"));
  const sides = longer.sides.filter(({ key }) => state.scope === "all" || key === state.scope);
  return `${leavingHtml(longer.steps)}
    ${way === "longer" ? `<div class="account-row${sides.length > 1 ? "" : " is-single"}">${sides.map((side) => longerPanel(side, longer.steps, sides.length > 1 ? half(width) : inner(width))).join("")}</div>${winnersPanel(data, width)}` : leavePanels(cut, longer.steps, width)}
    ${way === "stop" ? stopCurvePanel(data, width) : ""}
    ${triedHtml(data.coverage)}`;
}
