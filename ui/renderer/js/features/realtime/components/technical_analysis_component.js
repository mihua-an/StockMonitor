import { TrendChartComponent } from "../../../core/components/trend_chart_component.js";
import { expandPickerHtml } from "../../../core/components/expand_picker.js";
import { TECHNICAL_TIMEFRAMES as TIMEFRAMES } from "../technical_series.js";
import { candleStageHtml, storedTimeframe, TechnicalCandles } from "../technical_candles.js";

/**
 * 歷史回放's (and 配對回放's) 技術分析: the 個股走勢 surface -- same header and info rows, because it IS a mounted
 * 個股走勢 component -- with candlesticks in place of the line: minute, daily, weekly and monthly timeframes, the focused
 * bar's 開/高/低/收/量 beside it, wheel to scroll, Ctrl + wheel to zoom, a crosshair and a volume overlay.
 *
 * The candles are technical_candles.js, the same as 即時報價's 個股走勢 (trend_timeframes.js) and the detached window's
 * (technical_window_component.js).
 */

function toolbarHtml(timeframe) {
  return `<div class="technical-analysis-toolbar" data-role="ta-toolbar">
    ${expandPickerHtml({ options: TIMEFRAMES, current: timeframe }, 'data-role="ta-timeframe" aria-label="K 棒時間尺度"')}
    <div class="technical-analysis-ohlcv" data-role="ta-ohlcv"></div>
  </div>`;
}

export class TechnicalAnalysisComponent {
  constructor() {
    this.surface = null;
    this.candles = null; this.cleanup = [];
  }

  // The chart and history live in the candles; the tests and the page read them here.
  get chart() { return this.candles?.chart || null; }
  get history() { return this.candles?.history || null; }

  mount({ host, context }) {
    // The replay's own trend view, on a slot id of its own. The candles come from context.services.technicalAnalysis.
    this.dataKey = "trendChart";
    // The surface without its line chart: the candles below are the only chart here (N03).
    this.surface = new TrendChartComponent({ dataKey: this.dataKey, variant: "stock", lineChart: false });
    this.surface.mount({ host, context, hydrate: false, slotId: "technicalAnalysis" });
    const root = host.querySelector(".trend-chart");
    root?.classList.add("technical-analysis");
    const stage = root?.querySelector?.(".trend-chart-stage");
    if (!stage) return;
    // A remount may get back the parked surface of the last one, K-line nodes included.
    root.querySelectorAll('[data-role^="ta-"]').forEach((node) => node.remove());
    stage.insertAdjacentHTML("beforebegin", toolbarHtml(storedTimeframe()));
    stage.insertAdjacentHTML("beforeend", candleStageHtml());
    this.candles = new TechnicalCandles({ root, stage, service: context?.services?.technicalAnalysis });
    // The selected symbol, else the code of the view this tab wraps: that view can be drawn before anything publishes
    // its stock to the symbol store.
    let viewCode = "";
    const follow = () => this.candles?.follow(String(context?.symbolStore?.getSelectedSymbol?.() || viewCode || "").trim().toUpperCase());
    this.cleanup.push(context?.symbolStore?.subscribe?.(follow) || (() => {}));
    this.cleanup.push(context?.dataSource?.subscribe?.(this.dataKey, (vm) => {
      viewCode = String(vm?.symbol || vm?.displayCode || viewCode || "");
      follow();
    }) || (() => {}));
    // The replay changing is the readiness transition this tab binds on.
    this.cleanup.push(context?.services?.technicalAnalysis?.onKeyChange?.(follow) || (() => {}));
    follow();
  }

  update(vm) { this.surface?.update(vm); }
  resize() { this.surface?.resize?.(); this.candles?.resize(); }

  destroy() {
    for (const fn of this.cleanup.splice(0)) try { fn(); } catch (error) { console.warn("[technical analysis: cleanup] failed", error); }
    this.candles?.destroy(); this.candles = null;
    this.surface?.destroy(); this.surface = null;
  }
}
