// 交易模擬's matching fills like Rust B's (tests/fixtures/paper_matching_cases.json, the same cases in paper.rs).
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { PaperMatching, remaining } from "../ui/renderer/js/features/trade_simulator/engine/matching.js";
import { HOURS } from "./support/trade_simulator_day.mjs";

const { cases } = JSON.parse(readFileSync(new URL("./fixtures/paper_matching_cases.json", import.meta.url), "utf8"));
const ms = (clock) => clock.split(":").reduce((sum, part) => sum * 60 + Number(part), 0) * 1000;
const units = (price) => (price === null ? null : Math.round(price * 10000)), sides = { buy: 1, sell: -1 };

for (const { name, limits, steps, fills, refused = [], orders: expected } of cases) {
  const filled = [], refusals = [], orders = new Map();
  const matching = new PaperMatching({ hours: HOURS.stock, limitsOf: () => ({ up: units(limits?.[0] ?? null), down: units(limits?.[1] ?? null) }), on: {
    fill: (order, qty, price, _at, reason) => filled.push([order.id, qty, price / 10000, reason]), finish: () => {}, replace: () => {}, refuse: (order) => refusals.push(order.id) } });
  for (const [kind, clock, ...rest] of steps) {
    const at = ms(clock), levels = (side) => side.map(([price, volume]) => [units(price), volume]);
    if (kind === "book") matching.onBook("2330", { at, bids: levels(rest[0]), asks: levels(rest[1]), trial: rest[2] === "trial" });
    else if (kind === "trade") matching.onPrint("2330", { at, price: units(rest[0]), volume: rest[1], side: rest[2], auction: rest[3] === "auction", noLastSale: rest[3] === "no_last_sale" });
    else if (kind === "pass") matching.passTime(at);
    else if (kind === "order") { const { id, side, lot, price, qty, tif } = rest[0], order = { id, code: "2330", side: sides[side], lot, price: units(price), qty, tif, state: "submitted", filled: 0, removed: 0, ahead: null, entered: 0 }; orders.set(id, order); matching.submit(order, at); }
    else matching.change(kind, orders.get(rest[0]), at, kind === "replace" ? units(rest[1]) : rest[1] ?? null);
  }
  assert.deepEqual(filled, fills, name);
  assert.deepEqual(refusals, refused, `${name}: refused`);
  for (const [id, want] of Object.entries(expected)) {
    const order = orders.get(id), is = { ...order, remaining: remaining(order), price: order.price === null ? null : order.price / 10000 };
    assert.deepEqual(Object.fromEntries(Object.keys(want).map((key) => [key, is[key]])), want, `${name}: ${id}`);
  }
}
console.log(`trade simulator matching: ${cases.length} shared cases`);
