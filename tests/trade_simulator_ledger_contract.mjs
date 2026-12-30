// 交易模擬's ledger makes of a day's trades what the paper ledger does (tests/fixtures/practice_ledger_cases.json, whose
// answers tests/test_practice_ledger_cases.py checks against the ledger itself).
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { stockDay, usedLimit } from "../ui/renderer/js/features/trade_simulator/engine/ledger.js";

const { terms, cases } = JSON.parse(readFileSync(new URL("./fixtures/practice_ledger_cases.json", import.meta.url), "utf8"));
for (const { name, kind, trades, answer } of cases) {
  const { pairs, position, cash } = stockDay(trades.map((trade, id) => ({ id, code: "X", side: trade.side, at: trade.at * 1000, fills: trade.fills.map(([qty, price]) => [qty, Math.round(price * 10000)]) })), terms[kind]);
  assert.deepEqual(pairs.map((p) => ({ direction: p.side > 0 ? "多" : "空", qty: p.qty, buy_amount: p.buy, sell_amount: p.sell, buy_fee: p.buyFee, sell_fee: p.sellFee, tax: p.tax, profit: p.profit })), answer.pairs, name);
  assert.deepEqual(position && { qty: position.side * position.qty, cost: position.cost }, answer.position, `${name}: what is left`);
  assert.equal(cash, answer.cash, `${name}: 應收付`);
  const { used, violation } = usedLimit(trades.flatMap((trade) => { const qty = trade.fills.reduce((sum, [shares]) => sum + shares, 0), gross = trade.fills.reduce((sum, [shares, price]) => sum + Math.floor(shares * price + 1e-6), 0); return [{ code: "X", side: trade.side, qty, price: (gross / qty) * 10000 }]; }));
  assert.ok(Math.abs(used - answer.used) < 0.02, `${name}: 額度 ${used}, ${answer.used}`);
  assert.equal(violation !== "", answer.violation, `${name}: ${violation}`);
}
console.log(`trade simulator ledger: ${cases.length} days as the paper ledger keeps them`);
