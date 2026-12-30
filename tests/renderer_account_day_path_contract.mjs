// 帳務 最賺／最賠's 走勢 (features/account/day_paths.js). A day that is over and not held here is asked of the broker
// through the real downloadOlderBars, so the request the server gets names the code, the market and the day after; a
// refused request is a failure, not "no data". Today is Market Runtime's live view and never a download. Only an answer
// about a day that is over is kept: a failure, a spent quota and today's path last while a card shows them.
import assert from "node:assert/strict";
import { installRealtimeHarness } from "./support/realtime_socket_harness.mjs";

const { setTimeout: realSetTimeout } = globalThis;
const live = installRealtimeHarness();
// The download poll waits real time, cut short.
globalThis.setTimeout = (fn, ms) => realSetTimeout(fn, Math.min(ms, 20));
globalThis.requestAnimationFrame = (fn) => { realSetTimeout(fn, 0); return 1; };
globalThis.cancelAnimationFrame = () => {};
globalThis.document = { getElementById: () => null, querySelector: () => null, querySelectorAll: () => [], addEventListener() {}, removeEventListener() {} };

// The provider as /api/history/kline/older answers: one job per product, a request during it joins it.
const calls = [], stored = new Set();
let refuse = false, quota = false, idle = 0, job = null, reads = 0;
const body = (value, status = 200) => ({ ok: status < 400, status, json: async () => value });
const dayBefore = (date) => new Date(Date.parse(`${date}T00:00:00Z`) - 86_400_000).toISOString().slice(0, 10);
globalThis.fetch = async (url, options = {}) => {
  options.signal?.throwIfAborted();   // as the browser refuses a request already let go
  const target = new URL(String(url), "http://127.0.0.1");
  const query = Object.fromEntries(target.searchParams);
  if (target.pathname === "/api/history/day-path") {
    reads += 1;
    const held = stored.has(query.date);
    return body({ ok: true, points: held ? [{ time: "09:00", price: 20 }] : [], prev_close: held ? 19 : null });
  }
  assert.equal(target.pathname, "/api/history/kline/older");
  if (options.method === "POST") {
    const asked = JSON.parse(options.body);
    calls.push({ request: asked });
    if (refuse) return body({ ok: false, error: "invalid code" }, 400);
    if (quota) return body({ ok: true, state: "QUOTA_FULL" });
    if (!job) job = dayBefore(asked.before);
    return body({ ok: true, state: "RUNNING" });
  }
  calls.push({ status: query });
  if (idle) { idle -= 1; job = null; return body({ ok: true, state: "IDLE" }); }
  const day = job;
  job = null;
  stored.add(day);
  return body({ ok: true, state: "DONE", start_date: day, end_date: day });
};

const { accountHooks } = await import("../ui/renderer/js/features/account/account_state.js");
let redraws = 0;
accountHooks.redraw = () => { redraws += 1; };
const { dayPath, releaseUnshownDayPaths } = await import("../ui/renderer/js/features/account/day_paths.js");
const { pairStoryHtml } = await import("../ui/renderer/js/features/account/pair_story.js");
const settled = async (entry) => {
  for (let i = 0; i < 100 && entry.state === "loading"; i += 1) await new Promise((resolve) => { setTimeout(resolve, 50); });
  return entry;
};

const drawn = await settled(dayPath("2026-06-30", "6116"));
assert.deepEqual(calls, [
  { request: { code: "6116", market: "STK", before: "2026-07-01" } },
  { status: { code: "6116", market: "STK" } },
]);
assert.equal(drawn.state, "ready");
assert.deepEqual([drawn.points.length, drawn.prevClose], [1, 19]);

// 最賺 and 最賠 of the same stock on two days, asked for together: both are drawn.
const pair = await Promise.all([dayPath("2026-06-23", "6116"), dayPath("2026-06-24", "6116")].map(settled));
assert.deepEqual(pair.map((entry) => [entry.state, entry.points.length]), [["ready", 1], ["ready", 1]]);

// A chart's download of another day is running: this request joins it, then asks for its own day.
job = "2026-05-01";
const joined = await settled(dayPath("2026-05-20", "6116"));
assert.deepEqual([joined.state, joined.points.length], ["ready", 1]);

// The request it joined needed no download (IDLE): this asks for its own.
idle = 1;
calls.length = 0;
const own = await settled(dayPath("2026-05-13", "6116"));
assert.deepEqual([own.state, own.points.length, calls.filter((call) => call.request).length], ["ready", 1, 2]);

// A page drawn without a card lets go of what is not kept: a failure and a spent quota are read again the next time the
// card is shown, a day that was answered is not.
refuse = true;
const refused = await settled(dayPath("2026-06-25", "6116"));
assert.equal(refused.state, "failed");
assert.equal(refused.note, "這天的走勢讀取失敗（原因：invalid code）", "and the card says why");
releaseUnshownDayPaths();
assert.equal(dayPath("2026-06-25", "6116"), refused, "shown by the last draw: the same answer, not asked again by every draw");
releaseUnshownDayPaths();
releaseUnshownDayPaths();
refuse = false;
const again = await settled(dayPath("2026-06-25", "6116"));
assert.deepEqual([again.state, again.points.length], ["ready", 1], "a failure is read again");
quota = true;
const spent = await settled(dayPath("2026-06-26", "6116"));
assert.match(spent.note, /額度已用完/);
quota = false;
// The page stays open over midnight: the new day has a new quota.
const realNow = Date.now;
Date.now = () => realNow() + 86_400_000;
const nextMorning = await settled(dayPath("2026-06-26", "6116"));
assert.deepEqual([nextMorning.state, nextMorning.points.length, nextMorning.note], ["ready", 1, ""], "a new day asks again");
Date.now = realNow;
releaseUnshownDayPaths();
releaseUnshownDayPaths();
const before = reads;
assert.equal(dayPath("2026-06-30", "6116"), drawn, "a day that is over is kept");
assert.equal(reads, before);

// A card gone while its download runs: nothing follows it any more.
calls.length = 0;
dayPath("2026-04-10", "6116");
releaseUnshownDayPaths();
releaseUnshownDayPaths();
await new Promise((resolve) => { realSetTimeout(resolve, 80); });
assert.equal(calls.length, 0, "let go before it was asked of the broker");

// ---- today
const realtime = await import("../ui/renderer/js/market_data/realtime.js");
const { taipeiDateKey } = await import("../ui/renderer/js/market_data/taipei_time.js");
const TODAY = taipeiDateKey(Date.now());
realtime.startRealtimeStream();
const socket = live.sockets[0];
socket.ready();
calls.length = 0;
const readsBefore = reads;
const today = dayPath(TODAY, "2330");
assert.equal(today.state, "loading");
await live.settle(() => socket.sentOfType("view.subscribe").length > 0);
const asked = socket.sentOfType("view.subscribe")[0].payload;
assert.deepEqual([asked.market, asked.code, asked.trading_date, asked.session, [...asked.channels].sort()], ["STK", "2330", TODAY, "DAY", ["summary", "trend"]]);
const identity = { request_id: asked.request_id, subscription_id: "sub-today", stream_id: "stream-today", session_generation: 1 };
const minute = (time, price, extra = {}) => ({ time, timestamp: `${TODAY}T${time}:00+08:00`, price, close: price, state: "FINALIZED", ...extra });
socket.frame({ type: "view.subscription.accepted", payload: { ...identity, watermark: 1 } });
socket.frame({ type: "view.snapshot", payload: { ...identity, watermark: 1, sequence: 1,
  session_key: { source: "shioaji", market: "STK", logical_code: "2330", trading_date: TODAY, session: "DAY" },
  summary: { current: 101, reference_price: 99 }, trend: [minute("09:00", 100), minute("09:01", 101, { state: "FORMING", forming: true })] } });
await settled(today);
assert.deepEqual([today.state, today.points, today.prevClose], ["ready", [{ time: "09:00", price: 100 }], 99], "the ended minutes and 昨收");
assert.deepEqual([today.closed, drawn.closed], [false, true], "a running day has no close yet, a day that is over has");
const said = () => pairStoryHtml({ realized_date: TODAY, market: "台股", trade_type: "當沖", direction: "多", code: "2330", name: "台積電", qty: 1000, profit: 1000, roi: 0.01, hold_period: 5, buy_trade_id: "B", sell_trade_id: "S",
  entry: { buy: true, day: TODAY, time: "09:00", price: 100 }, exit: { buy: false, day: TODAY, time: "09:05", price: 101 } }).match(/現價|當天收盤/g);
assert.deepEqual(said(), ["現價"], "the card does not call a running day's newest price its close");
const minuteDelta = async (sequence, point) => {
  socket.frame({ type: "view.delta", payload: { ...identity, sequence, previous_sequence: sequence - 1, delta_type: "trend.upsert", payload: point } });
  await new Promise((resolve) => { realSetTimeout(resolve, 30); });
};
redraws = 0;
await minuteDelta(2, minute("09:01", 101.5, { state: "FORMING", forming: true }));
assert.equal(redraws, 0, "a trade inside the forming minute draws nothing");
await minuteDelta(3, minute("09:01", 102));
assert.deepEqual([today.points.at(-1), redraws], [{ time: "09:01", price: 102 }, 1], "today's path goes on as minutes end");
await minuteDelta(4, minute("13:29", 103));
assert.equal(today.closed, false, "13:29 is not the close");
await minuteDelta(5, minute("13:30", 104, { state: "FORMING", forming: true }));
assert.equal(today.closed, false, "nor is the closing auction's minute before it ended");
await minuteDelta(6, minute("13:30", 104));
assert.deepEqual([today.points.at(-1).price, today.closed], [104, true], "the closing auction's minute is");
assert.deepEqual(said(), ["當天收盤"]);
assert.deepEqual([calls, reads], [[], readsBefore], "today is neither downloaded nor read from the store");
releaseUnshownDayPaths();
assert.equal(socket.sentOfType("view.unsubscribe").length, 0, "a shown card keeps its view");
releaseUnshownDayPaths();
assert.equal(socket.sentOfType("view.unsubscribe").length, 1, "the card is gone: its view is released");

console.log("account day path download contract passed");
process.exit(0);
