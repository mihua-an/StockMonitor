// 當沖's 我的規則: the plan the user decided to keep, whether the trades made since then kept to it, and what they
// made beside those before (service/account/daytrade_rules.py).
import { ACCOUNT_REVIEW_PAST_COLUMNS, ACCOUNT_REVIEW_RULE_COLUMNS, ACCOUNT_RULE_DAY_COLUMNS } from "../../core/column_schemas.js";
import { emptyStateHtml } from "../../core/load_state_view.js";
import { escapeHtml } from "../../core/utility.js";
import { dayText, percentText, profit } from "./account_format.js";
import { account, pageState } from "./account_state.js";
import { ledgerRead } from "./ledger_reads.js";
import { act, cellsHtml, headHtml, inputHtml, linkHtml, pairKindHtml, panelHtml, pendingHtml, rowHtml, stockCell, tableHtml } from "./page_markup.js";
import { axisMoney, inner, moreOf, noteHtml, slipHtml, slipParams, tilesHtml, tryHtml, wordsOf } from "./review_parts.js";
import { REASONS, kept, saidOf, wirePlan } from "./review_plan_tab.js";
import { columnsHtml } from "./review_charts.js";
import { reviewRecords, tradeTableHtml } from "./review_trade.js";

const state = pageState.daytrade;
const SHOWN = 15;
const timeText = (minute) => minute.replace("T", " ");
const kindsText = (kinds) => kinds.map((key) => REASONS[key]).join("、");

function rulesPanel(current, traits) {
  const plan = wirePlan(current.plan), by = new Map(current.by.map((item) => [item.key, item]));
  const lines = saidOf(plan, traits).map(({ key, title, text }) => {
    const found = by.get(key);
    return `<div class="account-relation" data-morph-key="rule:${key}"><span class="account-relation-head"><b>${title}　${escapeHtml(text)}</b></span>
      ${tilesHtml(found ? [["沒守", `${found.count} 筆`], ["有守的話，差", profit(found.change)]] : [["沒守", "帳上看不出來"]])}</div>`;
  }).join("");
  const end = state.ending ? `確定不用了？${linkHtml("確定", "endRules")}${linkHtml("取消", "askEnd")}` : linkHtml("不用這些規則了", "askEnd");
  return panelHtml(`${headHtml(`現在的規則　${timeText(current.since)} 開始`, `<span class="account-group-links">${tryHtml(plan, "拿回去調整")}${end}</span>`)}<div class="account-row">${lines}</div>`);
}

function sidePanel(title, figures, more = []) {
  if (!figures.count) return panelHtml(`${headHtml(title)}${emptyStateHtml("還沒有交易")}`);
  return panelHtml(`${headHtml(title)}<div class="account-lead">${profit(figures.profit)}</div>
    ${tilesHtml([["交易", `${figures.count} 筆`], ["天數", `${figures.days} 天`], ["勝率", percentText(figures.wins / figures.count)], ["平均一筆", profit(figures.average)], ["賠的時候平均", profit(figures.average_loss)], ...more])}`);
}

/** Each day under the rules: how many trades kept to them, and what those that did not gave up; a day opens to its trades. */
function daysPanel({ days, pairs, trades }, width) {
  if (!days.length) return "";
  const byId = new Map(pairs.map((pair) => [pair.id, pair])), broken = new Map(trades.map((item) => [item.id, item])), shown = state.allRuleDays ? days : days.slice(0, SHOWN), inOrder = [...days].reverse();
  const rows = shown.map((day) => {
    const key = `ruleDay:${day.date}`, kept = day.count - day.broken;
    return reviewRecords.rowHtml(key, cellsHtml([dayText(day.date), day.count, `${kept} 筆`, `${day.broken} 筆`, day.unseen ? `${day.unseen} 筆` : "", profit(day.profit), profit(day.change)]), { className: "is-clickable" })
      + reviewRecords.detailHtml(key, ACCOUNT_RULE_DAY_COLUMNS.length, () => `<div class="account-detail">${tableHtml(ACCOUNT_REVIEW_RULE_COLUMNS, day.pair_ids.map((id) => {
        const pair = byId.get(id), item = broken.get(id);
        return rowHtml([dayText(pair.realized_date), stockCell(pair), pairKindHtml(pair), item ? kindsText(item.by) : "都有守", profit(pair.profit), item ? profit(item.change) : ""], { key: `ruleDay:${id}` });
      }))}</div>`);
  });
  return panelHtml(`${headHtml("每天有沒有守")}${columnsHtml(inOrder.map((day) => ({ key: day.date, label: dayText(day.date), value: day.change, action: act("ruleDay", day.date), tips: [day.date, `${day.count} 筆　沒守 ${day.broken} 筆`, `當天 ${wordsOf(day.profit)}`, `都守 ${moreOf(day.change)}`] })), { width: inner(width), height: 170, text: axisMoney, everyLabel: Math.ceil(days.length / (width / 64)) })}
    ${tableHtml(ACCOUNT_RULE_DAY_COLUMNS, rows)}${days.length > SHOWN ? `<div class="account-finding-more">${linkHtml(state.allRuleDays ? "只看最近的" : `全部 ${days.length} 天`, "allRuleDays")}</div>` : ""}`);
}

function currentHtml(current, traits, review, width) {
  const { after, before, early, unseen } = current, byId = new Map(current.pairs.map((pair) => [pair.id, pair])), shown = state.allBroken ? current.trades : current.trades.slice(0, SHOWN);
  const rows = shown.map((item) => { const pair = byId.get(item.id); return [pair, [dayText(pair.realized_date), stockCell(pair), pairKindHtml(pair), kindsText(item.by), profit(pair.profit), profit(item.change)]]; });
  const notes = [early ? `寫規則之前：${early} 筆` : "", unseen ? `沒走勢、停損和時間不明：${unseen} 筆` : ""].filter(Boolean).join("　／　");
  return `${rulesPanel(current, traits)}
    <div class="account-filter" data-morph-key="filter">從哪一天開始算${inputHtml("since", state.since, 'type="date" aria-label="從哪一天開始算"')}${state.since ? linkHtml("從寫規則的時候算", "sinceNone") : ""}${slipHtml()}</div>
    ${notes ? noteHtml(notes) : ""}
    <div class="account-row">
      ${sidePanel(state.since ? `${state.since} 以前` : "寫規則之前", before)}
      ${sidePanel(state.since ? `${state.since} 開始` : "寫規則之後", after, [["有守", `${after.count - after.broken} 筆`], ["沒守", `${after.broken} 筆`], ["都有守的話，差", profit(after.broken_change)]])}
    </div>
    ${daysPanel(current, width)}
    ${panelHtml(`${headHtml(`沒守規則的交易　${current.trades.length} 筆`)}${tradeTableHtml("broken", ACCOUNT_REVIEW_RULE_COLUMNS, rows, review, width, { empty: after.count ? "每一筆都有守" : "還沒有新的交易", counted: false })}
      ${current.trades.length > SHOWN ? `<div class="account-finding-more">${linkHtml(state.allBroken ? "只看最近的" : `全部 ${current.trades.length} 筆`, "allBroken")}</div>` : ""}`)}`;
}

function pastPanel(past, traits) {
  if (!past.length) return "";
  const rows = past.map((item) => {
    const plan = wirePlan(item.plan);
    return rowHtml([timeText(item.since), timeText(item.until), saidOf(plan, traits).map(({ title, text }) => `${title} ${escapeHtml(text)}`).join("、"), item.after.count, `${item.after.broken} 筆`, profit(item.after.average), profit(item.after.profit), tryHtml(plan, "再試算")], { key: `past:${item.since}` });
  });
  return panelHtml(`${headHtml("以前用過的規則")}${tableHtml(ACCOUNT_REVIEW_PAST_COLUMNS, rows)}`);
}

export const rulesActions = {
  sinceNone() { state.since = ""; },
  allBroken() { state.allBroken = !state.allBroken; },
  allRuleDays() { state.allRuleDays = !state.allRuleDays; },
  /** A day's bar opens the day in the list under it. */
  ruleDay(date) { state.allRuleDays = true; if (!reviewRecords.has(`ruleDay:${date}`)) reviewRecords.toggle(`ruleDay:${date}`); },
};

export function rulesTab(review, { width }) {
  const read = ledgerRead("daytradeRules", "/daytrade-review/rules", { market: account.market, since: state.since, ...slipParams() }, kept);
  if (read.state !== "ready") return pendingHtml(read);
  const { current, past, traits } = read.data;
  const none = panelHtml(`${headHtml("還沒有規則", `<button class="settings-row-btn" type="button" ${act("part", "plan")}>去調整試算</button>`)}${noteHtml("「調整試算」選規則　→　「存成我的規則」")}`);
  return `${current ? currentHtml(current, traits, review, width) : none}${pastPanel(past, traits)}
    ${noteHtml(`有守：3 分鐘內出場${state.slip === "0" ? "" : `、停損多賠 ${state.slip} Tick 以內`}　／　算全部交易`)}`;
}
