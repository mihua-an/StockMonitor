// 當沖's 調整試算: the user adds conditions one by one and sets each, and sees every past trade made again under all of them
// together -- which it would have met first, what that gains and what it gives up (service/account/daytrade_plan.py computes
// it). The other pages bring their findings here (`tryPlan`); what is worth keeping becomes 我的規則.
import { apiDelete, apiJsonPost, requireOk } from "../../core/api.js";
import { ACCOUNT_REVIEW_PLAN_COLUMNS } from "../../core/column_schemas.js";
import { emptyStateHtml } from "../../core/load_state_view.js";
import { MISSING, accountApiPath, dayText, minutesText, percentText, profit, setMessage, signedMoney } from "./account_format.js";
import { accountHooks, pageState } from "./account_state.js";
import { ledgerRead } from "./ledger_reads.js";
import { act, headHtml, heatOf, linkHtml, pairKey, pairKindHtml, panelHtml, pendingHtml, segmentsHtml, stockCell } from "./page_markup.js";
import { replayClockSeconds } from "./pair_replay_model.js";
import { columnsHtml, dateLinesHtml, momentText, tip } from "./review_charts.js";
import { axisMoney, countedParams, hundredthsText, inner, moreOf, slipParams, stepperHtml, tilesHtml, toggled, triedHtml, wordsOf } from "./review_parts.js";
import { tradeTableHtml } from "./review_trade.js";

const state = pageState.daytrade;
const SHOWN = 15, REST_MS = 200, LARGEST = 5;
/** The column of the conditions (account.css .is-plan) and what is between it and the rest. */
const SIDE = { wide: 236, narrow: 208 }, GAP = 14;
const WHEN = { always: "都不做", market_strong: "大盤變強時", market_weak: "大盤變弱時", stock_strong: "個股變強時", stock_weak: "個股變弱時" };
const TURNS = { stop: "再停損就出場", close: "抱到收盤", flip: "一直反手" };
const CUTS = { losing: "還在賠才出場", notyet: "還沒賺過才出場", under: "連續賠才出場", any: "不管賺賠" };
/** `text`: one of its values; `choice`: what else is chosen of it, {key, names}. */
const CHANGES = [
  { key: "stop", title: "固定停損", text: (value) => `${value} Tick` },
  { key: "turn", title: "停損後反著做", text: (value) => TURNS[value] },
  { key: "percent", title: "賠到投入的幾 % 就出場", text: hundredthsText },
  { key: "take", title: "賺到幾 Tick 就出場", text: (value) => `${value} Tick` },
  { key: "trail", title: "從最高點跌回幾 Tick 就出場", text: (value) => `${value} Tick` },
  { key: "back", title: "賺到幾 Tick 後，跌回進場價就出場", text: (value) => `${value} Tick` },
  { key: "cut", title: "時間到就出場", text: minutesText, choice: { key: "cut_way", names: CUTS } },
  { key: "longer_long", title: "賺錢的多單多抱", text: minutesText },
  { key: "longer_short", title: "賺錢的空單多抱", text: minutesText },
  { key: "avoid", title: "不做這種盤" },
  { key: "no_long", title: "不做多單", text: (value) => WHEN[value] },
  { key: "no_short", title: "不做空單", text: (value) => WHEN[value] },
  { key: "bands", title: "不在這些時間進場", text: (value) => value },
  { key: "rounds", title: "一天最多做幾次", text: (value) => `${value} 次` },
  { key: "losses", title: "一天賠幾次就停", text: (value) => `${value} 次` },
];
export const REASONS = { stop: "停損", turn: "反著做", percent: "賠幾 %", take: "停利", trail: "高點跌回", back: "跌回進場價", cut: "時間到就出場", longer_long: "多單多抱", longer_short: "空單多抱", avoid: "不做這種盤", no_long: "不做多單", no_short: "不做空單", bands: "不在這時間進場", rounds: "做滿次數", losses: "賠到次數" };
const SETS = new Set(["on", "avoid", "no_long", "no_short", "bands"]), CHOICES = new Set(["turn", "cut_way"]);
const isSet = (key) => SETS.has(key);
/** Numbers that go one by one, the first of them in Tick; minutes are slid. */
const IN_TICKS = new Set(["stop", "take", "trail", "back"]), STEPPED = new Set([...IN_TICKS, "rounds", "losses"]);
/** The conditions as they are offered. */
const OFFERED = [["什麼時候出場", ["stop", "turn", "percent", "take", "trail", "back", "cut"]], ["賺錢的單抱更久", ["longer_long", "longer_short"]], ["哪些不做", ["avoid", "no_long", "no_short", "bands"]], ["一天做幾次", ["rounds", "losses"]]];
/** What a condition is called where there is little room: as the reason it gives, but for the counts, which only make sense as limits. */
const nameOf = (key) => ({ rounds: "一天最多幾次", losses: "一天賠幾次停" })[key] || REASONS[key];
/** The same before its value, which says the percent itself. */
const shortOf = (key) => (key === "percent" ? "停損" : nameOf(key));
const changeOf = (key) => CHANGES.find((change) => change.key === key);
let resting = 0;

// ---- a plan and its words. The ledger names a plan in text: a set with commas between, "none" when nothing is in it.

const questionOf = (plan) => Object.fromEntries(Object.entries(plan).map(([key, value]) => [key, isSet(key) ? value.join(",") || "none" : String(value)]));
/** A plan (or part of one) as the ledger names it, as the page keeps it. */
export const wirePlan = (asked) => Object.fromEntries(Object.entries(asked).map(([key, text]) => [key, isSet(key) ? (text === "none" ? [] : text.split(",")) : CHOICES.has(key) ? text : Number(text)]));

/** `kind`: "index.strong+side.long"; `traits`: what the ledger calls each trait and its values. */
const kindText = (kind, traits) => kind.split("+").map((part) => { const [key, value] = part.split("."); return `${key === "side" ? "" : traits[key].label}${traits[key].values[value]}`; }).join("、");

/** Each change of `plan` that is on: {key, title, text}. */
export const saidOf = (plan, traits) => CHANGES.filter(({ key }) => plan.on.includes(key)).map(({ key, title, text, choice }) => ({ key, title,
  text: `${key === "avoid" ? plan.avoid.map((kind) => kindText(kind, traits)).join("；") : isSet(key) ? plan[key].map(text).join("、") : text(plan[key])}${choice ? `，${choice.names[plan[choice.key]]}` : ""}` }));

/** 調整試算 before anything is changed is as the ledger sets it (`asked`). */
export function openPlan(asked) {
  if (!state.plan) state.plan = state.askedPlan = wirePlan(asked);
}

// ---- changing it

/** A number shown at once; the ledger is asked when it rests. */
function setResting(key, value) {
  state.plan = { ...state.plan, [key]: value };
  clearTimeout(resting);
  resting = setTimeout(() => { state.askedPlan = state.plan; accountHooks.redraw(); }, REST_MS);
}

/** A slider's place among the values its condition can take. */
export const slidePlan = (key, index) => setResting(key, Number(state.planValues[key][Number(index)]));

const ask = (plan) => { clearTimeout(resting); Object.assign(state, { plan, askedPlan: plan }); };
/** Turning happens at the stop: it brings the stop with it, and goes when the stop goes. */
function switched(on, key) {
  const next = toggled(on, key);
  if (key === "turn" && next.includes("turn")) return [...new Set([...next, "stop"])];
  return key === "stop" && !next.includes("stop") ? next.filter((other) => other !== "turn") : next;
}

/** Which rules are asked for: another number each time they were changed. */
export let kept = 0;
async function keepRules(change, said) {
  try {
    requireOk(await change(accountApiPath("/daytrade-review/rules")), "我的規則");
    kept += 1;
    Object.assign(state, { part: "rules", since: "", ending: false, pick: "" });
    setMessage(said);
  } catch (error) {
    console.error("[daytrade review] keeping the rules failed:", error);
    setMessage(`規則沒有存成功：${error?.message || error}`, true);
  }
  accountHooks.redraw();
}

export const planActions = {
  /** Adds a condition, or takes it away. */
  planOn(key) { ask({ ...state.plan, on: switched(state.plan.on, key) }); state.adding = false; },
  adding() { state.adding = !state.adding; },
  pair(value) { state.pair = value; },
  /** A cell of the two-condition table: both set to its values. */
  planPair(value) { const [row, at, column, place] = value.split("|"); ask({ ...state.plan, [row]: Number(at), [column]: Number(place) }); },
  planTurn(value) { ask({ ...state.plan, turn: value }); },
  planCut(value) { ask({ ...state.plan, cut_way: value }); },
  planNone() { ask({ ...state.plan, on: [] }); state.pair = ""; },
  planPart(value) { const [key, part] = value.split("|"); ask({ ...state.plan, [key]: toggled(state.plan[key], part) }); },
  planStep(value) { const [key, number] = value.split("|"); setResting(key, Number(number)); },
  planValue(value) { const [key, number] = value.split("|"); ask({ ...state.plan, [key]: Number(number) }); },
  /** A finding of another page (or a set of rules) put into the plan beside what is on already. */
  tryPlan(text) {
    const change = JSON.parse(text), { on, avoid } = state.plan;
    ask({ ...state.plan, ...change, on: [...new Set([...on, ...change.on])], avoid: [...new Set([...avoid, ...(change.avoid || [])])] });
    Object.assign(state, { part: "plan", pick: "" });
  },
  allPlanned() { state.allPlanned = !state.allPlanned; },
  saveRules() { const plan = questionOf(state.plan); keepRules((path) => apiJsonPost(path, plan), "已經存成我的規則，從現在開始算"); },
  askEnd() { state.ending = !state.ending; },
  endRules() { keepRules((path) => apiDelete(path), "已經停用這些規則"); },
};

// ---- the page

const chipHtml = (key, part, label, on) => `<button type="button" class="account-chip${on ? " is-on" : ""}" aria-pressed="${on}" ${act("planPart", `${key}|${part}`)}>${label}</button>`;

/** What a condition is set with; its value stands beside its name. */
function controlHtml({ key, title, choice }, data, values) {
  const chosen = state.plan[key], choices = (name, names, now) => `<div class="account-plan-parts">${Object.entries(names).map(([value, label]) => `<button type="button" class="account-chip${value === now ? " is-on" : ""}" aria-pressed="${value === now}" ${act(name, value)}>${label}</button>`).join("")}</div>`;
  if (key === "turn") return choices("planTurn", TURNS, chosen);
  if (key === "avoid") return `<div class="account-plan-parts">${chosen.map((kind) => chipHtml(key, kind, `${kindText(kind, data.traits)} ✕`, true)).join("")}${linkHtml(chosen.length ? "再挑一種" : "去「大盤與個股」挑", "goTo", JSON.stringify({ part: "entry" }))}</div>`;
  if (isSet(key)) return `<div class="account-plan-parts">${data.sets[key].map((part) => chipHtml(key, part, changeOf(key).text(part), chosen.includes(part))).join("")}</div>`;
  if (STEPPED.has(key)) return stepperHtml(title, chosen, [values[0].value, values.at(-1).value], (next) => act("planStep", `${key}|${next}`));
  return `<input type="range" min="0" max="${values.length - 1}" step="1" value="${values.findIndex(({ value }) => value === chosen)}" data-account-input="plan-${key}" aria-label="${title}">${choice ? choices("planCut", choice.names, state.plan[choice.key]) : ""}`;
}

/** How long the trades a condition is about are held now, and would be with it. */
function heldTiles(key, { held }) {
  if (!held[key]) return [];
  const { average, middle, after } = held[key], text = (value) => minutesText(value === null ? null : Math.round(value));
  return [["現在平均抱", text(average)], ["現在中間那一筆", text(middle)], ...(after === undefined ? [] : [["多抱後平均", text(after)]])];
}

/** One of its values under a chart: without its unit, but for the hundredths of a percent, which are no number to read. */
const labelOf = (change, value) => (change.text === hundredthsText ? hundredthsText(value) : String(value));
/** Whether its value stands beside its name: a slider's does; a stepper shows its own. */
const isSlid = (key) => key !== "turn" && !isSet(key) && !STEPPED.has(key);

/** The conditions themselves, small: each its name, its value and what sets it. */
function conditionsPanel(data) {
  const { on } = state.plan, open = state.adding || !on.length;
  const rows = CHANGES.filter(({ key }) => on.includes(key)).map((change) => `<div class="account-condition" data-morph-key="plan:${change.key}"><div class="account-condition-head"><b>${nameOf(change.key)}${IN_TICKS.has(change.key) ? " Tick" : ""}</b><span>${isSlid(change.key) ? change.text(state.plan[change.key]) : ""}</span><button class="account-condition-drop" type="button" aria-label="拿掉${change.title}" ${act("planOn", change.key)}>✕</button></div>${controlHtml(change, data, data.values[change.key])}</div>`).join("");
  const offered = OFFERED.map(([title, keys]) => { const left = keys.filter((key) => !on.includes(key)); return left.length ? `<div class="account-offered"><span>${title}</span><div class="account-plan-parts">${left.map((key) => `<button type="button" class="account-chip" ${act("planOn", key)} ${tip(changeOf(key).title)}>＋ ${nameOf(key)}</button>`).join("")}</div></div>` : ""; }).join("");
  const more = on.length ? `<div class="account-condition-tools"><button class="settings-row-btn" type="button" aria-expanded="${open}" ${act("adding")}>${open ? "收起" : "＋ 加條件"}</button><button class="settings-row-btn" type="button" ${act("saveRules")}>存成我的規則</button></div>` : "";
  return `<div class="account-panel account-conditions">${headHtml(on.length ? `條件　${on.length} 個` : "加條件", on.length ? linkHtml("全部拿掉", "planNone") : "")}${rows}${more}${open ? offered : ""}</div>`;
}

/** What one condition makes by itself and beside the others, and at every value it can take. */
function effectPanel(change, data, width) {
  // Turning is drawn over the stops it can turn at.
  const { key, title, text } = change, turning = key === "turn", number = turning ? "stop" : key, values = turning ? data.turns : data.values[key], chosen = state.plan[number], alone = data.alone[key], beside = data.beside[key];
  if (!alone) return "";
  const read = turning ? (value) => `停損 ${value} Tick 後反著做` : (value) => `${shortOf(key)} ${text(value)}`, held = heldTiles(key, data);
  const tiles = [["只用這一項，比實際", profit(alone.net)], ...(beside === undefined ? [] : [["和其他條件一起，多了", profit(beside)]]), ...(alone.outside === null ? [] : [["其他日子", profit(alone.outside)]]),
    ...(turning ? [["反著做賺錢", `${data.other_side.wins} 筆`], ["反著做沒賺", `${data.other_side.count - data.other_side.wins} 筆`]] : [])];
  const chart = values?.some(({ net }) => net !== null) ? columnsHtml(values.map(({ value, net, outside }) => ({ key: value, label: labelOf(change, value), value: net, on: value === chosen, faded: value !== chosen, action: act("planValue", `${number}|${value}`), tips: [read(value), `比實際 ${moreOf(net)}`, outside === null ? "" : `其他日子 ${moreOf(outside)}`] })),
    { width, height: 130, text: axisMoney, everyLabel: values.length > 12 ? 5 : 1 }) : "";
  return panelHtml(`${headHtml(title)}<div class="account-effect"><div>${held.length ? tilesHtml(held) : ""}${tilesHtml(tiles)}</div><div>${chart}</div></div>`);
}

const effectsHtml = (data, width) => CHANGES.filter(({ key }) => state.plan.on.includes(key)).map((change) => effectPanel(change, data, Math.floor((inner(width) - GAP) / 2))).join("");

/** Two of the conditions against each other, the rest of them staying. */
function gridPanel({ grid }) {
  if (!grid || ![grid.row, grid.column].every((key) => state.plan.on.includes(key))) return "";
  const { row, column, rows, columns, cells, pairs } = grid, [across, down] = [changeOf(row), changeOf(column)], most = Math.max(...cells.flat().map(({ net }) => Math.abs(net)));
  const short = (change, value) => (change.text === minutesText ? `${value} 分` : change.text(value));
  const body = cells.map((line, index) => `<span>${short(across, rows[index])}</span>${line.map((cell, place) => {
    const heat = heatOf(cell.net, most), on = rows[index] === state.plan[row] && columns[place] === state.plan[column];
    return `<button type="button" class="${heat.className}${on ? " is-on" : ""}"${heat.style} ${act("planPair", `${row}|${rows[index]}|${column}|${columns[place]}`)} ${tip(`${shortOf(row)} ${across.text(rows[index])}`, `${shortOf(column)} ${down.text(columns[place])}`, `比實際 ${moreOf(cell.net)}`, `改變 ${cell.touched} 筆`, `不含最好 5 筆 ${moreOf(cell.without_best)}`)}>${signedMoney(cell.net, axisMoney)}</button>`;
  }).join("")}`).join("");
  const choose = pairs.length > 1 ? `<div class="account-pair-choice">${segmentsHtml("pair", pairs.map(([one, other]) => [`${one}.${other}`, `${REASONS[one]} × ${REASONS[other]}`]), `${row}.${column}`)}</div>` : "";
  return panelHtml(`${headHtml(`兩個條件互相影響：直的是${REASONS[row]}，橫的是${REASONS[column]}`)}${choose}<div class="account-heat" style="--account-heat-columns:${columns.length};--account-heat-label:52px"><span></span>${columns.map((value) => `<span>${short(down, value)}</span>`).join("")}${body}</div>`);
}

function resultHtml({ actual, result, outside, dates, curves }, width) {
  const { on } = state.plan, rate = ({ wins, count }) => (count ? percentText(wins / count) : MISSING);
  const lines = [{ name: "實際", className: "", values: curves.actual }, ...(on.length ? [{ name: "調整後", className: "is-other", values: curves.result }] : [])];
  const curve = panelHtml(`${headHtml("損益怎麼走", `<span class="account-key"><i></i>實際${on.length ? '<i class="is-other"></i>調整後' : ""}</span>`)}${dateLinesHtml(dates, lines, { width: inner(width), height: 240, text: axisMoney, empty: "還不到 2 天" })}`);
  const total = (amount, tiles) => panelHtml(`<div class="account-lead">${profit(amount)}</div>${tilesHtml(tiles)}`);
  if (!on.length) return total(actual.profit, [["實際交易", `${actual.count} 筆`], ["天數", `${actual.days} 天`], ["勝率", rate(actual)]]) + curve;
  return `${total(result.profit, [["實際", profit(actual.profit)], ["比實際", profit(result.net)], ["拿掉最好的 5 筆", profit(result.without_best)], ["會多拿回", profit(result.gain)], ["同時會少掉", profit(result.cost)], [`交易（原本 ${actual.count}）`, `${result.count} 筆`], [`勝率（原本 ${rate(actual)}）`, rate(result)],
    ["前半段日子，比實際", profit(result.first_half)], ["後半段日子，比實際", profit(result.second_half)], ...(outside ? [["沒選到的日子，比實際", profit(outside.net), outside.count]] : [])])}${curve}`;
}

/** What a trade met first, and when; what it would have met after that is told on it. */
function metHtml({ by, met }) {
  if (!met.length) return by.map((key) => REASONS[key]).join("、");
  const [first, ...after] = met, said = ({ key, at }) => `${momentText(at)} ${REASONS[key]}`;
  return `<span ${tip(`先 ${said(first)}`, ...after.map((item) => `後 ${said(item)}　${wordsOf(item.result)}`))}>${said(first)}${by.includes("turn") ? "，反著做" : ""}</span>`;
}

/** An opened trade: every condition it came to that day in their order, its real exit among them. */
function orderGroups(pair, { met }) {
  if (!met.length) return [];
  const own = { at: replayClockSeconds(pair.exit.time) / 60, time: pair.exit.time, said: "實際出場", result: pair.profit }, all = [...met.map(({ key, at, result }) => ({ at, time: momentText(at), said: REASONS[key], result })), own].sort((one, other) => one.at - other.at);
  return [["依序碰到", all.map(({ said, time, result }) => [said, profit(result), { under: time }])]];
}

function tradesPanel({ trades }, review, width) {
  // While the choice of trades changes, one of the two answers can still be the former choice's: what both hold is listed.
  const byId = new Map(review.pairs.map((pair) => [pair.id, pair])), known = trades.filter(({ id }) => byId.has(id)), shown = state.allPlanned ? known : known.slice(0, SHOWN);
  const rows = shown.map((item) => {
    const pair = byId.get(item.id);
    return [pair, [dayText(pair.realized_date), stockCell(pair), pairKindHtml(pair), metHtml(item), profit(pair.profit), profit(item.result), profit(item.change), profit(item.rest),
      `<button class="settings-row-btn" type="button" ${act("without", pairKey(pair))}>不算這筆</button>`]];
  });
  const met = new Map(known.map((item) => [item.id, item]));
  const largest = known.slice(0, LARGEST).map(({ id }) => pairKey(byId.get(id)));
  return panelHtml(`${headHtml(`會不一樣的交易　${known.length} 筆`, largest.length ? `<button class="account-link" type="button" ${act("withoutAll", largest.join(","))}>不算差最多的 ${largest.length} 筆</button>` : "")}${tradeTableHtml("planned", ACCOUNT_REVIEW_PLAN_COLUMNS, rows, review, width, { empty: "加了條件，這裡會列出變得不一樣的交易", more: (pair) => orderGroups(pair, met.get(pair.id)) })}
    ${known.length > SHOWN ? `<div class="account-finding-more">${linkHtml(state.allPlanned ? "只看差最多的" : `全部 ${known.length} 筆`, "allPlanned")}</div>` : ""}`);
}

export function planTab(review, { width, narrow }) {
  const read = ledgerRead("daytradePlan", "/daytrade-review/plan", { ...countedParams(), ...slipParams(), ...questionOf(state.askedPlan), pair: state.pair });
  if (read.state !== "ready") return pendingHtml(read);
  const { data } = read;
  state.planValues = Object.fromEntries(Object.entries(data.values).map(([key, values]) => [key, values.map(({ value }) => value)]));
  if (!data.actual.count) return panelHtml(emptyStateHtml("沒有這樣的當沖"));
  const room = width - GAP - (narrow ? SIDE.narrow : SIDE.wide);
  return `<div class="account-row is-plan">${conditionsPanel(data)}
      <div class="account-column">${resultHtml(data, room)}
        ${effectsHtml(data, room)}
        ${gridPanel(data)}
        ${state.plan.on.length ? tradesPanel(data, review, room) : ""}
        ${triedHtml(review.coverage)}</div></div>`;
}
