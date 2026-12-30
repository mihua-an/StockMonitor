// 交易模擬's tape accumulates like Rust B (tests/fixtures/tape_cases.json, the same cases in accum.rs): which prints have a
// side, which minute the delayed closing match closes, what is on the price ladder, what is a large order, and how far back
// a rolling window reaches. The live tape and the trade pages show a print alike.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { QuoteLine, Tape } from "../ui/renderer/js/features/trade_simulator/engine/tape.js";
import { usHours } from "../ui/renderer/js/features/trade_simulator/engine/session_hours.js";
import { HOURS, bookRow, tradeRow } from "./support/trade_simulator_day.mjs";

const { cases, windows } = JSON.parse(readFileSync(new URL("./fixtures/tape_cases.json", import.meta.url), "utf8"));
const ms = (clock) => Math.round(clock.split(":").reduce((sum, part) => sum * 60 + Number(part), 0) * 1000), units = (price) => Math.round(price * 10000);
const FLAGS = { "": 0, auction: 2, no_last_sale: 4 };
const known = (flow) => ({ buy: flow[0] + flow[4] + flow[8], sell: flow[1] + flow[5] + flow[9], unknown: flow[2] + flow[6] + flow[10] });

for (const { name, reference, rule, steps, minutes, ladder, large } of cases) {
  const books = [], trades = [], stepOf = [];
  steps.forEach(([kind, clock, ...rest], i) => {
    if (kind === "book") books.push(bookRow(ms(clock), ...rest.map((side) => side.map(([price, volume]) => [units(price), volume]))));
    else { trades.push(tradeRow(ms(clock), units(rest[0]), rest[1], rest[2], books.length, FLAGS[rest[3]])); stepOf.push(i + 1); }
  });
  const tape = new Tape({ code: "2330", trades: Int32Array.from(trades.flat()), books: Int32Array.from(books.flat()), depth: 5, facts: { reference_price: units(reference) }, hours: HOURS.stock, rule });
  tape.advance(ms("14:00:00"));
  const bars = Object.fromEntries(tape.orderedMinutes().map(({ minute, open, high, low, close, volume, flow }) => [minute, { open: open / 10000, high: high / 10000, low: low / 10000, close: close / 10000, volume, ...known(flow) }]));
  assert.deepEqual(bars, minutes, name);
  const wire = tape.ladderWire();
  assert.deepEqual(wire.buckets.map(({ price, out, in: sold, unknown }) => [price, out, sold, unknown]), ladder, `${name}: 價量`);
  assert.deepEqual([wire.out_volume, wire.in_volume], [0, 1].map((side) => Object.values(minutes).reduce((sum, bar) => sum + (side ? bar.sell : bar.buy), 0)), `${name}: 內外盤`);
  assert.deepEqual(tape.large.map(({ print }) => stepOf[print.seq - 1]).sort((a, b) => a - b), large, `${name}: 大單`);
  // Each print as it came and as its page shows it: one row, with the source's own side and the real auction mark.
  const page = tape.tradePage(1, 100, String).reverse();
  assert.deepEqual(tape.window.map((print) => tape.tradeWire(print, String)), page, `${name}: the tape and the page`);
  const marked = steps.filter(([kind]) => kind === "trade").map(([, , , , side, flag]) => [flag ? "NEUTRAL" : side > 0 ? "BUY" : side < 0 ? "SELL" : "NEUTRAL", flag === "auction"]);
  assert.deepEqual(page.map((row) => [row.side, row.auction]), marked, `${name}: 成交明細`);
}
const near = (mine, wanted, what) => (wanted === null ? assert.equal(mine, null, what) : assert.ok(mine !== null && Math.abs(mine - wanted) < 1e-9, `${what}: ${mine} is not ${wanted}`));
for (const { name, market, references, baseline, steps, at } of windows) {
  const minuteOf = (clock) => ms(`${clock}:00`) / 60000, hours = market === "US" ? usHours(HOURS.us, 720, 470, 813) : HOURS.stock;
  const facts = { reference_price: units(references[0]), next_reference_price: references[1] ? units(references[1]) : null, baseline: Object.fromEntries(Object.entries(baseline).map(([clock, volume]) => [minuteOf(clock), volume])) };
  const tape = new Tape({ code: "X", trades: Int32Array.from(steps.flatMap(([clock, price, volume]) => tradeRow(ms(clock), units(price), volume, 1, 0))), books: new Int32Array(0), depth: 5, facts, hours });
  for (const [clock, wanted] of Object.entries(at)) {
    tape.advance(ms(clock));
    const wire = tape.windowsWire(ms(clock));
    for (const [size, change] of Object.entries(wanted.change)) near(wire.windows[size].change_pct, change, `${name} ${clock} ${size} 分`);
    for (const [size, change] of Object.entries(wanted.k)) near(wire.k[size].change_pct, change, `${name} ${clock} ${size} 分 K`);
    if (!wanted.compare) assert.equal(wire.volume_compare, null, `${name} ${clock}`);
    else { assert.equal(wire.volume_compare.minute, minuteOf(wanted.compare[0]), `${name} ${clock}`); near(wire.volume_compare.change_pct, wanted.compare[1], `${name} ${clock} 量變`); }
  }
}
{ // What was traded before the day file begins is the price the first window ends at.
  const tape = new Tape({ code: "X", trades: new Int32Array(0), books: new Int32Array(0), depth: 5, facts: { reference_price: units(100), earlier_close: units(104) }, hours: usHours(HOURS.us, 660, 525, 813) });
  near(tape.windowsWire(ms("09:00:00")).windows[5].change_pct, 4, "before the first print");
}
{ // 台指期's minute is what its quotes traded; an index says only the day's total, so its first minute's is not known.
  const row = (clock, price, total, more) => [ms(clock), units(price), 0, 0, 0, total, 0, 0, ...more], bars = (line) => { line.advance(ms("14:00:00")); return line.orderedMinutes().map((bar) => [bar.minute, bar.open / 10000, bar.high / 10000, bar.low / 10000, bar.close / 10000, bar.volume]); };
  const futures = new QuoteLine({ code: "TXFR1", index: false, facts: {}, hours: HOURS.futures, rows: [row("09:00:01", 100, 900, [3]), row("09:00:02", 98, 902, [2]), row("09:00:59", 101, 903, [1]), row("09:01:05", 101, 903, [0]), row("09:01:06", 102, 903, [0])] });
  assert.deepEqual(bars(futures), [[540, 100, 101, 98, 101, 6], [541, 101, 102, 101, 102, 0]]);
  const none = [null, null, null, null, null];
  const index = new QuoteLine({ code: "TAIEX", index: true, facts: {}, hours: HOURS.index, rows: [row("09:00:05", 100, 500, none), row("09:00:10", 101, 700, none), row("09:01:00", 102, 750, none), row("09:01:05", 103, 790, none), row("13:33:00", 104, 800, none)] });
  assert.deepEqual(bars(index), [[540, 100, 101, 100, 101, null], [541, 102, 103, 102, 103, 90], [810, 104, 104, 104, 104, 10]]);
}
console.log(`trade simulator tape: ${cases.length} + ${windows.length} shared cases`);
