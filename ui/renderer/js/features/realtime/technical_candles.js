// The candles of one product on one stage: the chart, the timeframe buttons, the focused bar's readout, the earlier local
// days and, past them, the earlier bars the broker holds. 個股走勢's K 棒 timeframes, 歷史回放's 技術分析 pane and the
// detached 技術分析 window all are this one controller around their own layout. Its nodes are found by role under `root`.
import { KLineChart } from "../../core/trend/kline_chart.js";
import { markPicked } from "../../core/components/expand_picker.js";
import { morphInto } from "../../core/dom_morph.js";
import { MarketPriceColorPolicy } from "../../core/market_color_policy.js";
import { escapeHtml, formatQuantity } from "../../core/utility.js";
import { priceText } from "../../core/auction_price.js";
import { failureReason } from "../../core/user_action.js";
import { TECHNICAL_TIMEFRAMES as TIMEFRAMES, technicalBars, timeframeResolution } from "./technical_series.js";
import { TechnicalHistory } from "./technical_history.js";

const TIMEFRAME_KEY = "technicalAnalysisTimeframeV1";
const OLDER_TEXT = { running: "下載更早的 K 棒…", quota: "額度額滿，無法下載", failed: "下載失敗" };

// The timeframe of 技術分析's own buttons (歷史回放 and the detached window share the one choice).
export function storedTimeframe() {
  try {
    const value = String(localStorage.getItem(TIMEFRAME_KEY) || "5");
    return TIMEFRAMES.some(([key]) => key === value) ? value : "5";
  } catch (error) { console.warn("[technical analysis: reading the timeframe] failed", error); return "5"; }
}

const BAR_FIELDS = ["key", "trading_date", "open", "high", "low", "close", "volume", "label"];
function sameBars(a, b) {
  if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return false;
  for (let index = 0; index < a.length; index += 1) {
    for (const field of BAR_FIELDS) if (a[index][field] !== b[index][field]) return false;
  }
  return true;
}

/** The stage's own nodes: the canvas, the jump to the newest bar and the state of a download. */
export function candleStageHtml() {
  return `<canvas class="technical-analysis-canvas" data-role="ta-canvas"></canvas>`
    + `<button type="button" class="technical-analysis-latest" data-role="ta-latest" aria-label="回到最新" hidden>»</button>`
    + `<div class="technical-analysis-older" data-role="ta-older" role="status" hidden></div>`;
}

function ohlcvHtml(bar, previous, { showDate }) {
  const date = showDate ? `<span class="technical-analysis-date">${escapeHtml(bar?.crosshairLabel ?? bar?.label ?? "--")}</span>` : "";
  if (!bar) return `${date}<span>開 <b>--</b></span><span>高 <b>--</b></span><span>低 <b>--</b></span><span>收 <b>--</b></span><span>量 <b>--</b></span>`;
  const reference = previous?.close ?? bar.open;
  const tone = (value) => MarketPriceColorPolicy.cssClass(value, reference);
  // Two decimals for every product, as the chart's own price marks (auction_price.priceText): an index or a US stock
  // above 1000 keeps its decimals.
  const cell = (label, value) => `<span>${label} <b class="${tone(value)}">${escapeHtml(priceText(value))}</b></span>`;
  return `${date}${cell("開", bar.open)}${cell("高", bar.high)}${cell("低", bar.low)}${cell("收", bar.close)}`
    + `<span>量 <b class="technical-analysis-volume">${escapeHtml(formatQuantity(bar.volume))}</b></span>`;
}

// A finished day out of its last live view, in the shape the history pages have (historyDayBars, periodBars).
function endedDay(state, date) {
  const frames = Object.fromEntries(TIMEFRAMES.filter(([key]) => timeframeResolution(key) === "minute").map(([key]) => [key,
    technicalBars(state, key, date).map((bar) => [bar.minute, bar.open, bar.high, bar.low, bar.close, bar.volume])]));
  return { trading_date: date, frames, daily: technicalBars(state, "D", date)[0] || null };
}

export class TechnicalCandles {
  // `service`: context.services.technicalAnalysis. showDate: the readout's date. No 均價: only the trend shows one
  // (decisions.md).
  // smaPeriods: the chart's moving averages (null: its own). timeframe: the one shown first, when the owner has its own
  // buttons (個股走勢's, which call setTimeframe); otherwise 技術分析's stored one.
  constructor({ root, stage, service, showDate = false, smaPeriods = null, timeframe = storedTimeframe() }) {
    this.root = root; this.service = service; this.showDate = showDate;
    this.timeframe = timeframe;
    this.code = ""; this.viewKey = ""; this.date = ""; this.state = null; this.unsubscribeView = null;
    this.history = new TechnicalHistory(service?.history || null);
    this.older = { state: "idle", reason: "", asked: "", floor: "", follow: new AbortController() };
    this.node = (name) => root.querySelector(`[data-role="${name}"]`);
    this.switches = this.node("ta-timeframe");
    this.onSwitch = (event) => this.#pick(event);
    this.switches?.addEventListener("click", this.onSwitch);
    this.latest = this.node("ta-latest");
    this.chart = new KLineChart(this.node("ta-canvas"), {
      smaPeriods,
      onHover: () => this.#renderOhlcv(),
      onOffsetChange: (offset, { user = false } = {}) => {
        if (this.latest) this.latest.hidden = offset <= 0;
        this.#loadOlderWhenNear();
        if (user) this.#askBrokerAtOldest();
      },
    });
    this.onLatest = () => { this.chart?.jumpToLatest(); if (this.latest) this.latest.hidden = true; };
    this.latest?.addEventListener("click", this.onLatest);
    if (typeof ResizeObserver !== "undefined") {
      this.resizeObserver = new ResizeObserver(() => { this.chart?.schedule(); this.#loadOlderWhenNear(); });
      this.resizeObserver.observe(stage);
    }
  }

  #pick(event) {
    const button = event.target.closest?.("[data-pick]");
    if (!button || button.dataset.pick === this.timeframe) return;
    markPicked(this.switches, button.dataset.pick);
    this.setTimeframe(button.dataset.pick);
    try { localStorage.setItem(TIMEFRAME_KEY, this.timeframe); } catch (error) { console.warn("[technical analysis: saving the timeframe] failed", error); }
  }

  setTimeframe(timeframe) {
    this.timeframe = timeframe;
    this.chart?.jumpToLatest();
    this.#render();
  }

  /**
   * Bind the candles to the view the code means now. A window can open before the session authority names a trading
   * date: there is nothing to subscribe yet. Called again on every update of what it follows, it binds as soon as the
   * view exists and follows a new trading date too.
   */
  follow(code = this.code) {
    const service = this.service;
    const key = code && service?.key ? service.key(code) : "";
    // A view that names no date for a moment (being read again) keeps what is on screen.
    if (code === this.code && (key === this.viewKey || !key) && (this.unsubscribeView || !key)) return;
    this.unsubscribeView?.(); this.unsubscribeView = null;
    // The day on screen just ended (a US date at New York's midnight): it stays on the chart as it stood, in front of
    // the new day, until the K-bar store holds it.
    const ended = service?.live && code === this.code && this.state && this.date ? endedDay(this.state, this.date) : null;
    if (code !== this.code) { this.chart?.jumpToLatest(); this.#resetOlder(); }
    this.state = null;
    this.code = code; this.viewKey = key;
    this.date = key ? String(service.sessionDate?.(code) || "") : "";
    this.history?.reset(code, this.date);
    if (ended && ended.trading_date < this.date) this.history?.hold(ended);
    // What this follows, readable from the DOM when it shows nothing.
    if (this.root?.dataset) { this.root.dataset.taCode = code; this.root.dataset.taKey = key; }
    this.#render();
    if (!key || !service?.subscribe) return;
    this.unsubscribeView = service.subscribe(code, (state) => {
      if (code !== this.code) return;
      this.state = state || null;
      this.#render();
    }) || null;
    if (!this.unsubscribeView) this.viewKey = "";
  }

  // The chart is given new bars only when this timeframe's bars changed: a 1-minute trend point does not move a
  // 5-minute chart until its bar does. The source (the trend, B's fixed K rows or the day block) is immutable: the same
  // array means the same bars, and a new one is compared bar by bar. A history page is a new series too.
  #render() {
    const state = this.state || {};
    const key = String(this.timeframe);
    const source = timeframeResolution(key) === "day" ? state.day?.daily_bar : key === "1" ? state.trend : state.day?.fixed_k?.[`k${key}`];
    if (source === undefined || source !== this.barsSource || key !== this.barsTimeframe || this.history?.version !== this.barsHistory) {
      const today = technicalBars(state, key, this.date);
      this.barsSource = source;
      if (key !== this.barsTimeframe || this.history?.version !== this.barsHistory || !sameBars(today, this.todayBars)) {
        this.barsTimeframe = key;
        this.barsHistory = this.history?.version;
        this.todayBars = today;
        const series = this.history ? this.history.series(key, today) : today;
        this.chart?.setBars(series);
      }
    }
    this.#renderOhlcv();
    this.#loadOlderWhenNear();
  }

  // The next older local page is asked for while less than a screen of bars is held to the left of the view.
  #loadOlderWhenNear() {
    const { chart, history } = this;
    if (!chart || !history || !chart.hasSize() || chart.barsLeftOfView() >= chart.viewCapacity()) return;
    history.loadOlder(this.timeframe).then((added) => {
      if (added && this.history === history) this.#render();
    }).catch((error) => console.warn("[technical analysis: drawing a history page] failed", error));
  }

  #resetOlder() {
    this.older.follow.abort();
    this.older = { state: "idle", reason: "", asked: "", floor: "", follow: new AbortController() };
    this.#showOlder();
  }

  // `reason`: why a download failed.
  #setOlder(state, reason = "") {
    this.older.state = state;
    this.older.reason = reason;
    this.#showOlder();
  }

  #showOlder() {
    const node = this.node("ta-older");
    if (!node) return;
    const { state, reason } = this.older;
    const text = `${OLDER_TEXT[state] || ""}${reason ? `：${reason}` : ""}`;
    if (node.textContent !== text) node.textContent = text;
    node.hidden = !text;
    node.classList.toggle("is-loading", state === "running");
  }

  /**
   * The user scrolled and the view holds the oldest local bar: the broker is asked for the bars before it. Not while
   * the local pages still have more, not past this timeframe's own retention (what came would be aged away), not for a
   * date already asked about, not for a date nothing exists before (`floor`: the daily bars end years before the minutes
   * do, so a product's end is a date, not a state), and never again while the quota is gone.
   */
  #askBrokerAtOldest() {
    const { chart, history, older } = this;
    if (!this.service?.downloadOlder || !chart || !history || !history.code || !history.date) return;
    if (older.state !== "idle" && older.state !== "failed") return;
    if (!history.localExhausted(this.timeframe) || chart.barsLeftOfView() > 0) return;
    const before = history.oldestDate(this.timeframe);
    if (before === older.asked || before <= older.floor || history.reachedHorizon(this.timeframe, before)) return;
    older.asked = before;
    this.#setOlder("running");
    void this.#downloadOlder(before, older);
  }

  // `older`: the state this download belongs to; another product's (resetOlder) aborts it.
  async #downloadOlder(before, older) {
    const { signal } = older.follow;
    const { state, startDate, reason } = await this.service.downloadOlder(this.code, before, { signal });
    if (signal.aborted) return;
    if (state === "QUOTA_FULL") { this.#setOlder("quota"); return; }
    if (state === "END") { older.floor = before; this.#setOlder("idle"); return; }
    if (state === "FAILED") { this.#olderFailed(older, reason); return; }
    let added = false;
    try {
      added = await this.history.mergeDownload(startDate);
    } catch (error) {
      console.warn("[technical analysis: reading back the earlier bars] failed", { before, error });
      if (!signal.aborted) this.#olderFailed(older, failureReason(error));
      return;
    }
    if (signal.aborted) return;
    // Nothing new for the chart: `asked` keeps the date, so the same answer is not asked for again.
    if (added) older.asked = "";
    this.#setOlder("idle");
    this.#render();
  }

  // The next scroll asks again.
  #olderFailed(older, reason) {
    older.asked = "";
    this.#setOlder("failed", reason);
  }

  #renderOhlcv() {
    const node = this.node("ta-ohlcv");
    if (!node || !this.chart) return;
    const bar = this.chart.focusBar();
    const index = bar ? this.chart.bars.indexOf(bar) : -1;
    morphInto(node, ohlcvHtml(bar, index > 0 ? this.chart.bars[index - 1] : null, this));
  }

  resize() { this.chart?.schedule(); }

  destroy() {
    this.older.follow.abort();
    this.unsubscribeView?.(); this.unsubscribeView = null;
    this.resizeObserver?.disconnect(); this.resizeObserver = null;
    this.switches?.removeEventListener("click", this.onSwitch);
    this.latest?.removeEventListener("click", this.onLatest);
    this.history?.reset("", ""); this.history = null;
    this.chart?.destroy(); this.chart = null;
  }
}
