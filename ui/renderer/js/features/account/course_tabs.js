// 當沖's parts that follow the trades minute by minute (service/account/daytrade_progress.py): 每一筆; 出方向 and 個股; 多久賺錢,
// 賺賠過程, 進場後走勢, 盤中走勢, 當時賺賠, 賺回來 and 一路賺賠; and 後續走勢. Every figure and every bar opens the trades it is
// counted from.
import { ACCOUNT_COURSE_COLUMNS } from "../../core/column_schemas.js";
import { emptyStateHtml } from "../../core/load_state_view.js";
import { MISSING, dayText, minutesText, percentText, profit } from "./account_format.js";
import { accountHooks, pageState } from "./account_state.js";
import { areasHtml, bandsHtml, betterWorseHtml, dayTotalHtml, shareLinesHtml, smallMinutesHtml } from "./course_charts.js";
import { ledgerRead } from "./ledger_reads.js";
import { act, headHtml, linkHtml, pairKindHtml, panelHtml, pendingHtml, segmentsHtml, stockCell, stockHtml } from "./page_markup.js";
import { clockText, tip } from "./review_charts.js";
import { chosenAt, leavingHtml, sayWay, sliderHtml, valuesOf } from "./review_leaving.js";
import { FIRST_LABELS, axisMoney, countedParams, inner, isPicked, noteHtml, pick, shareKeyHtml, slipParams, waitText, wordsOf } from "./review_parts.js";
import { tradeTableHtml } from "./review_trade.js";

const state = pageState.daytrade;
const SHOWN = 30, STOCKS_SHOWN = 20, TALL = 380, REST_MS = 300;
/** Fewer trades than this at a minute make no share worth drawing. */
const ENOUGH = 5;
const WITHIN = [["10", "10 分"], ["30", "30 分"], ["60", "1 小時"], ["270", "全部"]];
const ORDERS = { date: "照日期", loss: "賠最多", win: "賺最多", slow: "最慢賺錢", held: "抱最久" };
/** Each way of setting off and of the whole course: its tone and how strong it is drawn. */
const FIRST_TONES = { up: ["is-up", 88], brief: ["is-down", 38], bit: ["is-down", 62], straight: ["is-down", 92] };
const KIND_TONES = { right: ["is-up", 88], right_wrong_right: ["is-up", 62], right_wrong: ["is-down", 38], wrong_right: ["is-up", 38], wrong_right_wrong: ["is-down", 62], wrong: ["is-down", 92] };
const BAND_STRENGTHS = [86, 70, 56, 44, 34, 26];
let resting = 0;

const shareOf = (count, of) => (of ? percentText(count / of, 0) : MISSING);
/** A share in a hint: what of, how much of it, and the trades. */
const shareTip = (label, count, of) => (of ? `${label} ${shareOf(count, of)}（${count}/${of}）` : "");
/** A line that is of neither side: white. */
const LINE = "";
const layoutOf = (width) => ({ width: inner(width), height: TALL });
const WON_LOST = [["is-up", "賺錢的單"], ["is-down", "賠錢的單"]];
const courseHtml = (content) => `<div class="account-course">${content}</div>`;

/** Figures that open their trades: {key, label, value, count, of, ids}. */
function figuresHtml(items) {
  return `<div class="account-facts" style="--account-facts-across:${items.length > 6 ? Math.ceil(items.length / 2) : items.length}">${items.map(({ key, label, value, count, of, ids }) => `<button type="button" class="account-fact${isPicked(`fact:${key}`)}" data-morph-key="fact:${key}" ${ids.length ? pick(`fact:${key}`, label, ids) : "disabled"}><span>${label}</span><b>${value}</b><i>${of === undefined ? count : `${count} / ${of}`} 筆</i></button>`).join("")}</div>`;
}
const shareFigure = (key, label, group, of) => ({ key, label, value: shareOf(group.count, of), count: group.count, of, ids: group.pair_ids });

// ---- the minute looked at, the same on every part that has one

const longest = { earn: 120, flow: 270, usual: 270, stood: 120, again: 180, settled: 60, after: 270 };
const minuteOf = (part) => Math.min(state.minute, longest[part], ["flow", "usual", "after"].includes(part) ? state.within : Infinity);

function minuteHtml(part, label) {
  const within = ["flow", "usual", "after"].includes(part), most = within ? Math.min(longest[part], state.within) : longest[part];
  return panelHtml(`${within ? headHtml(label, segmentsHtml("within", WITHIN, String(state.within))) : ""}${sliderHtml("minute", within ? "看哪一分鐘" : label, `第 ${minuteOf(part)} 分`, minuteOf(part), 1, most)}`);
}
const chooseMinute = (minute) => (minute ? act("minute", minute) : "");

/** Drawn at once; the trades of the minute are asked for once it rests. */
function setMinute(value) {
  state.minute = Number(value);
  if (state.pick.startsWith("fact:")) state.pick = "";
  clearTimeout(resting);
  resting = setTimeout(() => { state.askedMinute = state.minute; accountHooks.redraw(); }, REST_MS);
}

/** The answer 出方向 to 一路賺賠 are drawn from, at the minute that `part` looks at. */
function progressRead(part) {
  const at = part in longest ? Math.min(state.askedMinute, longest[part]) : 60;
  return ledgerRead("daytradeProgress", "/daytrade-review/progress", { ...countedParams(), at });
}
const withProgress = (part, draw) => (review, layout) => {
  const read = progressRead(part);
  if (read.state !== "ready") return pendingHtml(read);
  if (!read.data.count) return panelHtml(emptyStateHtml("還沒有走勢，先補齊走勢才看得到"));
  return courseHtml(draw(read.data, layout, review));
};

// ---- 每一筆

/** One way of dividing the trades as a bar; a part of it leaves only its trades. */
function splitHtml({ key, title, values }) {
  const tones = { first: FIRST_TONES, kind: KIND_TONES }[key], bands = BAND_STRENGTHS.length, sided = values.length > bands && !tones;
  // The times of a side one after another, each side in its colour.
  const drawn = values.map((value, index) => ({ ...value, tone: tones ? tones[value.key] : [sided ? (index < bands ? "is-up" : "is-down") : "", BAND_STRENGTHS[index % bands]] })).filter(({ count, key: value }) => count || state.splits[key] === value);
  if (!drawn.length) return "";
  return `<div class="account-split-row" data-morph-key="split:${key}"><span>${title}</span><div class="account-split-bar">${drawn.map(({ key: value, label, count, tone: [tone, strength] }) => {
    const on = state.splits[key] === value;
    return `<button type="button" class="${on ? "is-on" : ""}" aria-pressed="${on}" style="flex-grow:${Math.max(count, 1)}" data-morph-key="${key}:${value}" ${act("split", `${key}|${value}`)} ${tip(`${label}　${count} 筆`)}><i class="is-share ${tone}" style="--account-share:${strength}%"></i><span><b>${count} 筆</b> ${label}</span></button>`;
  }).join("")}</div></div>`;
}

const COURSE_LABELS = { right: "一路對", right_wrong_right: "對→錯→對", right_wrong: "對→錯", wrong_right: "錯→對", wrong_right_wrong: "錯→對→錯", wrong: "一路錯" };

/** What came of a trade after it had gone wrong, or after it had been right. */
function turnedText({ took, stay, touched, wrong_at: wrong, kind }) {
  if (stay !== null) return `賺 ${waitText(stay)}又賠`;
  if (!kind.endsWith("right")) return touched ? "短暫賺過" : "沒賺過";
  if (took !== null) return `賠 ${waitText(took)}才賺錢`;
  return wrong === null ? "沒再變錯" : `第 ${waitText(wrong)}變錯`;
}

export function everyTab(review, { width, narrow }) {
  const read = ledgerRead("daytradeEvery", "/daytrade-review/every", { ...countedParams(), ...state.splits });
  if (read.state !== "ready") return pendingHtml(read);
  const { splits, shares, trades } = read.data, byId = new Map(review.pairs.map((pair) => [pair.id, pair]));
  // While the choice of trades changes, one of the two answers can still be the former choice's: what both hold is listed.
  const known = trades.filter(({ id }) => byId.has(id)).map((course) => [byId.get(course.id), course]), by = {
    date: ([a], [b]) => (a.realized_date === b.realized_date ? b.entry_minute - a.entry_minute : a.realized_date < b.realized_date ? 1 : -1), loss: ([a], [b]) => a.profit - b.profit, win: ([a], [b]) => b.profit - a.profit,
    slow: ([, a], [, b]) => (b.took ?? -1) - (a.took ?? -1), held: ([a], [b]) => b.hold_period - a.hold_period }[state.order];
  const ordered = known.sort(by), shown = state.allEvery ? ordered : ordered.slice(0, SHOWN), chosen = Object.keys(state.splits).length, small = { width: narrow ? 120 : 260, height: 26 };
  const rows = shown.map(([pair, course]) => [pair, [dayText(pair.realized_date), stockCell(pair), pairKindHtml(pair), `<td class="account-minutes-cell">${smallMinutesHtml(course, small)}</td>`, `${course.first_at === null ? "" : `${waitText(course.first_at)}　`}${FIRST_LABELS[course.first]}`, turnedText(course), COURSE_LABELS[course.kind], minutesText(pair.hold_period), profit(pair.profit)]]);
  return courseHtml(`${panelHtml(`${headHtml(`全部 ${review.coverage.covered} 筆`)}${figuresHtml(shares.map((share) => ("minutes" in share ? { ...share, value: waitText(share.minutes), ids: share.pair_ids } : shareFigure(share.key, share.label, share, share.of))))}`)}
    ${panelHtml(`${headHtml("點一種，下面只列那些", chosen ? linkHtml("看全部", "splitNone") : "")}<div class="account-splits">${splits.map(splitHtml).join("")}</div>`)}
    ${panelHtml(`${headHtml(`每一筆　${ordered.length} 筆`, segmentsHtml("order", Object.entries(ORDERS), state.order))}${tradeTableHtml("every", ACCOUNT_COURSE_COLUMNS, rows, review, width, { empty: "沒有符合的交易" })}
      ${ordered.length > SHOWN ? `<div class="account-finding-more">${linkHtml(state.allEvery ? "只看前面的" : `全部 ${ordered.length} 筆`, "allEvery")}</div>` : ""}`)}
    ${noteHtml("賺：扣費稅後 > 0　／　賠：超過買賣價差　／　滿 1 分鐘才算")}`);
}

// ---- 進場: 出方向, 個股

export const directionTab = withProgress("direction", ({ count, setting_off: off }, { width }) => {
  const [won, lost] = off.results, tick = (value) => (value ? `${value} 分` : "0"), order = ["up", "brief", "bit", "straight"], byKey = new Map(off.firsts.map((item) => [item.key, item]));
  const waiting = off.steps.map((_step, index) => count - order.reduce((sum, key) => sum + off.gone[key][index], 0));
  const layer = (key) => { const item = byKey.get(key); return { label: `${item.label}`, tone: FIRST_TONES[key][0], strength: FIRST_TONES[key][1], values: off.gone[key] }; };
  const layers = [layer("up"), { label: "還沒出方向", tone: "", strength: 26, values: waiting }, layer("brief"), layer("bit"), layer("straight")];
  return `${panelHtml(`${headHtml("進場後第一次出方向")}${figuresHtml([{ key: "won-first", label: "賺錢的單，第一次出方向", value: waitText(won.middle), count: won.count, ids: won.pair_ids }, { key: "lost-first", label: "賠錢的單，第一次出方向", value: waitText(lost.middle), count: lost.count, ids: lost.pair_ids },
    ...off.firsts.map((item) => shareFigure(`first-${item.key}`, item.label, item, count))])}
    ${areasHtml(layers, off.steps, { ...layoutOf(width), whole: count, ticks: Array.from({ length: 16 }, (_, minute) => minute), tickText: tick, tips: (index) => [waitText(off.steps[index]), ...layers.map((item) => `${item.label} ${item.values[index]} 筆`).reverse()] })}`)}
    ${panelHtml(`${headHtml("一進場往哪邊走，最後賺賠")}${off.firsts.map((item) => groupHtml(`went-${item.key}`, item.label, item, FIRST_TONES[item.key], count, `出方向 ${waitText(item.middle)}`)).join("")}`)}`;
});

/** A group of trades as a row: how many, how many of them won, what they made. */
function groupHtml(key, label, { count, wins, profit: made, pair_ids: ids }, [tone, strength], most, more = "") {
  return `<button type="button" class="account-trait is-course${isPicked(key)}" data-morph-key="${key}" ${count ? pick(key, label, ids) : "disabled"} ${tip(label, `${count} 筆　賺錢 ${wins} 筆`, wordsOf(made), more)}><span>${label}</span><span class="account-split-bar"><i class="is-share ${tone}" style="--account-share:${strength}%;width:${(count / most * 100).toFixed(1)}%"></i></span><span>${count} 筆</span><span>最後賺 ${shareOf(wins, count)}</span><b>${profit(made)}</b></button>`;
}

export const stocksTab = withProgress("stocks", ({ setting_off: { stocks, firsts } }) => {
  const most = Math.max(...stocks.map((stock) => stock.count)), shown = state.allStocks ? stocks : stocks.slice(0, STOCKS_SHOWN);
  const rows = shown.map((stock) => `<button type="button" class="account-trait is-course${isPicked(`stock:${stock.code}`)}" data-morph-key="stock:${stock.code}" ${pick(`stock:${stock.code}`, `${stock.code} ${stock.name}`, stock.pair_ids)} ${tip(`${stock.code} ${stock.name}　${stock.count} 筆`, ...firsts.map(({ key, label }) => `${label} ${stock.firsts[key]} 筆`), wordsOf(stock.profit))}>
    <span>${stockHtml(stock)}</span><span class="account-split-bar">${["straight", "bit", "brief", "up"].filter((key) => stock.firsts[key]).map((key) => `<i class="is-share ${FIRST_TONES[key][0]}" style="--account-share:${FIRST_TONES[key][1]}%;width:${(stock.firsts[key] / most * 100).toFixed(1)}%">${stock.firsts[key]}</i>`).join("")}</span>
    <span>${stock.count} 筆</span><span>最後賺 ${shareOf(stock.wins, stock.count)}</span><b>${profit(stock.profit)}</b></button>`).join("");
  return panelHtml(`${headHtml(`個股　${stocks.length} 檔`, shareKeyHtml(["straight", "bit", "brief", "up"].map((key) => [FIRST_TONES[key][0], FIRST_LABELS[key], FIRST_TONES[key][1]])))}${rows}
    ${stocks.length > STOCKS_SHOWN ? `<div class="account-finding-more">${linkHtml(state.allStocks ? "只看前面的" : `全部 ${stocks.length} 檔`, "allStocks")}</div>` : ""}`);
});

// ---- 抱著

export const earnTab = withProgress("earn", ({ ahead, setting_off: { results: [winners] } }, { width }) => {
  const { won, late, chosen } = ahead, mark = minuteOf("earn"), minutes = ahead.in_time.map((_count, index) => index + 1);
  const series = [{ name: "賺錢的單，已經賺過", tone: "is-up", points: won ? minutes.map((minute) => [minute, ahead.in_time[minute - 1] / won]) : [] }, { name: "還沒賺過的單，最後賺", tone: "is-down", points: minutes.filter((minute) => late.count[minute - 1] >= ENOUGH).map((minute) => [minute, late.wins[minute - 1] / late.count[minute - 1]]) }];
  return `${minuteHtml("earn", "抱到第幾分")}${panelHtml(`${headHtml("多久賺過，還沒賺過的單最後怎樣", shareKeyHtml(series.map(({ tone, name }) => [tone, name])))}${figuresHtml([
    { key: "earned", label: "賺錢的單，一般多久賺過", value: waitText(ahead.middle), count: won, ids: winners.pair_ids }, shareFigure("in-time", `賺錢的單，第 ${chosen.at} 分前賺過`, chosen.in_time, won),
    { key: "late", label: `第 ${chosen.at} 分還沒賺過，最後賺`, value: shareOf(chosen.late.wins, chosen.late.count), count: chosen.late.wins, of: chosen.late.count, ids: chosen.late.pair_ids }, { key: "late-sum", label: `第 ${chosen.at} 分還沒賺過，最後合計`, value: profit(chosen.late.profit), count: chosen.late.count, ids: chosen.late.pair_ids }])}
    ${shareLinesHtml(series, { ...layoutOf(width), high: 120, mark, action: chooseMinute, tips: (minute) => [`${minute} 分`, shareTip("已賺過", ahead.in_time[minute - 1], won), shareTip("沒賺過→賺", late.wins[minute - 1], late.count[minute - 1]), late.count[minute - 1] ? `沒賺過合計 ${wordsOf(late.profit[minute - 1])}` : ""] })}`)}`;
});

export const flowTab = withProgress("flow", ({ count, flow, at }, { width }) => {
  const xs = Array.from({ length: state.within + 1 }, (_, minute) => minute), cut = (key) => flow[key].slice(0, state.within + 1), mark = minuteOf("flow");
  const layers = [["won_out", "賺錢出場", "is-up", 88], ["ahead", "抱著，在賺", "is-up", 42], ["between", "抱著，沒方向", "", 34], ["losing", "抱著，在賠", "is-down", 42], ["lost_out", "賠錢出場", "is-down", 92]].map(([key, label, tone, strength]) => ({ label, tone, strength, values: cut(key) }));
  return `${minuteHtml("flow", "進場後多久")}${panelHtml(`${headHtml("進場後每分鐘，賺賠各幾筆")}${figuresHtml([shareFigure("flow-w", `第 ${at} 分賺（含已出場）`, flow.chosen.w, count), shareFigure("flow-f", `第 ${at} 分沒方向`, flow.chosen.f, count), shareFigure("flow-l", `第 ${at} 分賠（含已出場）`, flow.chosen.l, count)])}
    ${areasHtml(layers, xs, { ...layoutOf(width), whole: count, ticks: state.within === 270 ? [0, 60, 120, 180, 240] : Array.from({ length: 7 }, (_, step) => Math.round(state.within / 6 * step)), tickText: (value) => (value ? `${value} 分` : "0"), edge: 2, mark, action: chooseMinute, tips: (index) => [`${index} 分`, ...layers.map((layer) => `${layer.label} ${layer.values[index]} 筆`).reverse(), `合計 ${wordsOf(flow.profit[index])}`] })}`)}`;
});

export const usualTab = withProgress("usual", ({ usual }, { width }) => {
  const mark = minuteOf("usual"), groups = usual.map((group) => ({ ...group, tone: group.key === "won" ? "is-up" : "is-down" }));
  return `${minuteHtml("usual", "進場後多久")}${panelHtml(`${headHtml("進場後每分鐘，當時出場的賺賠", shareKeyHtml(WON_LOST))}${figuresHtml(groups.map((group) => ({ key: `usual-${group.key}`, label: `${group.label}，第 ${mark} 分中間那筆`, value: profit(group.middle[mark]), count: group.count, ids: group.pair_ids })))}
    ${bandsHtml(groups, { ...layoutOf(width), high: state.within, text: axisMoney, mark, action: chooseMinute })}${noteHtml("粗線：中間那筆　／　色塊：中間一半　／　已出場：算結果")}`)}`;
});

export const clockTab = withProgress("clock", ({ clock }, { width }, review) => panelHtml(`${headHtml("盤中每分鐘，全部的單合計", profit(clock.profit.at(-1)))}
  ${dayTotalHtml(clock.profit, clock.from, { ...layoutOf(width), text: axisMoney, tips: (index) => [clockText(clock.from + index), `合計 ${wordsOf(clock.profit[index])}`, `抱著 ${clock.held[index]} 筆`] })}
  ${noteHtml(`抱著：算當時賺賠　／　已出場：算結果${review.coverage.pairs > review.coverage.covered ? "　／　沒走勢：不算" : ""}`)}`));

export const stoodTab = withProgress("stood", ({ stood }, { width }) => {
  const names = [["w", "當時賺", "is-up"], ["f", "當時沒方向", ""], ["l", "當時賠", "is-down"]], mark = minuteOf("stood"), points = ({ count, wins }) => count.flatMap((all, index) => (all >= ENOUGH ? [[index + 1, wins[index] / all]] : []));
  return `${minuteHtml("stood", "抱到第幾分")}${panelHtml(`${headHtml("那時還抱著的單，最後賺的比例", shareKeyHtml(names.map(([, label, tone]) => [tone, label])))}${figuresHtml(names.map(([key, label]) => { const { chosen } = stood[key]; return { key: `stood-${key}`, label: `第 ${mark} 分時${label.slice(2)}，最後賺`, value: shareOf(chosen.wins, chosen.count), count: chosen.wins, of: chosen.count, ids: chosen.pair_ids }; }))}
    ${shareLinesHtml(names.map(([key, name, tone]) => ({ name, tone, points: points(stood[key]) })), { ...layoutOf(width), high: 120, mark, action: chooseMinute, tips: (minute) => [`${minute} 分`, ...names.map(([key, label]) => shareTip(`${label.slice(2)}→賺`, stood[key].wins[minute - 1], stood[key].count[minute - 1]))] })}`)}`;
});

export const againTab = withProgress("again", ({ under, count }, { width }) => {
  const mark = minuteOf("again"), { chosen } = under, share = (list) => under.count.flatMap((all, index) => (all >= ENOUGH ? [[index + 1, list[index] / all]] : []));
  const series = [{ name: "後來股價有回到賺錢", tone: "", points: share(under.again) }, { name: "最後賺錢出場", tone: "is-up", points: share(under.wins) }];
  return `${minuteHtml("again", "連續賠了幾分")}${panelHtml(`${headHtml("連續賠多久，後來有沒有回來", shareKeyHtml([[LINE, "後來股價有回到賺錢"], ["is-up", "最後賺錢出場"]]))}${figuresHtml([shareFigure("under", `連續賠了 ${chosen.at} 分`, chosen.all, count), shareFigure("under-again", "後來股價有回到賺錢", chosen.again, chosen.all.count), { key: "under-won", label: "最後賺錢出場", value: shareOf(chosen.all.wins, chosen.all.count), count: chosen.all.wins, of: chosen.all.count, ids: chosen.all.pair_ids }])}
    ${shareLinesHtml(series, { ...layoutOf(width), high: 180, mark, action: chooseMinute, tips: (minute) => [`連賠 ${minute} 分　${under.count[minute - 1]} 筆`, shareTip("股價回來", under.again[minute - 1], under.count[minute - 1]), shareTip("賺錢出場", under.wins[minute - 1], under.count[minute - 1]), `合計 ${wordsOf(under.profit[minute - 1])}`] })}`)}`;
});

export const settledTab = withProgress("settled", ({ settled }, { width }) => {
  const mark = minuteOf("settled"), said = { won: "賺錢的單，之後一路沒再賠", lost: "賠錢的單，之後一路沒再賺" }, brief = { won: "沒再賠", lost: "沒再賺" }, tone = { won: "is-up", lost: "is-down" };
  return `${minuteHtml("settled", "進場後第幾分")}${panelHtml(`${headHtml("從第幾分起，就一路到最後", shareKeyHtml(settled.map(({ key }) => [tone[key], said[key]])))}${figuresHtml(settled.map(({ key, count, chosen }) => shareFigure(`settled-${key}`, `${said[key]}（第 ${chosen.at} 分前）`, chosen, count)))}
    ${shareLinesHtml(settled.map((group) => ({ name: said[group.key], tone: tone[group.key], points: group.count ? group.by.map((all, minute) => [minute, all / group.count]) : [] })), { ...layoutOf(width), high: 60, mark, action: chooseMinute, tips: (minute) => [`${minute} 分前`, ...settled.map(({ key, count, by }) => shareTip(brief[key], by[minute], count))] })}`)}`;
});

// ---- 停損: 後續走勢, and what 停損試算 is drawn with

/** The ways of leaving after which holding on can be looked at. */
const LEAVABLE = ["stop", "percent", "notyet", "losing", "take", "trail", "back", "under", "any"];

export function afterTab(review, { width }) {
  const { steps } = review.holding.longer, stopping = state.leftBy === "rule";
  if (stopping && state.way === "longer") state.way = "stop";
  const values = valuesOf(steps), value = stopping ? values[Math.min(chosenAt(values), values.length - 1)] : 0, at = Math.min(state.askedMinute, state.within);
  const read = ledgerRead("daytradeAfter", "/daytrade-review/after", { ...countedParams(), ...slipParams(), source: stopping ? state.way : "exit", value, at });
  const from = panelHtml(headHtml("從哪裡開始算", segmentsHtml("leftBy", [["exit", "實際出場"], ["rule", "照規則出場"]], state.leftBy))) + (stopping ? leavingHtml(steps, LEAVABLE, "照哪一種出場") : "") + minuteHtml("after", "出場後多久");
  if (read.state !== "ready") return from + pendingHtml(read);
  const { data } = read, groups = data.groups.map((group) => ({ ...group, tone: group.key === "won" ? "is-up" : "is-down" })), said = stopping ? sayWay(state.way, value) : "實際出場之後";
  return courseHtml(`${from}${panelHtml(`${headHtml(`${said}　繼續抱會多賺或多賠多少`, shareKeyHtml([["is-up", "實際賺錢的單"], ["is-down", "實際賠錢的單"]]))}${figuresHtml(groups.flatMap((group) => [
    { key: `after-${group.key}`, label: `實際${group.label}，再抱 ${data.at} 分中間那筆`, value: profit(group.middle[data.at]), count: group.count, ids: group.pair_ids }, shareFigure(`better-${group.key}`, `實際${group.label}，抱著會更多`, group.better, group.count)]))}
    ${bandsHtml(groups, { ...layoutOf(width), high: state.within, text: axisMoney, mark: minuteOf("after"), action: chooseMinute })}`)}`);
}

/** A rule at every value: what it bettered and worsened, and both together. */
export const ruleBarsHtml = (bars, size) => courseHtml(betterWorseHtml(bars, { ...size, text: axisMoney }));
export const RULE_KEY = `<span class="account-course">${shareKeyHtml([["is-up", "停了多拿回"], ["is-down", "停了會少掉"]])}</span>`;

export const courseActions = {
  minute: setMinute,
  within(value) { Object.assign(state, { within: Number(value), pick: "" }); },
  split(value) {
    const [key, chosen] = value.split("|"), { [key]: before, ...others } = state.splits;
    Object.assign(state, { splits: before === chosen ? others : { ...others, [key]: chosen }, allEvery: false });
  },
  splitNone() { state.splits = {}; },
  order(value) { state.order = value; },
  allEvery() { state.allEvery = !state.allEvery; },
  allStocks() { state.allStocks = !state.allStocks; },
  leftBy(value) { Object.assign(state, { leftBy: value, pick: "" }); },
};
