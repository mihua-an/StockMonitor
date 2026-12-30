// 當沖's 一天的節奏: what followed what within a day -- how often, how soon after a loss, how much larger, and turning
// round. A day is read whole: both sides stand in it whichever side is counted elsewhere.
import { accountReviewGroupColumns } from "../../core/column_schemas.js";
import { emptyStateHtml } from "../../core/load_state_view.js";
import { minutesText, money, percentText, profit, ratioText } from "./account_format.js";
import { pageState } from "./account_state.js";
import { headHtml, linkHtml, panelHtml, rowHtml, segmentsHtml, tableHtml } from "./page_markup.js";
import { clockText, columnsHtml, dayTimelineHtml, dotRowsHtml } from "./review_charts.js";
import { TRAIT_KEY, axisMoney, half, inner, noteHtml, pick, pickedTraitHtml, relationsHtml, sideOf, tryHtml, wordsOf } from "./review_parts.js";

const state = pageState.daytrade;
const SHOWN_DAYS = 12;

function timelinePanel(data, width) {
  const reasons = Object.fromEntries(data.losses.discipline.map(({ key, label }) => [key, label])), shown = state.allDays ? data.busy_days : data.busy_days.slice(0, SHOWN_DAYS);
  const days = shown.map((day) => ({ date: day.date, profit: day.profit, amount: money(day.profit), on: state.pick === `day:${day.date}`, action: pick(`day:${day.date}`, day.date, day.pair_ids), reason: day.reason ? reasons[day.reason] || "還沒有走勢" : "",
    holdings: day.rounds.map((round) => ({ entry: round.entry, exit: round.exit, profit: round.profit, label: sideOf(round.direction)[0],
      tips: [`${round.code} ${round.name}　${sideOf(round.direction)}　${round.lots} 張`, `${clockText(round.entry)} → ${clockText(round.exit)}`, wordsOf(round.profit)] })) }));
  return panelHtml(`${headHtml("做多次的日子，每一次從進場到出場", '<span class="account-key"><i class="is-up"></i>賺<i class="is-down"></i>賠</span>')}
    ${days.length ? dayTimelineHtml(days, { width: inner(width) }) : emptyStateHtml("沒有一天做多次的日子")}
    ${data.busy_days.length > SHOWN_DAYS ? `<div class="account-finding-more">${linkHtml(state.allDays ? "只看最近的" : `全部 ${data.busy_days.length} 天`, "allDays")}</div>` : ""}`);
}

function afterPanel({ after, relations }, width) {
  const waiting = state.after === "wait", relation = relations.find(({ key }) => key === (waiting ? "rush" : "resize")), medians = relation.figures.map((figure) => figure.value);
  const text = waiting ? (value) => (value && value % 60 === 0 ? `${value / 60} 時` : `${value} 分`) : (value) => `${Number(value.toFixed(2))} 倍`, valueOf = (step) => (waiting ? step.wait : step.growth), high = Math.max(waiting ? 60 : 3, ...after.map(valueOf));
  const rows = [false, true].map((won, index) => {
    const steps = after.filter((step) => step.won === won), wins = steps.filter((step) => step.profit > 0).length;
    return { label: won ? "賺錢之後" : "賠錢之後", note: `${steps.length} 次，${wins} 次賺`, median: medians[index], dots: steps.map((step) => {
      const key = `step:${step.pair_ids[0]}`;
      return { key: step.pair_ids[0], x: valueOf(step), tone: step.profit > 0 ? "is-up" : "is-down", action: pick(key, `${step.date} ${step.code} ${step.name}`, step.pair_ids),
        tips: [`${step.date}　前次 ${wordsOf(step.previous)}`, `隔 ${minutesText(step.wait)}　投入 ${ratioText(step.growth)} 倍`, `下次 ${step.code} ${step.name} ${sideOf(step.direction)}　${wordsOf(step.profit)}`] };
    }) };
  });
  return panelHtml(`${headHtml(waiting ? "出場後隔多久再進場" : "下一次投入是前一次的幾倍", segmentsHtml("after", [["wait", "隔多久再進場"], ["growth", "放大幾倍"]], state.after))}
    ${dotRowsHtml(rows, { width: inner(width), high, text, ticks: (waiting ? [0, 5, 15, 30, 60, 120, 180] : [0, 0.5, 1, 2, 3, 5, 10]).filter((value) => value <= high), caption: waiting ? "出場後隔多久" : "投入金額是前一次的幾倍", reference: waiting ? null : 1 })}`);
}

export function rhythmTab(data, { width }) {
  const { behaviours, activity, traits } = data, trait = (wanted) => traits.find(({ key }) => key === wanted);
  const daily = (id, bands) => columnsHtml(bands.filter((band) => band.day_count).map((band) => {
    const key = `${id}:${band.label}`;
    return { key, label: band.label, value: band.expectancy, on: state.pick === key, action: pick(key, band.label, band.pair_ids), tips: [`一天 ${band.label}`, `${band.day_count} 天　賺錢日 ${percentText(band.win_rate)}`, `每天平均 ${wordsOf(band.expectancy)}`] };
  }), { width: half(width), height: 190, text: axisMoney });
  const reversals = behaviours.reversals.map((group) => {
    const key = `turn:${group.key}`;
    return rowHtml([group.label, group.count, profit(group.profit), profit(group.second_profit)], { attrs: group.pair_ids.length ? pick(key, group.label, group.pair_ids) : "", state: state.pick === key ? "is-on" : "", key });
  });
  return `${state.scope === "all" ? "" : noteHtml("上面兩張以外：多空一起算")}
    ${panelHtml(headHtml("當天的順序", TRAIT_KEY))}
    <div class="account-row is-traits">
      ${pickedTraitHtml(trait("order"), tryHtml({ on: ["rounds"], rounds: 2 }, "試試一天最多 2 次"))}
      ${pickedTraitHtml(trait("previous"), tryHtml({ on: ["losses"], losses: 1 }, "試試賠 1 次就停"))}
    </div>
    ${timelinePanel(data, width)}${afterPanel(data, width)}
    <div class="account-row">
      ${panelHtml(headHtml("一天做幾次，平均賺賠", `平均每天 ${ratioText(activity.avg_count)} 次`) + daily("count", activity.by_count))}
      ${panelHtml(headHtml("一天做幾張，平均賺賠", `平均每天 ${ratioText(activity.avg_lots)} 張`) + daily("lots", activity.by_lots))}
    </div>
    ${panelHtml(headHtml("賠錢後反手", linkHtml("看被軋時怎麼做", "goTo", JSON.stringify({ part: "squeeze" }))) + tableHtml(accountReviewGroupColumns("行為", "次數", ["反手那次"]), reversals))}
    ${relationsHtml(data.relations, ["many", "resize", "rush"])}`;
}
