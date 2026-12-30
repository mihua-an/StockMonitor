// A recorded day for 交易模擬's tests: `syntheticDay()` is small and made here, `walk()` runs any day through the engine the
// way 即時報價 does and answers everything the page was sent, `spoiled()` is the same day with whatever comes after a
// moment made wrong.
import { RecordedDay } from "../../ui/renderer/js/features/trade_simulator/engine/recorded_day.js";
import { Answers } from "../../ui/renderer/js/features/trade_simulator/engine/answers.js";
import { Viewer } from "../../ui/renderer/js/features/trade_simulator/engine/viewer.js";

export const OPEN_MS = 540 * 60000;
const terms = (tax) => ({ amount_rounding: "floor", fee_rate: "0.000399", min_fee: "1", fee_rounding: "ceil", sell_tax_rate: tax, tax_rounding: "floor" });
export const TERMS = { stock: { ordinary: terms("0.003"), day_trade: terms("0.0015") }, etf: { ordinary: terms("0.001"), day_trade: terms("0.001") } };
export const PRICE_POLICY = { tick_tables: { stock: [["10", "0.01"], ["50", "0.05"], ["100", "0.1"], ["500", "0.5"], ["1000", "1"], [null, "5"]] }, tick_table_of_kind: { stock: "stock", etf: "stock" } };

/** The sessions as service/trade_simulator/reads.py gives them of config/trading_sessions.json. */
export const HOURS = {
  stock: { open: 540, close: 810, last_continuous: 804, publication: 813, late_allowance_ms: 5000 },
  index: { open: 540, close: 810, last_continuous: 810, publication: 813, late_allowance_ms: 5000 },
  futures: { open: 525, close: 825, last_continuous: 825, publication: null, late_allowance_ms: 5000 },
  night: { open: 900, close: 1740, last_continuous: 1740, publication: null, late_allowance_ms: 5000 },
  us: [["OVERNIGHT", 0, 239, true], ["PRE", 240, 569, false], ["REGULAR", 570, 959, false], ["POST", 960, 1199, false], ["OVERNIGHT", 1200, 1439, false]].map(([session, open, close, continues]) => ({ session, open, close, continues })),
  orders_from: 510,
};

/** `rows`: one array per row, all of one width. */
const ints = (rows) => Int32Array.from(rows.flat());
const ladder = (levels, depth) => Array.from({ length: depth }, (_, i) => levels[i] || [0, 0]).flat();
export const bookRow = (at, bids, asks, { depth = 5, trial = 0 } = {}) => [at, trial, ...ladder(bids, depth), ...ladder(asks, depth)];
export const tradeRow = (at, price, volume, side, booksBefore, flags = 0) => [at, price, volume, side, flags, booksBefore];

/** A book every second and a print a half second after it, the price walking up and down a tick. */
function walkOf({ from, seconds, base, tick, depth, seed }) {
  const books = [], trades = [];
  let price = base;
  for (let i = 0; i < seconds; i += 1) {
    const at = from + i * 1000, step = ((i * 7 + seed) % 5) - 2;
    price = Math.max(base - 20 * tick, Math.min(base + 20 * tick, price + (step > 0 ? tick : step < 0 ? -tick : 0)));
    books.push(bookRow(at, Array.from({ length: depth }, (_, l) => [price - (l + 1) * tick, 20 + ((i + l) % 9)]), Array.from({ length: depth }, (_, l) => [price + l * tick, 15 + ((i * 3 + l) % 11)]), { depth }));
    trades.push(tradeRow(at + 500, i % 2 ? price : price - tick, 1 + (i % 6) * 3, i % 2 ? 1 : -1, books.length));
  }
  return { books, trades };
}

/** Two stocks, a US stock in its overnight hours, 加權 and one 產業指數, 台指期 with the night before it, events and models.
 * `late`: 2344 trades again at 13:24:59 at 101 and its closing match comes at 13:33 at 99, and 加權 publishes its close then. */
export function syntheticDay({ day = "2026-12-23", seconds = 1500, late = false } = {}) {
  const tapes = {}, tradeRows = [], bookRows = [];
  const add = (code, { books, trades }) => { const at = [tradeRows.flat().length, bookRows.flat().length]; tradeRows.push(trades.flat()); bookRows.push(books.flat()); tapes[code] = [at[0], trades.flat().length, at[1], books.flat().length]; };
  const first = walkOf({ from: OPEN_MS, seconds, base: 1000000, tick: 5000, depth: 5, seed: 1 });
  if (late) {
    first.books.push(bookRow(804 * 60000 + 58000, [[1005000, 20]], [[1010000, 15]]));
    first.trades.push(tradeRow(804 * 60000 + 59000, 1010000, 3, 1, first.books.length), tradeRow(813 * 60000, 990000, 40, -1, first.books.length, 2));
  }
  add("2344", first);
  add("0050", walkOf({ from: OPEN_MS + 200, seconds, base: 900000, tick: 1000, depth: 5, seed: 3 }));
  add("US.TSM", walkOf({ from: OPEN_MS - 600000, seconds: seconds + 600, base: 2000000, tick: 100, depth: 10, seed: 2 }));
  const quote = (at, price) => [at, price, 100, 110, 90, Math.round((at - OPEN_MS) / 1000) + 1000, price, 5000];
  const quotes = { TAIEX: [], IX0028: [], TXFR1: [] };
  for (let i = 0; i < seconds / 5; i += 1) {
    const at = OPEN_MS + i * 5000;
    quotes.TAIEX.push([...quote(at, 230000000 + i * 1000), 500 + i, 300, 50, 5, 1]);
    quotes.IX0028.push([...quote(at, 5000000 + i * 100), null, null, null, null, null]);
    quotes.TXFR1.push([...quote(at, 230500000 + i * 2000), 2]);
  }
  if (late) quotes.TAIEX.push([...quote(813 * 60000, 229990000), 500, 300, 50, 5, 1]);
  const history = Array.from({ length: 60 }, (_, i) => [1200 + i, 2000000, 2001000, 1999000, 2000500, 10, 2000000, 20000, true]);
  const event = (code, seconds_, label) => [OPEN_MS + seconds_ * 1000, { event_id: `win1_up:3:${code}:${day}:DAY:${540 + Math.floor(seconds_ / 60)}`, event_origin: "analysis_runtime", rule_id: "win1_up", label, direction: "up", priority: 400,
    trigger_minute: 540 + Math.floor(seconds_ / 60), triggered_at_ns: String(BigInt(Date.parse(`${day}T09:00:00+08:00`) + seconds_ * 1000) * 1000000n), trading_date: day, code, market: "STK", session: "DAY", state: "ACTIVE", revision: 1, detail: {}, value: 1, threshold: 0.8, unit: "percent", model_predictions: {} }];
  const doc = { format: 3, day, us_dates: [previous(day), day], us_shift: 660, us_from: 525, us_summer: false, us_regular: previous(day), us_closes: { [previous(day)]: 960 }, settles: next(day, 2),
    stocks: { 2344: { delay_ms: 80, reference_price: 1000000, limit_up: 1100000, limit_down: 900000, baseline: { 540: 100 } }, "0050": { delay_ms: null, reference_price: 900000, limit_up: 990000, limit_down: 810000, baseline: {} } },
    idx: { TAIEX: { reference_price: 229000000 }, IX0028: { reference_price: 4900000 } }, fut: { TXFR1: { reference_price: 230000000, limit_up: 253000000, limit_down: 207000000 } },
    night: { trading_date: previous(day), minutes: Array.from({ length: 30 }, (_, i) => [900 + i, 230000000, 230100000, 229900000, 230000000, 50, 230000000]) },
    us: { "US.TSM": { delay_ms: 40, reference_price: 1990000, next_reference_price: 1975000, day_bar: [1985000, 2010000, 1970000, 1975000, 123456], baseline: {} } }, us_history: { "US.TSM": { [previous(day)]: history } },
    quotes, events: [event("2344", 30, "1分急拉"), event("0050", 400, "1分急拉"), event("2344", 900, "3分急拉")],
    models: { 2344: [[OPEN_MS + 30000, OPEN_MS + 30000, { "5m_up": [0.61, "m1", "run-20261217T205248Z-114d03", true] }], [OPEN_MS + 900000, OPEN_MS + 900000, { "5m_up": [0.44, "m1", "run-20261217T205248Z-114d03", true] }]] }, tapes };
  const session = { ok: true, day, hours: HOURS, names: { 2344: { name: "華邦電", type: "stock", market: "tse", industry_name: "半導體", index: "IX0028" }, "0050": { name: "元大台灣50", type: "etf", market: "tse", industry_name: "", index: null }, "US.TSM": { name: "台積電 ADR", type: "", market: "", industry_name: "", index: null } },
    indexes: [{ code: "IX0028", name: "半導體類指數", market: "tse" }], large_order: { rule_id: "r1", threshold_type: "volume", threshold: 12, episode_gap_ms: 500, currency: "TWD" }, price_policy: PRICE_POLICY, terms: TERMS, capital: { principal: 3000000, limit: 0 },
    actual: { 2344: [{ side: 1, qty: 1000, in: 100, out: 101, in_time: "09:02", out_time: "09:05", profit: 500 }] } };
  return { session, doc, trades: ints(tradeRows).buffer, books: ints(bookRows).buffer };
}
const next = (day, days) => new Date(Date.parse(`${day}T00:00:00Z`) + days * 86400000).toISOString().slice(0, 10);
const previous = (day) => next(day, -1);

/** The day with every figure after `ms` made wrong; the times, the trial flags and the order of things stay. */
export function spoiled({ session, doc, trades, books }, ms) {
  const wrong = structuredClone({ session, doc, trades, books });
  const bad = (value) => (typeof value === "number" ? value * 3 + 7 : value);
  for (const rows of Object.values(wrong.doc.quotes)) for (const row of rows) if (row[0] > ms) for (let i = 1; i < row.length; i += 1) row[i] = bad(row[i]);
  for (const row of wrong.doc.events) if (row[0] > ms) Object.assign(row[1], { label: "壞的", direction: "down" });
  for (const rows of Object.values(wrong.doc.models)) for (const row of rows) if (row[0] > ms) row[2] = { "5m_up": [0.99, "bad", "bad", false] };
  const prints = new Int32Array(wrong.trades), depths = new Int32Array(wrong.books);
  for (const [code, [at, count, bookAt, bookCount]] of Object.entries(wrong.doc.tapes)) {
    for (let i = at; i < at + count; i += 6) if (prints[i] > ms) for (const j of [1, 2, 3, 4]) prints[i + j] = bad(prints[i + j]);
    const width = code.startsWith("US.") ? 42 : 22;
    for (let i = bookAt; i < bookAt + bookCount; i += width) if (depths[i] > ms) for (let j = 2; j < width; j += 1) depths[i + j] = bad(depths[i + j]);
  }
  return wrong;
}

const ALL = ["summary", "trend", "trades", "orderbook", "tradeflow", "price_volume", "signals"];
/** Runs `files` from the open to `until` with every product subscribed and three orders in, then reads everything there
 * is to read. `ask`: the main window's reads. Answers { said, pushed, day }: each message's text, how many came on their
 * own, and the day. */
export async function walk(files, until, { ask = async () => ({ pages: [] }), stepMs = 60000 } = {}) {
  const day = new RecordedDay(files), said = [], viewer = new Viewer(day, (type, payload) => said.push(JSON.stringify({ type, payload }))), answers = new Answers(day, ask);
  day.subscribe(() => { viewer.analysedAt = -Infinity; viewer.step(); day.sent(); });   // every step works the analysis out, so two walks are paced alike
  const codes = [...day.stocks.keys()], busy = codes.toSorted((a, b) => day.stocks.get(b).tape.count - day.stocks.get(a).tape.count).slice(0, 3);
  viewer.receive("health", {}); viewer.receive("focus.set", { source: "shioaji", code: busy[0], request_id: "f" }); viewer.receive("events.subscribe", { request_id: "e" });
  const stock = (code) => ({ market: "STK", code, trading_date: day.day, session: "DAY", channels: ALL });
  const views = [...codes.map(stock), ...[...day.indexes.keys()].map((code) => ({ market: "IDX", code, trading_date: day.day, session: "DAY", channels: ["summary", "trend"] })),
    ...["DAY", "NIGHT"].map((session) => ({ market: "FUT", code: "TXFR1", trading_date: day.day, session, channels: ["summary", "trend"] })),
    ...[...day.us.keys()].flatMap((code) => ["", day.evening, day.morning, day.usRegular].map((date) => ({ source: "futu", market: "US", code, trading_date: date, session: "FULL", channels: ["summary", "trend", "trades", "orderbook", ...(date === day.evening ? ["day"] : [])] })))];
  views.forEach((view, i) => viewer.receive("view.subscribe", { ...view, request_id: `v${i}` }));
  // A market buy, a market sell first, and a buy waiting in the best bid's queue.
  day.moveTo(OPEN_MS + 6 * 60000);
  day.session.capital.limit = 0;
  const order = (code, body) => day.desk.answer("POST", "/api/paper-wallet/orders", { code, qty: 1000, ...body }), facts = (code) => day.stocks.get(code).facts, tape = (code) => day.stocks.get(code).tape;
  const market = (code) => ({ price_type: "market", tif: "IOC", reserve_price: facts(code).limit_up / 10000 });
  const orders = [order(busy[0], { side: "買進", ...market(busy[0]) }), order(busy[1], { side: "賣出", ...market(busy[1]) }), order(busy.at(-1), { side: "買進", price: tape(busy.at(-1)).book.bids[0][0] / 10000 })];
  while (day.now < until) day.moveTo(Math.min(until, day.now + stepMs));
  const pushed = said.length;
  for (const id of [...viewer.subscriptions.keys()]) viewer.receive("view.resync", { subscription_id: id, request_id: id });
  for (const code of day.us.keys()) viewer.receive("focus.set", { source: "futu", code, request_id: code });
  for (const code of codes) { viewer.receive("focus.set", { source: "shioaji", code, request_id: code }); viewer.receive("flow.large_orders", { ...stock(code), from_minute: 0, to_minute: 1440, limit: 1000, request_id: code }); }
  const get = async (path, query = "") => said.push(JSON.stringify(await answers.api("GET", path, new URLSearchParams(query), null)));
  await get("/api/trade-detail/page", `logical_code=${busy[0]}&page=1&page_size=100`); await get("/api/trade-detail/page", `logical_code=${busy[0]}&page=2&page_size=100`);
  for (const path of ["orders", "positions", "day", "orders/funds"]) await get(`/api/paper-wallet/${path}`);
  for (const path of ["/api/watch-pages", "/api/security-master/search", "/api/product-catalog/industry-indexes", "/api/futu/watchlist", `/api/product-catalog/industry-indexes/stock/${busy[0]}`]) await get(path, "q=2");
  return { said, pushed, day, viewer, answers, orders };
}
