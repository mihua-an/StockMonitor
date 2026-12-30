import assert from "node:assert/strict";
import { installRealtimeHarness } from "./support/realtime_socket_harness.mjs";

// Futu 個股走勢's candles, over the real view store: their date is the one the product's live view shows ("" until it
// has one), their view and history are that date's, and earlier bars are asked of the product's own market.
const live = installRealtimeHarness({ enabledSources: ["futu"] });
globalThis.requestAnimationFrame = (fn) => { fn(); return 1; };
const requests = [];
globalThis.fetch = async (url, options = {}) => {
  requests.push({ url: String(url), method: options.method || "GET", body: options.body ? JSON.parse(options.body) : null });
  return { ok: true, status: 200, json: async () => ({ ok: true, state: "DONE", start_date: "2026-10-05", bars: [], next_before: null }) };
};

const realtime = await import("../ui/renderer/js/market_data/realtime.js");
const { MarketDataGateway } = await import("../ui/renderer/js/market_data/market_data_gateway.js");
const { futuCanonicalViewSpec } = await import("../ui/renderer/js/market_data/moomoo_symbol.js");
const { futuTechnicalService } = await import("../ui/renderer/js/features/realtime/technical_window_service.js");

const CODE = "US.AAPL", DATE = "2026-12-23";
const service = futuTechnicalService(new MarketDataGateway({ subscribeView: realtime.subscribeRealtimeView, getSnapshot: realtime.getRealtimeViewSnapshot }));
assert.equal(service.key(CODE), "", "no live view yet: no date, no candles");
assert.equal(service.subscribe(CODE, () => {}), null);

realtime.startRealtimeStream();
const socket = live.sockets[0];
socket.ready();
const release = realtime.subscribeRealtimeView(futuCanonicalViewSpec(CODE), () => {}, { stateDelivery: "snapshot-only", replayCached: false });
await live.settle(() => socket.sentOfType("view.subscribe").length >= 1);
const [asked] = socket.sentOfType("view.subscribe");
const identity = { request_id: asked.payload.request_id, subscription_id: "sub-1", stream_id: "stream-1", watermark: 1 };
socket.frame({ type: "view.subscription.accepted", payload: identity });
socket.frame({ type: "view.snapshot", payload: { ...identity, sequence: 1, source: "futu", market: "US", code: CODE, session: "FULL", trading_date: DATE,
  session_key: { market: "US", logical_code: CODE, session: "FULL", trading_date: DATE }, trend: [] } });

assert.equal(service.sessionDate(CODE), DATE, "the date the live view shows");
assert.equal(service.key(CODE), `${CODE}|${DATE}`);
const stop = service.subscribe(CODE, () => {});
await live.settle(() => socket.sentOfType("view.subscribe").length >= 2);
const candles = socket.sentOfType("view.subscribe")[1].payload;
assert.deepEqual([candles.source, candles.market, candles.code, candles.session, candles.trading_date, [...candles.channels].sort()],
  ["futu", "US", CODE, "FULL", DATE, ["day", "trend"]]);

await service.history({ code: CODE, resolution: "day", before: DATE });
const history = new URL(requests.at(-1).url, "http://local").searchParams;
assert.deepEqual(["code", "market", "session", "before"].map((name) => history.get(name)), [CODE, "US", "FULL", DATE]);
assert.deepEqual(await service.downloadOlder(CODE, "2026-11-02"), { state: "DONE", startDate: "2026-10-05" });
assert.deepEqual([requests.at(-1).method, requests.at(-1).body], ["POST", { code: CODE, market: "US", before: "2026-11-02" }]);
await service.downloadOlder("CC.BTCUSD", "2026-11-02");
assert.deepEqual(requests.at(-1).body, { code: "CC.BTCUSD", market: "CC", before: "2026-11-02" });

stop(); release();
console.log("renderer futu technical service contract passed");
process.exit(0);
