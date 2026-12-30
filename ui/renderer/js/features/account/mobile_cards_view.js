// 帳務中心 手機卡片: the phone's 18 Scriptable widgets, a card each, drawn from the package the desktop publishes to the
// phone (service/account/mobile_api.py build_bundle, read through <ledger>/mobile-preview): the same columns in the same
// order. The two 當沖時間分析 cards show the weekdays integrations/gas_web_app/Mobile.gs picks for the day.
// Rates in the package are fractions (0.5 = 50%); amounts are numbers, "-" or "" when there is nothing. An amount has no
// sign, as on the phone: its colour, or the code's 買 / 賣 colour, says which way it went; a short's 股數 keeps its minus.
import { accountPhoneColumns } from "../../core/column_schemas.js";
import { moneyText, percentText, priceText, qtyText } from "../../core/ledger_money.js";
import { signedValueClass } from "../../core/market_color_policy.js";
import { numberOrNull } from "../../core/numbers.js";
import { escapeHtml } from "../../core/utility.js";
import { account, pageState } from "./account_state.js";
import { ledgerRead } from "./ledger_reads.js";
import { unrealizedTotals, withUnrealizedPnl } from "./live_position_marks.js";
import { dim, figuresHtml, pendingHtml, rowHtml, segmentsHtml, tableHtml } from "./page_markup.js";

const state = pageState.mobile;
const RATE_TITLES = ["當沖收益", "當沖勝率", "多單勝率", "空單勝率", "多單收益", "空單收益"];
const RANK_KINDS = [["spot", "現股"], ["daytrade", "當沖"], ["us", "美股"]];
const REPORT_TITLES = ["交易日期", "現股實現", "現股累積", "當沖實現", "當沖累積", "股票實現", "近期累積"];
const REPORT_FIELDS = ["spotRealized", "spotAccumulated", "dayTradeRealized", "dayTradeAccumulated", "stockRealized", "recentDayTradeAccumulated"];

const colored = (text, value) => (numberOrNull(value) === null ? text : `<span class="${signedValueClass(value)}">${text}</span>`);
const toned = (value, market) => colored(moneyText(value, market), value);
const side = (text, up) => `<span class="${up ? "price-up" : "price-down"}">${text}</span>`;
const nameCell = (text) => `<td class="account-stock-cell">${escapeHtml(text)}</td>`;
const table = (titles, rows, empty) => tableHtml(accountPhoneColumns(titles), rows.map((cells) => rowHtml(cells)), { empty });

function card(title, right, body) {
  return `<section class="account-panel account-phone" data-morph-key="${escapeHtml(title)}"><div class="account-head"><span>${title}</span><span>${right}</span></div>${body}</section>`;
}

function summaryCard(summary) {
  const lines = [["庫存總成本", "holdingCost"], ["現股已實現", "stockProfit"], ["當沖已實現", "daytradingProfit"], ["當沖日目標", "dayTarget"], ["當沖週目標", "weekTarget"], ["當沖月目標", "monthTarget"]];
  return card("交易總覽", "", `<div class="table-card account-table"><table><tbody>${lines.map(([label, field]) => rowHtml([label, toned(summary?.[field])])).join("")}</tbody></table></div>`);
}

/** 庫存總覽: the phone prices its 台股 holdings itself; here they are the App's own live prices. */
function holdingsCard() {
  const held = withUnrealizedPnl((account.dashboard?.positions || []).filter((position) => position.market === "台股"), (code) => account.positionMarks?.mark(code) ?? null);
  const { pnl, rate } = unrealizedTotals(held);
  const rows = held.map((position) => [nameCell(position.name || position.code), qtyText(position.qty), priceText(position.avg_cost), priceText(position.mark_price), toned(position.unrealized_pnl),
    colored(percentText(position.unrealized_pnl === null ? null : position.unrealized_pnl_pct / 100, 2), position.unrealized_pnl)]);
  return card("庫存總覽", `${dim("未實現")} ${toned(pnl)}　${dim("報酬率")} ${colored(percentText(rate, 2), pnl)}`, table(["股名", "股數", "成本", "股價", "未實現", "報酬率"], rows, "沒有庫存"));
}

const shortDay = (value) => escapeHtml(String(value || "").replace(/^\d{4}\//, ""));

function historyCard(label, day) {
  if (!day) return card(`${label}交易明細`, "", table([""], [], "沒有資料"));
  const code = (item, up) => side(`${escapeHtml(item.code)}${item.isSplitPair ? "*" : ""}`, up);
  const part = (name, market, total, titles, rows) => (rows.length ? `<div class="account-phone-part"><span>${name}</span>${toned(total, market)}</div>${table(titles, rows)}` : "");
  const daytrades = day.dayTrade.items.map((item) => [code(item, item.direction === "多"), nameCell(item.name), escapeHtml(item.buyTime), escapeHtml(item.sellTime), qtyText(item.volume), priceText(item.buyPrice), priceText(item.sellPrice), toned(item.profit)]);
  // What a trade opened has no other side yet, and its 收益 is the cash that moved: only a pair's was made or lost.
  const sidePrice = (value, market) => (numberOrNull(value) === null ? "" : priceText(value, market));
  const plain = (item, market) => [code(item, item.type.includes("買進")), ...(market === "美股" ? [] : [nameCell(item.name)]), shortDay(item.buyDate), shortDay(item.sellDate), qtyText(item.volume), sidePrice(item.buyPrice, market), sidePrice(item.sellPrice, market),
    item.source === "pair" ? toned(item.profit, market) : moneyText(item.profit, market)];
  const body = part("當沖", "台股", day.dayTrade.profit, ["股號", "股名", "買時", "賣時", "張數", "買價", "賣價", "收益"], daytrades)
    + part("一般", "台股", day.normalTrade.settlement, ["股號", "股名", "買日", "賣日", "股數", "買價", "賣價", "收益"], day.normalTrade.items.map((item) => plain(item, "台股")))
    + part("美股", "美股", day.usTrade.settlement, ["股號", "買日", "賣日", "股數", "買價", "賣價", "收益"], day.usTrade.items.map((item) => plain(item, "美股")));
  return card(`${label}交易明細`, `${dim(escapeHtml(day.date))}　總計交割 ${toned(day.totalSettlement)}`, body || table([""], [], "沒有交易"));
}

const rateRows = (items, field) => (items || []).map((item) => [escapeHtml(item[field]), toned(item.totalProfit), percentText(item.winRate), percentText(item.longWinRate), percentText(item.shortWinRate), toned(item.longProfit), toned(item.shortProfit)]);
const winRates = (long, short) => `${side(`多單勝率 ${percentText(long)}`, true)}　${side(`空單勝率 ${percentText(short)}`, false)}`;

function entryTimeCard(entry, title) {
  return card(`${escapeHtml(entry?.weekdayLabel || "")} ${title}`, winRates(entry?.summary?.longWinRate, entry?.summary?.shortWinRate), table(["時間", ...RATE_TITLES], rateRows(entry?.items, "timeRange")));
}

/** Mobile.gs mobileTargetWeekdays_: the weekend and Monday look at Monday and Tuesday, Friday at Friday and Monday, any
 * other day at itself and the next. `today`: YYYY-MM-DD. */
export function targetWeekdays(today) {
  const weekday = (new Date(`${today}T00:00:00Z`).getUTCDay() + 6) % 7 + 1;
  if (weekday >= 6 || weekday === 1) return [1, 2];
  return weekday === 5 ? [5, 1] : [weekday, weekday + 1];
}

function rankCard(kind, name, outcome, list) {
  const loss = outcome === "loss", us = kind === "us";
  const half = (title, field, text) => {
    const rows = [...list].sort((a, b) => (loss ? a[field] - b[field] : b[field] - a[field])).map((item) => [dim(escapeHtml(item.code)), ...(us ? [] : [nameCell(item.name)]), colored(text(item[field]), item.profit)]);
    return `<div><div class="account-phone-part is-centered">${title}</div>${table(us ? ["股號", field === "rate" ? "報酬率" : "損益"] : ["股號", "股名", field === "rate" ? "報酬率" : "損益"], rows)}</div>`;
  };
  return card(`${name}${loss ? "賠錢" : "賺錢"}排名`, "", `<div class="account-phone-halves">${half("已實現", "profit", (value) => moneyText(value, us ? "美股" : "台股"))}${half("報酬率", "rate", (value) => percentText(value, 2))}</div>`);
}

const reportCard = (name, report) => card(`${name}實現報表`, "", table(REPORT_TITLES, (report?.items || []).map((item) => [escapeHtml(item.date), ...REPORT_FIELDS.map((field) => toned(item[field]))])));

/** The cards in their groups, from a package's `entries` and the day it is of: [group, [card markup]]. */
export function phoneCardGroups(entries, today) {
  const days = Object.keys(entries).filter((key) => key.startsWith("historyTrade:")).sort().reverse(), [first, second] = targetWeekdays(today), week = entries.dayTradeWeekSummary;
  return [
    ["總覽", [summaryCard(entries.summary), holdingsCard()]],
    ["交易明細", [historyCard("今日", entries[days[0]]), historyCard("昨日", entries[days[1]])]],
    ["當沖分析", [entryTimeCard(entries[`dayTradeEntryTime:${first}`], "當沖時間分析"), entryTimeCard(entries[`dayTradeEntryTime:${second}`], "當沖時間分析"), entryTimeCard(entries["dayTradeEntryTime:week"], "當沖時間勝率"),
      card("當沖價格勝率表", "", table(["區間", ...RATE_TITLES], rateRows(entries.dayTradePriceSummary?.items, "range"))),
      card("當沖週結明細", winRates(week?.dayTradeLongWinRate, week?.dayTradeShortWinRate), table(["星期", ...RATE_TITLES], rateRows(week?.items, "weekday")))]],
    ["排名", RANK_KINDS.flatMap(([kind, name]) => ["profit", "loss"].map((outcome) => rankCard(kind, name, outcome, entries[`rank:${kind}:${outcome}`]?.data || [])))],
    ["已實現報表", [["day", "日"], ["week", "週"], ["month", "月"]].map(([period, name]) => reportCard(name, entries[`realizedReport:${period}`]))],
  ];
}

const readCards = () => ledgerRead("mobile", "/mobile-preview");
const clock = (value) => new Date(value).toLocaleString("zh-TW", { hour12: false });

export const mobileView = {
  actionsHtml() {
    const read = readCards();
    if (read.state !== "ready") return "";
    const groups = phoneCardGroups(read.data.entries, read.data.today);
    return segmentsHtml("group", [["", `全部 ${groups.reduce((count, [, cards]) => count + cards.length, 0)}`], ...groups.map(([name, cards]) => [name, `${name} ${cards.length}`])], state.group);
  },

  html() {
    const read = readCards();
    if (read.state !== "ready") return pendingHtml(read);
    const { entries, today, generated_at: generated, last_publish_at: published } = read.data;
    const shown = phoneCardGroups(entries, today).filter(([name]) => !state.group || name === state.group);
    return `${figuresHtml([["計算時間", clock(generated)], ...(published ? [["上次上傳到手機", clock(published)]] : [])])}<div class="account-phones">${shown.flatMap(([, cards]) => cards).join("")}</div>`;
  },

  actions: { group(value) { state.group = value; } },
};
