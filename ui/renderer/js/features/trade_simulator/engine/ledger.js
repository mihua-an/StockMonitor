// A practice day's trades as the paper ledger would keep them: the day trades paired first in first out, what is left
// open and what it cost, and the 額度 used. The rules are the ledger's (service/account/accounting_core.py and
// capital.py) written again for the page; tests/fixtures/practice_ledger_cases.json runs through both
// (tests/test_practice_ledger_cases.py, tests/trade_simulator_ledger_contract.mjs).
//
// A trade is one order's fills: { id, code, side, at (ms of its first fill), fills: [[qty, price]] }, prices 1/10000.
import { sellTax, tradeAmount, tradeFee } from "../../../core/trade_costs.js";

const LOT = 1000, SCALE = 10000;
const floor = (value) => Math.floor(value + 1e-6), ceil = (value) => Math.ceil(value - 1e-6);

/** One trade's shares, amount and fee; `terms` are the ledger's of the stock's kind ({ ordinary, day_trade }). */
function booked(trade, terms) {
  const qty = trade.fills.reduce((sum, [shares]) => sum + shares, 0), gross = trade.fills.reduce((sum, [shares, price]) => sum + tradeAmount(terms.ordinary, shares, price / SCALE), 0);
  return { ...trade, qty, gross, fee: tradeFee(terms.ordinary, gross) };
}
const partOf = (total, part, whole, left) => (part >= whole ? total : Math.min(floor((total * part) / whole), left));

/** Takes `qty` of a lot's `key` amount with it. */
function allocate(lot, qty, key, round = floor) {
  const value = qty >= lot.left ? lot[key] : Math.min(round((lot[key] * qty) / lot.left), lot[key]);
  lot[key] -= value;
  return value;
}

/** Pairs the lots of one stock's legs (oldest first): `onPair(qty, entry lot, exit lot, amounts)`; answers what is left open. */
function match(legs, sellTaxRound, sellFeeRound, onPair) {
  const open = [];
  for (const leg of legs) {
    const current = { ...leg, left: leg.qty };
    while (current.left > 0 && open.length && open[0].side !== current.side) {
      const lot = open[0], qty = Math.min(current.left, lot.left), [buy, sell] = current.side > 0 ? [current, lot] : [lot, current];
      const amounts = { buy: allocate(buy, qty, "gross"), buyFee: allocate(buy, qty, "fee"), sell: allocate(sell, qty, "gross"), sellFee: allocate(sell, qty, "fee", sellFeeRound), tax: allocate(sell, qty, "tax", sellTaxRound) };
      onPair(qty, lot, current, amounts);
      current.left -= qty; lot.left -= qty;
      if (lot.left <= 0) open.shift();
    }
    if (current.left > 0) open.push(current);
  }
  return open;
}

/** One stock's day: { pairs, position, cash }. `trades` in the order they were placed; `position` null when nothing is open;
 * `cash` is the day's 應收付, every sell's tax off it whether bought back or not (capital.py `today_cash`). */
export function stockDay(trades, terms) {
  const all = trades.map((trade, order) => ({ ...booked(trade, terms), order })).sort((a, b) => a.at - b.at || a.order - b.order);
  // What can be a day trade is the whole-lot shares both bought and sold today, the oldest first.
  const whole = all.filter((trade) => trade.qty >= LOT), bought = whole.filter((t) => t.side > 0).reduce((sum, t) => sum + t.qty, 0), sold = whole.filter((t) => t.side < 0).reduce((sum, t) => sum + t.qty, 0);
  const left = { 1: Math.min(bought, sold), "-1": Math.min(bought, sold) }, dayLegs = [], restLegs = [];
  for (const trade of all) {
    const day = trade.qty >= LOT ? Math.min(trade.qty, left[trade.side]) : 0;
    left[trade.side] -= day;
    let { gross, fee } = trade;
    for (const [legs, qty, rate] of [[dayLegs, day, terms.day_trade], [restLegs, trade.qty - day, terms.ordinary]]) {
      if (!qty) continue;
      const last = legs === restLegs || qty === trade.qty, amount = last ? gross : partOf(trade.gross, qty, trade.qty, gross), cost = last ? fee : partOf(trade.fee, qty, trade.qty, fee);
      gross -= amount; fee -= cost;
      legs.push({ ...trade, qty, gross: amount, fee: cost, tax: trade.side < 0 ? sellTax(rate, amount) : 0 });
    }
  }
  const cash = [...dayLegs, ...restLegs].reduce((sum, leg) => sum - leg.side * leg.gross - leg.fee - leg.tax, 0);
  const pairs = [], keep = (qty, entry, exit, { buy, sell, buyFee, sellFee, tax }) => pairs.push({ code: entry.code, side: entry.side, qty, buy, sell, buyFee, sellFee, tax,
    in: (entry.side > 0 ? buy : sell) / qty, out: (entry.side > 0 ? sell : buy) / qty, inAt: entry.at, outAt: exit.at, profit: sell - buy - tax - buyFee - sellFee, why: exit.why || "" });
  match(dayLegs, ceil, floor, keep);
  const open = match(restLegs, floor, ceil, keep);
  if (!open.length) return { pairs, position: null, cash };
  const qty = open.reduce((sum, lot) => sum + lot.left, 0), { side } = open[0], cost = open.reduce((sum, lot) => sum + (side > 0 ? lot.gross + lot.fee : lot.gross - lot.fee - lot.tax), 0);
  return { pairs, position: { side, qty, cost, average: cost / qty }, cash };
}

/** The 額度 the day's trades use: buys less what bought back a short, and the sell-first part of sells; `last` is what the
 * last trade takes of it (0 when it only closes what is open) and `violation` why it breaks the lot rules ("" when it does
 * not). Trades: { code, side, qty, price }, in time order. The day opens with nothing held (capital.py `simulate`). */
export function usedLimit(trades) {
  const books = new Map();
  let used = 0, last = 0, violation = "";
  for (const { code, side, qty, price } of trades) {
    if (!books.has(code)) books.set(code, { bought: 0, short: 0 });
    const book = books.get(code), odd = qty % LOT !== 0;
    let counted = qty;
    violation = "";
    if (side > 0) {
      const cover = odd ? 0 : Math.min(qty, book.short);
      counted -= cover;
      book.short -= cover;
      if (!odd) book.bought += qty - cover;
    } else {
      if (odd) violation = `零股不能當日沖銷：${code} 在今天之前持有可賣 0 股，不能賣出 ${qty} 股`;
      counted = odd ? 0 : Math.max(0, qty - book.bought);
      if (!odd) { book.bought -= qty - counted; book.short += counted; }
    }
    last = (counted * price) / SCALE;
    used += last;
  }
  return { used, last, violation };
}
