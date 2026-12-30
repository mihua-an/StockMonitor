// 當沖's 總覽: what every way of dividing the trades made, the largest loss or the largest gain first; the chosen one's
// figures beside it, on its way to the page that looks at it closer and to 調整試算, over every trade as a dot; and the
// figures over time.
import { emptyStateHtml } from "../../core/load_state_view.js";
import { escapeHtml } from "../../core/utility.js";
import { minutesText, percentText, profit } from "./account_format.js";
import { pageState } from "./account_state.js";
import { act, headHtml, linkHtml, panelHtml, scrolledHtml, segmentsHtml } from "./page_markup.js";
import { dateLinesHtml, holdScatterHtml } from "./review_charts.js";
import { inner, pairTips, pick, picked, tilesHtml, tryHtml } from "./review_parts.js";
import { wirePlan } from "./review_plan_tab.js";

const state = pageState.daytrade;
const SHOWN = 15;
const METRICS = { loss_size: "賠錢賠多少", loss_hold: "賠錢抱多久", big_loss: "大賠比例", held: "沒有停損", worst: "最慘一筆", win_rate: "勝率", win_size: "賺錢賺多少", result: "平均報酬" };

/** Where a group is looked at closer. */
function placeOf({ key, value }) {
  if (key === "held") return { part: "stops", held: value, way: "losing" };
  if (key === "stop") return { part: "squeeze" };
  return key === "order" || key === "previous" ? { part: "rhythm", pick: `trait:${key}:${value}` } : { part: "entry", like: { [key]: value } };
}

/** What the change that keeps out of a group would have made beyond what was made. */
const NET = { stop: "這些都有停損的話，比實際", cut: "這些到時間就出場的話，比實際", avoid: "這些都不做的話，比實際", rounds: "這些都不做的話，比實際", losses: "這些都不做的話，比實際" };

const idOf = ({ key, value }) => `group:${key}:${value}`;

function groupHtml(group, most, shown) {
  const { label, count, profit: made, pair_ids: ids } = group, id = idOf(group);
  pick(id, label, ids);
  return `<button type="button" class="account-group${shown ? " is-on" : ""}" aria-pressed="${shown}" data-morph-key="${id}" ${act("group", id)}><span>${label}</span><i class="${made < 0 ? "is-down" : "is-up"}" style="width:${Math.max(1, Math.round(Math.abs(made) / most * 100))}%"></i><span>${count} 筆</span><b>${profit(made)}</b></button>`;
}

function groupPanel(group) {
  const { label, count, wins, days, average, plan, net } = group;
  return panelHtml(`${headHtml(`${label}　${days} 天`, linkHtml("看細節", "goTo", JSON.stringify(placeOf(group))))}
    ${tilesHtml([["合計", profit(group.profit)], ["平均一筆", profit(average)], ["勝率", percentText(wins / count)], ["交易", `${count} 筆`], ["賺錢", `${wins} 筆`], ["賠錢", `${count - wins} 筆`]])}
    ${net === null ? "" : `<div class="account-group-net"><span>${NET[plan.on]}</span><b>${profit(net)}</b>${tryHtml(wirePlan(plan))}</div>`}`);
}

function trendPanel({ periods, metrics }, width) {
  const metric = metrics.find(({ key }) => key === state.metric), text = (value) => (metric.kind === "minutes" ? minutesText(Math.round(value)) : `${value < 0 ? "-" : ""}${percentText(value)}`);
  const bands = periods.map((period, index) => ({ start: period.start, end: index < periods.length - 1 ? periods[index + 1].start : period.end, latest: index === periods.length - 1,
    label: metric.values[index] === null ? "" : text(metric.values[index]) }));
  return panelHtml(`${headHtml(`${metric.label}（每一點是最近 30 筆）`, scrolledHtml(segmentsHtml("metric", metrics.map(({ key }) => [key, METRICS[key]]), state.metric)))}
    ${dateLinesHtml(metric.trend.map((point) => point.date), [{ name: METRICS[metric.key], className: "", values: metric.trend.map((point) => point.value) }],
    { width: inner(width), height: 230, text, bands, start: periods[0].start, empty: metric.key === "held" ? "有走勢的賠錢交易還不到 30 筆，補齊走勢後才畫得出來" : "交易還不到 30 筆" })}`);
}

export function overviewTab({ relations, pairs, progress, total, groups }, { width, narrow }) {
  const hold = Object.fromEntries(relations.find(({ key }) => key === "hold").figures.map((figure) => [figure.label, figure.value]));
  const losing = state.groups === "loss", ordered = losing ? groups.filter((group) => group.profit < 0) : groups.filter((group) => group.profit > 0).reverse(), shown = state.allGroups ? ordered : ordered.slice(0, SHOWN);
  // The one looked at closer: the last chosen, else the first.
  const most = Math.max(...ordered.map((group) => Math.abs(group.profit))), closer = ordered.find((group) => idOf(group) === state.group) || ordered[0], list = shown.map((group) => groupHtml(group, most, group === closer)).join("");
  const points = pairs.filter((pair) => pair.hold_period !== null).map((pair) => { pick(`pair:${pair.id}`, `${pair.realized_date} ${pair.code} ${pair.name}`, [pair.id]); return { id: pair.id, x: pair.hold_period, y: pair.roi, tips: pairTips(pair) }; });
  const chosen = picked(), chart = narrow ? width : width - 14 - Math.floor((width - 14) * 0.46);
  const marks = [["賺錢抱", "一般賺錢單", "is-up"], ["賠錢抱", "一般賠錢單", "is-down"]].filter(([key]) => hold[key] !== null).map(([key, label, tone]) => ({ x: hold[key], label: `${label} ${minutesText(hold[key])}`, tone })).sort((a, b) => a.x - b.x);
  return `<div class="account-panel account-total"><div class="account-lead">${profit(total.profit)}</div>${tilesHtml([["交易", `${pairs.length} 筆`], ["天數", `${total.days} 天`], ["賺錢", `${total.wins} 筆`], ["賠錢", `${pairs.length - total.wins} 筆`], ["勝率", percentText(total.wins / pairs.length)], ["平均一筆", profit(total.profit / pairs.length)]])}</div>
    <div class="account-row is-ranking">
      ${panelHtml(`${headHtml("哪些交易賺賠最多", segmentsHtml("groups", [["loss", "賠最多"], ["win", "賺最多"]], state.groups))}${list || emptyStateHtml(losing ? "沒有合計賠錢的分類" : "沒有合計賺錢的分類")}
        ${ordered.length > SHOWN ? `<div class="account-finding-more">${linkHtml(state.allGroups ? "只看前面的" : `全部 ${ordered.length} 項`, "allGroups")}</div>` : ""}`)}
      <div class="account-column">${closer ? groupPanel(closer) : ""}
        ${panelHtml(`${headHtml(chosen ? `${escapeHtml(chosen.label)}　${chosen.ids.length} 筆` : "每一筆：抱多久、賺賠多少", chosen ? linkHtml("看全部", "pick") : "")}
        ${holdScatterHtml(points, { width: inner(chart), height: closer ? 400 : 560, lit: chosen ? new Set(chosen.ids) : null, marks })}`)}</div>
    </div>
    ${trendPanel(progress, width)}`;
}
