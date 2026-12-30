// 個股走勢's timeframes: the buttons between the header's name and price (走勢, 1 分 to 月), and the row under the header.
// 走勢 is the surface's own line chart, the row reading its newest minute; any other timeframe draws that product's
// candles (technical_candles.js) in the line's place, the row reading the focused bar. TrendChartComponent makes one of
// these for a live 個股走勢 surface, Shioaji's and Futu's, and gives it every view model.
import { expandPickerHtml, markPicked } from "../../core/components/expand_picker.js";
import { shellElement } from "../../core/component_shell.js";
import { popoutButtonHtml } from "../../core/components/popout_button.js";
import { formatQuoteChange, quoteMoveClass } from "../../core/components/product_quote_header.js";
import { detachedWindowFor } from "../../core/detached_windows.js";
import { morphInto } from "../../core/dom_morph.js";
import { layoutStateStore } from "../../core/layout_state_store.js";
import { numberOrNull } from "../../core/numbers.js";
import { priceText } from "../../core/auction_price.js";
import { escapeHtml, formatQuantity } from "../../core/utility.js";
import { candleStageHtml, TechnicalCandles } from "./technical_candles.js";
import { minuteClock, TECHNICAL_TIMEFRAMES } from "./technical_series.js";

const LINE = "trend";
const OPTIONS = Object.freeze([[LINE, "走勢"], ...TECHNICAL_TIMEFRAMES]);
// { "<pane id>:<variant>": timeframe }: each pane keeps its own, a pane without one shows 走勢.
const STORAGE_KEY = "stockTrendTimeframes";

function storedPaneTimeframe(pane) {
  const value = String(layoutStateStore.read(STORAGE_KEY, {})[pane] ?? "");
  return OPTIONS.some(([key]) => key === value) ? value : LINE;
}

function storePaneTimeframe(pane, timeframe) {
  layoutStateStore.write(STORAGE_KEY, { ...layoutStateStore.read(STORAGE_KEY, {}), [pane]: timeframe });
}

/** The newest minute that has a price: 分鐘, 價格, 漲跌(漲跌幅) against 昨收 (`prevClose`), 量. */
export function newestMinuteHtml(vm = {}) {
  const point = (Array.isArray(vm?.points) ? vm.points : []).findLast((row) => numberOrNull(row?.price ?? row?.close) !== null);
  const price = numberOrNull(point?.price ?? point?.close);
  const reference = numberOrNull(vm?.prevClose);
  const change = price === null || !(reference > 0) ? null : price - reference;
  const volume = numberOrNull(point?.minute_volume ?? point?.volume);
  const tone = quoteMoveClass(change);
  return `<span>${escapeHtml(minuteClock(point?.minute))}</span>`
    + `<span><b class="${tone}">${escapeHtml(price === null ? "--" : priceText(price))}</b></span>`
    + `<span><b class="${tone}">${escapeHtml(formatQuoteChange(change, change === null ? null : change / reference * 100))}</b></span>`
    + `<span>量 <b class="technical-analysis-volume">${escapeHtml(volume === null ? "--" : formatQuantity(volume))}</b></span>`;
}

/** `popout`: K 棒 offers the detached 技術分析 window (its products are Shioaji's). */
export function trendTimeframes(surface, { service, popout = false }) { return new TrendTimeframes(surface, { service, popout }); }

class TrendTimeframes {
  constructor(surface, { service, popout }) {
    this.surface = surface;
    this.service = service;
    this.root = surface.host.querySelector(".trend-chart");
    this.stage = this.root.querySelector(".trend-chart-stage");
    this.pane = surface._surfaceKey();
    this.timeframe = storedPaneTimeframe(this.pane);
    this.candles = null;
    this.vm = {};
    this.controls = surface._controlRole("trend-control-row");
    this.picker = shellElement(`<div class="trend-timeframes">${expandPickerHtml({ options: OPTIONS, current: this.timeframe, place: "start" },
      'data-role="trend-timeframe" aria-label="走勢或 K 棒時間尺度"')}</div>`);
    this.group = this.picker.firstElementChild;
    const header = this.root.querySelector(".product-quote-header");
    header.insertBefore(this.picker, header.querySelector(".product-quote-center"));
    this.row = shellElement(`<div class="technical-analysis-toolbar" data-role="ta-toolbar"><div class="technical-analysis-ohlcv" data-role="ta-ohlcv"></div></div>`);
    this.stage.before(this.row);
    this.readout = this.row.firstElementChild;
    this.popout = popout && detachedWindowFor("technicalWindow") !== null ? shellElement(popoutButtonHtml("ta-popout")) : null;
    this.popout?.addEventListener("click", () => this.#openDetached());
    this.picker.addEventListener("click", (event) => {
      const button = event.target.closest?.("[data-pick]");
      if (button) this.#pick(button.dataset.pick);
    });
    // Opened, the buttons lie over the price: how far they may go before they wrap is the header's room, read once here.
    this.picker.addEventListener("pointerenter", () => {
      const room = header.getBoundingClientRect().right - this.picker.getBoundingClientRect().left;
      this.picker.style.setProperty("--expand-picker-room", `${Math.floor(room)}px`);
    });
    this.offKeyChange = service?.onKeyChange?.(() => this.#follow()) || null;
    this.#show();
  }

  #pick(timeframe) {
    if (timeframe === this.timeframe) return;
    this.timeframe = timeframe;
    markPicked(this.group, timeframe);
    storePaneTimeframe(this.pane, timeframe);
    this.#show();
  }

  // 走勢 or the candles, whichever the timeframe is: the other draws and holds nothing.
  #show() {
    if (this.timeframe === LINE) {
      this.#closeCandles();
      this.surface.showLine(true);
      this.#renderNewestMinute();
      return;
    }
    if (this.candles) { this.candles.setTimeframe(this.timeframe); return; }
    this.surface.showLine(false);
    this.root.classList.add("technical-analysis");
    // The line's own controls (盤中事件, the session buttons) change nothing on candles.
    if (this.controls) this.controls.dataset.chart = "candles";
    if (this.popout) (this.surface.controlsHost || this.row).append(this.popout);
    this.stage.insertAdjacentHTML("beforeend", candleStageHtml());
    this.candles = new TechnicalCandles({ root: this.root, stage: this.stage, service: this.service, timeframe: this.timeframe });
    this.#follow();
  }

  #closeCandles() {
    if (!this.candles) return;
    this.candles.destroy(); this.candles = null;
    for (const role of ["ta-canvas", "ta-latest", "ta-older"]) this.stage.querySelector(`[data-role="${role}"]`)?.remove();
    delete this.root.dataset.taCode; delete this.root.dataset.taKey;
    this.popout?.remove();
    if (this.controls) delete this.controls.dataset.chart;
    this.root.classList.remove("technical-analysis");
  }

  #follow() { this.candles?.follow(String(this.vm?.symbol || "").trim().toUpperCase()); }

  #renderNewestMinute() { morphInto(this.readout, newestMinuteHtml(this.vm)); }

  /** The surface's view model, on every frame. */
  update(vm) {
    this.vm = vm;
    if (this.candles) this.#follow(); else this.#renderNewestMinute();
  }

  resize() { this.candles?.resize(); }

  #openDetached() {
    const symbol = String(this.candles?.code || "");
    if (!symbol || typeof window.desktopAPI?.openDetachedView !== "function") return;
    window.desktopAPI.openDetachedView({
      version: 1, componentId: "technicalWindow", contextMode: "live",
      contextId: String(this.surface.context?.id || "live:realtime"), symbolMode: "pinned", symbol,
    }).catch((error) => console.warn("[stock trend: opening the detached 技術分析 window] failed", error));
  }

  destroy() {
    this.offKeyChange?.();
    this.#closeCandles();
    this.picker.remove();
    this.row.remove();
  }
}
