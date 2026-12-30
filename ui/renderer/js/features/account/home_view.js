// 帳務中心 首頁: what was made, where it came from and what is held.
import { ACCOUNT_HOLDINGS_COLUMNS } from "../../core/column_schemas.js";
import { emptyStateHtml } from "../../core/load_state_view.js";
import { MISSING, dayText, ledgerToday, money, percentText, price, profit, qtyText, ratioText } from "./account_format.js";
import { account, accountHooks, pageState } from "./account_state.js";
import { calendarHtml, monthHeadHtml, shownMonth } from "./calendar_view.js";
import { ledgerRead } from "./ledger_reads.js";
import { withUnrealizedPnl } from "./live_position_marks.js";
import {
  KIND_LABELS, act, averageVersusHtml, barHtml, barScale, dayPairsHtml, dayTabsHtml, dayTradesHtml, dim, figuresHtml, headHtml, linkHtml, panelHtml,
  pendingHtml, rowHtml, segmentsHtml, sideHtml, stockCell, stockHtml, tableHtml, toPairAttrs, toTradesAttrs, winMeterHtml,
} from "./page_markup.js";
import { pairStoryHtml } from "./pair_story.js";
import { curveIndexAt, profitCurveHtml } from "./profit_curve.js";

const state = pageState.home;
const PERIODS = [["week", "本週"], ["month", "本月"], ["m3", "近三月"], ["all", "全部"]];
const PERIOD_FACT = { week: "本週已實現", month: "本月已實現", m3: "近三月已實現", all: "累計已實現" };
const SHOWN_STOCKS = 5;
// The curve's day under the mouse: what the page shows of it, not something the user chose.
let hovered = null;
let curve = [];

const fact = (label, value) => `<div><span>${label}</span><b>${value}</b></div>`;

function profitPanel(overview, width) {
  curve = overview.curve;
  const point = hovered === null ? null : curve[hovered];
  const last = point ? fact(`${point.date}　當天 ${profit(point.profit)}`, profit(point.total)) : fact(PERIOD_FACT[state.period], profit(overview.figures.total_profit));
  const { today, week, month } = overview.realized;
  return panelHtml(`<div class="account-facts is-lead">${fact("今日", profit(today))}${fact("本週", profit(week))}${fact("本月", profit(month))}${last}</div>
    ${profitCurveHtml(curve, Math.floor(width * 2 / 3) - 42, point ? hovered : null)}`);
}

function sourcePanel({ kinds, figures }) {
  const traded = kinds.filter((kind) => kind.total_count), scale = barScale(traded.map((kind) => kind.total_profit));
  return panelHtml(`${headHtml("賺賠來源", dim(`${figures.total_count} 筆`))}
    <div class="account-bars">${traded.map((kind) => `<button class="account-link" type="button" ${act("toPairs", kind.kind)}>${KIND_LABELS[kind.kind]}</button>${barHtml(kind.total_profit, scale)}<span class="account-number">${profit(kind.total_profit)}</span>`).join("")}</div>
    <div class="account-section">${headHtml(`勝率 ${percentText(figures.win_rate)}`, dim(`賺 ${figures.win_count}　賠 ${figures.loss_count}`))}${winMeterHtml(figures)}</div>
    <div class="account-section">${headHtml(`盈虧比 ${ratioText(figures.profit_loss_ratio)}`)}${averageVersusHtml(figures)}</div>`);
}

const readDays = () => ledgerRead("home:days", "/days", { market: account.market });

function monthPanel() {
  const read = readDays();
  if (read.state !== "ready") return panelHtml(pendingHtml(read));
  const month = shownMonth(read.data.months, state.month, ledgerToday());
  return panelHtml(monthHeadHtml(read.data.months, month) + calendarHtml(read.data.days, month, "day", state.day));
}

function stocksPanel(stocks) {
  const shown = [...stocks.filter((stock) => stock.profit > 0).slice(0, SHOWN_STOCKS), ...stocks.filter((stock) => stock.profit < 0).slice(-SHOWN_STOCKS)];
  const scale = barScale(shown.map((stock) => stock.profit));
  return panelHtml(`${headHtml("個股賺賠", linkHtml(`全部 ${stocks.length} 檔`, "go", "stockStats"))}
    <div class="account-bars">${shown.map((stock) => `<button class="account-link" type="button" ${act("toStock", stock.code)}>${stockHtml(stock)}</button>${barHtml(stock.profit, scale)}<span class="account-number">${profit(stock.profit)}</span>`).join("")}</div>`);
}

function dayPanel(date) {
  const read = ledgerRead(`home:day:${date}`, "/day", { market: account.market, date });
  if (read.state !== "ready") return panelHtml(headHtml(date, linkHtml("關閉", "day", date)) + pendingHtml(read));
  const { trades, pairs } = read.data, realized = readDays().data?.days.find((day) => day.date === date)?.profit;
  return panelHtml(`${headHtml(`${date}${Number.isFinite(realized) ? `　${profit(realized)}` : ""}`, `<span class="account-head-tools">${dayTabsHtml("dayTab", trades.length, pairs.length, state.dayTab)}${linkHtml("關閉", "day", date)}</span>`)}
    ${state.dayTab === "pairs" ? dayPairsHtml(read.data) : dayTradesHtml(read.data)}`);
}

function storyPanel(pair, title, empty, width) {
  if (!pair) return panelHtml(emptyStateHtml(empty));
  return `<div class="account-panel is-clickable" ${toPairAttrs(pair)}>${pairStoryHtml(pair, { title, width })}</div>`;
}

function holdingsPanel(overview) {
  const capital = account.dashboard?.capital?.[account.market] || {}, held = (account.dashboard?.positions || []).filter((position) => position.market === account.market);
  const positions = withUnrealizedPnl(held, (code) => account.positionMarks?.mark(code) ?? null);
  const pending = capital.pending?.length ? capital.pending.map((part) => `${dayText(part.settlement_date)} ${profit(part.amount)}`).join("　") : "無";
  const rows = positions.map((position) => {
    const last = overview.last_trades[position.code];
    const lastText = last ? `${dayText(last.date)} ${last.time} ${sideHtml(last.action)} ${qtyText(last.qty)} 股 @ ${price(last.avg_price)}` : MISSING;
    return rowHtml([stockCell(position), qtyText(position.qty), price(position.avg_cost), money(position.cost_amount), price(position.mark_price),
      profit(position.unrealized_pnl), lastText], { attrs: toTradesAttrs(position), key: position.code });
  });
  return panelHtml(`${headHtml("庫存", figuresHtml([["庫存成本", money(overview.holding_cost)], ...(capital.principal === undefined ? [] : [["本金", money(capital.principal)]]), ["待交割", pending],
    ["今日已用額度", capital.daily_limit > 0 ? `${money(capital.used_today)} / ${money(capital.daily_limit)}` : money(capital.used_today)]]))}
    ${tableHtml(ACCOUNT_HOLDINGS_COLUMNS, rows, { empty: "目前沒有庫存" })}`);
}

const readOverview = () => ledgerRead("home", "/overview", { market: account.market, period: state.period });

export const homeView = {
  actionsHtml: () => segmentsHtml("period", PERIODS, state.period),

  html(layout) {
    const { width, narrow } = layout();
    const read = readOverview();
    if (read.state !== "ready") return pendingHtml(read);
    const overview = read.data, story = narrow ? width - 32 : Math.floor((width - 14) / 2) - 32;
    return `<div class="account-row is-lead">${profitPanel(overview, width)}${sourcePanel(overview)}</div>
      <div class="account-row">${monthPanel()}${state.day ? dayPanel(state.day) : stocksPanel(overview.stocks)}</div>
      <div class="account-row is-stories">${storyPanel(overview.best, "最賺一筆", "沒有獲利交易", story)}${storyPanel(overview.worst, "最賠一筆", "沒有虧損交易", story)}</div>
      ${holdingsPanel(overview)}`;
  },

  actions: {
    period(value) { state.period = value; hovered = null; },
    month(value) { state.month = value; state.day = ""; },
    day(value) { state.day = state.day === value ? "" : value; },
    dayTab(value) { state.dayTab = value; },
    /** 賺賠來源's kind, over the same days. */
    toPairs(kind) {
      const { period, start, end } = readOverview().data;
      Object.assign(pageState.pairs, { query: "", kind, result: "all", span: period === "week" ? "" : period, start, end });
      accountHooks.show("pairs");
    },
    toStock(code) {
      Object.assign(pageState.stockStats, { code, query: "", kind: "all" });
      accountHooks.show("stockStats");
    },
  },

  /** The mouse over the curve reads its nearest day; `chart` is null once it leaves. */
  hover(chart, clientX) {
    const width = Number(chart?.dataset.accountCurve), box = chart?.getBoundingClientRect();
    const next = chart && curve.length ? curveIndexAt(curve, width, (clientX - box.left) / box.width * width) : null;
    if (next === hovered) return;
    hovered = next;
    accountHooks.redraw();
  },
};

