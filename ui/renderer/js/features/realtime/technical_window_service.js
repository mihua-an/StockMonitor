// What the candles read. technicalViewService is their service on every live screen (個股走勢's through live_view_models.js
// technicalAnalysisService, Futu 個股走勢's through futuTechnicalService); createTechnicalWindowService is the detached
// window's, its own views over the window's realtime connection -- the product list and the header read each product's
// summary view through it too.
import { apiGet } from "../../core/api.js";
import { MarketDataGateway } from "../../market_data/market_data_gateway.js";
import { futuCanonicalViewSpec } from "../../market_data/moomoo_symbol.js";
import { stockCanonicalViewSpec } from "../../market_data/stock_view_spec.js";
import { getRealtimeViewSnapshot, selectRealtimeView, subscribeRealtimeSession, subscribeRealtimeView } from "../../market_data/realtime.js";
import { subscribeEquityDate } from "../../market_data/equity_trading_date.js";
import { downloadOlderBars, loadTechnicalHistory } from "./technical_history_api.js";

/** What the candles read, 個股走勢's and the detached window's: the view a code means (`baseSpec`, its session
 * authority's), the session today's bars belong to, the bars' history, and the candles' live view from `gateway`.
 * `onKeyChange(listener)` is called whenever the trading date behind key() changes and returns its unsubscribe. */
export function technicalViewService({ gateway, baseSpec, sessionDate, onKeyChange }) {
  const product = (code) => { const { code: canonical, market } = baseSpec(code); return { code: canonical, market }; };
  return {
    // Its views run on by themselves: a day that ends here ended (technical_candles.js follow).
    live: true,
    // Which view a code means right now; "" until the session authority names a trading date (App start).
    key(code) { const base = baseSpec(code); return base.code && base.trading_date ? `${base.code}|${base.trading_date}` : ""; },
    // The session today's bars belong to: history is what came before it.
    sessionDate,
    history({ code, resolution, before, limit }) {
      const { code: canonical, market, session } = baseSpec(code);
      return loadTechnicalHistory({ code: canonical, market, session, resolution, before, limit });
    },
    /** The broker's bars before `before`, followed to the download's end (technical_history_api.js). */
    downloadOlder: (code, before, options) => downloadOlderBars({ ...product(code), before }, options),
    onKeyChange,
    subscribe(code, listener) {
      const base = baseSpec(code);
      if (!base.code || !base.trading_date) return null;
      const spec = { ...base, channels: ["trend", "day"] };
      let frame = 0;
      const deliver = () => { frame = 0; listener(gateway.snapshot(spec)); };
      // Read the cached view once here; the subscription reports only later changes.
      const unsubscribe = gateway.subscribe(spec, () => { if (!frame) frame = requestAnimationFrame(deliver); }, { replayCached: false });
      if (gateway.snapshot(spec)) deliver();
      return () => { if (frame) cancelAnimationFrame(frame); unsubscribe(); };
    },
  };
}

/** Futu 個股走勢's candles. Its view names no date (Market Runtime serves the current New York one), so the date is the
 * one that view shows; the panel follows it on every frame, so nothing announces a change. */
export function futuTechnicalService(gateway) {
  const baseSpec = (code) => {
    const spec = futuCanonicalViewSpec(code);
    const shown = selectRealtimeView(spec, (view) => ({ date: String(view?.trading_date || "").slice(0, 10) }));
    return { ...spec, trading_date: shown?.date || "" };
  };
  return technicalViewService({ gateway, baseSpec, sessionDate: (code) => baseSpec(code).trading_date, onKeyChange: () => () => {} });
}

// `futuresPartition`: the futures session this window reads a futures month in (Workspace's dock); a window that shows
// only stocks has none.
export function createTechnicalWindowService({ subscribeSession = subscribeRealtimeSession, subscribeView = subscribeRealtimeView,
  getSnapshot = getRealtimeViewSnapshot, futuresPartition = () => null } = {}) {
  const gateway = new MarketDataGateway({ subscribeView, getSnapshot });
  const dateListeners = new Set();
  let tradingDate = "";
  // A session that names no 台股 day (A's equity null) keeps the day shown; only a new valid day rebinds the views.
  const release = subscribeEquityDate(subscribeSession, (date) => {
    tradingDate = date;
    for (const listener of [...dateListeners]) listener();
  });
  const baseSpec = (code) => stockCanonicalViewSpec(code, tradingDate, futuresPartition());
  const summarySpec = (code) => ({ ...baseSpec(code), channels: ["summary"] });
  return {
    ...technicalViewService({
      gateway, baseSpec,
      sessionDate: () => tradingDate,
      onKeyChange(listener) { dateListeners.add(listener); return () => dateListeners.delete(listener); },
    }),
    // The API, not desktopAPI.loadWatchPagesLocal: that channel answers only the main window.
    watchPages: () => apiGet("/api/watch-pages"),
    /** One product's summary: `listener()` on every change; quoteRead(code) reads it. */
    subscribeQuote(code, listener) {
      const spec = summarySpec(code);
      if (!spec.code || !spec.trading_date) return null;
      return gateway.subscribe(spec, () => listener(), { replayCached: false });
    },
    quoteRead(code) { const spec = summarySpec(code); return spec.trading_date ? gateway.readSnapshot(spec) : null; },
    /** The summary's own fields a product row carries beside its read model: 漲跌, 漲幅, 漲跌停, 試撮 (displayQuote). */
    quoteFields(code) { const spec = summarySpec(code); return spec.trading_date ? gateway.snapshot(spec)?.summary || null : null; },
    dispose() { release?.(); dateListeners.clear(); },
  };
}
