// 交易模擬's engine on a made-up day: nothing of what comes later is in anything the page is sent, the page is never told
// which day it is, the state read at a moment equals the state built up to it, and time only goes forward.
import assert from "node:assert/strict";
import { RecordedDay } from "../ui/renderer/js/features/trade_simulator/engine/recorded_day.js";
import { RoundResult } from "../ui/renderer/js/features/trade_simulator/engine/round_result.js";
import { usWindowReference } from "../ui/renderer/js/features/realtime/futu_us_session_stats.js";
import { OPEN_MS, spoiled, syntheticDay, walk } from "./support/trade_simulator_day.mjs";

const UNTIL = OPEN_MS + 10 * 60000 + 23456, day = syntheticDay();
const different = (a, b) => a.findIndex((text, i) => text !== b[i]);

{ // The same walk over a day whose every figure after UNTIL is wrong says exactly the same.
  const clean = await walk(day, UNTIL), wrong = await walk(spoiled(day, UNTIL), UNTIL);
  assert.ok(clean.orders.every((answer) => answer.ok), JSON.stringify(clean.orders));
  assert.ok(clean.pushed > 20, "the page was sent something on the way");
  assert.equal(clean.said.length, wrong.said.length);
  const at = different(clean.said, wrong.said);
  assert.equal(at, -1, at < 0 ? "" : `message ${at} knows what comes later: ${clean.said[at].slice(0, 300)}\n${wrong.said[at].slice(0, 300)}`);
  // The control: the wrong figures do stand right behind that moment, in every product.
  for (const { day: walked } of [clean, wrong]) walked.moveTo(UNTIL + 60000);
  for (const products of ["stocks", "us"]) for (const [code, { tape }] of clean.day[products]) assert.notDeepEqual(tape.summary(), wrong.day[products].get(code).tape.summary(), code);
  for (const [code, line] of clean.day.indexes) assert.notDeepEqual(line.summary(), wrong.day.indexes.get(code).summary(), code);
  // ... and a walk that went only one second further differs, so equal texts are not just an insensitive comparison.
  assert.notEqual(different(clean.said, (await walk(day, UNTIL + 1000)).said), -1);

  // Which day it is, is in none of it: not as text, not as a time, not in a model's name.
  const real = BigInt(Date.parse(`${day.session.day}T00:00:00+08:00`)) * 1000000n;
  for (const text of clean.said) {
    assert.ok(!/2026/.test(text), `a message names the year: ${text.slice(Math.max(0, text.search(/2026/) - 80), text.search(/2026/) + 40)}`);
    for (const [, digits] of text.matchAll(/"(\d{19})"/g)) assert.ok(BigInt(digits) < real - 86400000000000n * 300n, `a time of the real day: ${digits}`);
  }
}

{ // What is built up step by step is what a snapshot says: a view joined late is no different.
  const { viewer, day: walked, said } = await walk(day, UNTIL);
  const summary = (text) => JSON.parse(text).payload;
  const last = said.filter((text) => text.includes('"view.snapshot"')).map(summary).filter((state) => state.code === "2344" && state.day).at(-1);
  const { tape } = walked.stocks.get("2344");
  let volume = 0; for (let i = 0; i < tape.next; i += 1) volume += tape.trades[i * 6 + 2];
  assert.equal(last.summary.total_volume, volume);
  assert.equal(last.trend.reduce((sum, point) => sum + point.volume, 0), volume);
  assert.equal(viewer.focus.shioaji, "0050");
}

{ // Forward only, to the close; an unfinished order lapses and what is held is closed.
  const { day: walked } = await walk(day, OPEN_MS + 7 * 60000);
  const { now } = walked;
  walked.moveTo(now - 60000);
  assert.equal(walked.now, now);
  walked.moveTo(24 * 3600000);
  assert.equal(walked.ended, true);
  assert.ok(walked.desk.orders.every((order) => ["filled", "cancelled", "expired"].includes(order.state)));
  assert.equal(walked.desk.answer("GET", "/api/paper-wallet/positions").positions.length, 0);
  const orders = walked.desk.orders.length;
  walked.finish(); walked.moveTo(24 * 3600000);
  assert.equal(walked.desk.orders.length, orders, "a round ends once");

  const result = new RoundResult(walked), { record } = result;
  assert.equal(record.day, day.session.day, "the record keeps the real day");
  assert.equal(record.stocks.find((stock) => stock.code === "2344").actual, 500);
  assert.equal(record.stocks.find((stock) => stock.code === "0050").actual, null, "not traded that day is not 0");
  const shown = result.stocks.find((stock) => stock.code === "2344");
  assert.ok(shown.closes.length > 20);
  // Out by rule: never later than the exit really made, and at the real exit when neither line is reached.
  const [stopped] = result.byRule("2344", { stop: 1, take: 0 }), [kept] = result.byRule("2344", { stop: 0, take: 0 });
  assert.equal(stopped.why, "停損"); assert.ok(stopped.outAt < shown.actual[0].outAt && stopped.exit < shown.actual[0].entry);
  assert.deepEqual([kept.exit, kept.outAt], [101, shown.actual[0].outAt]);
}

{ // It opens as the market does: nothing of the session has happened, and the first second brings the first prints.
  const opened = new RecordedDay(day), tape = opened.stocks.get("2344").tape;
  assert.deepEqual([opened.now, tape.next, tape.nextBook, tape.last], [OPEN_MS, 0, 0, null]);
  assert.ok(opened.us.get("US.TSM").tape.next > 0, "what came before the open is there");
  opened.moveTo(OPEN_MS + 1000);
  assert.ok(tape.next > 0);
  // What the day has no record of is said: the early days hold no official limits, and some no US 昨收.
  assert.deepEqual(opened.missing.filter((name) => /漲跌停|昨收/.test(name)), []);
  const early = structuredClone(day);
  for (const facts of Object.values(early.doc.stocks)) Object.assign(facts, { limit_up: null, limit_down: null });
  for (const facts of Object.values(early.doc.us)) facts.reference_price = null;
  const lacking = new RecordedDay(early);
  assert.deepEqual(lacking.missing.filter((name) => /漲跌停|昨收/.test(name)), ["漲跌停價（不能下市價單）", "美股昨收"]);
  lacking.moveTo(OPEN_MS + 60000);
  const market = lacking.desk.answer("POST", "/api/paper-wallet/orders", { code: "2344", side: "買進", qty: 1000, price_type: "market", tif: "IOC", reserve_price: 110 });
  lacking.moveTo(OPEN_MS + 62000);
  assert.equal(market.ok, true);
  assert.equal(lacking.desk.orders[0].state, "rejected", "a market order needs the day's limits");
}

{ // A US stock is measured from the last close before the US date it is on: the date before's until New York's midnight.
  const { day: walked, viewer } = await walk(day, OPEN_MS + 7 * 60000);
  const read = (dated) => { const sent = []; viewer.reply = (type, payload) => sent.push(payload); viewer.receive("view.resync", { subscription_id: [...viewer.subscriptions].find(([, held]) => held.spec.code === "US.TSM" && (held.spec.trading_date || "") === dated)[0] }); return sent[0]; };
  const { summary } = read("");
  assert.equal(summary.prev_close, 199);
  // The day's open, high, low and its daily bar are the source's own, not what its prints here add up to.
  assert.deepEqual([summary.open, summary.high, summary.low], [198.5, 201, 197]);
  assert.deepEqual(read(walked.evening).day.daily_bar, { open: 198.5, high: 201, low: 197, close: 197.5, volume: 123456 });
  walked.moveTo(13 * 3600000 + 60000);
  assert.equal(read("").summary.prev_close, 197.5);
}

{ // A closing match that comes at 13:33: the round runs on to it, an order in the auction fills at it, and it closes 13:30.
  const late = syntheticDay({ late: true }), walked = new RecordedDay(late), stock = walked.stocks.get("2344");
  const order = (body) => walked.desk.answer("POST", "/api/paper-wallet/orders", { code: "2344", qty: 1000, ...body });
  walked.moveTo(OPEN_MS + 5 * 60000);
  assert.equal(order({ side: "買進", price_type: "market", tif: "IOC", reserve_price: 110 }).ok, true);
  walked.moveTo(806 * 60000);
  assert.equal(order({ side: "買進", price: 100 }).ok, true);
  walked.moveTo(812 * 60000);
  assert.equal(walked.ended, false, "the delayed match may still come");
  assert.equal(walked.desk.orders[1].state, "working");
  assert.match(order({ side: "買進", price: 100 }).error, /09:00|08:30～13:30/, "no order after the session's last minute");
  walked.moveTo(24 * 3600000);
  assert.equal(walked.now, 814 * 60000);
  assert.deepEqual([walked.desk.orders[1].state, walked.desk.orders[1].fills[0].price], ["filled", 990000]);
  assert.equal(stock.tape.last, 990000);
  const exit = walked.desk.orders.find((held) => held.why === "結束時平倉");
  assert.deepEqual([exit.qty, exit.fills[0].price, exit.fills[0].at], [2000, 990000, 813 * 60000], "closed at the close, no earlier than the match");
  const bar = stock.tape.orderedMinutes().at(-1);
  assert.deepEqual([bar.minute, bar.close, bar.volume], [810, 990000, 40], "the bar of the last minute");
  assert.equal(stock.tape.summary().price_minute, 810);
  const index = walked.indexes.get("TAIEX");
  assert.deepEqual([index.summary().current, index.orderedMinutes().at(-1).minute], [22999, 810], "the published closing index");
  assert.deepEqual(new RoundResult(walked).stocks[0].closes.at(-1), [810, 99]);
}

{ // Ended early, what is held is closed at the best price facing it; the user's own end is not the close.
  const walked = new RecordedDay(day);
  walked.moveTo(OPEN_MS + 5 * 60000);
  walked.desk.answer("POST", "/api/paper-wallet/orders", { code: "2344", side: "買進", qty: 1000, price_type: "market", tif: "IOC", reserve_price: 110 });
  walked.moveTo(OPEN_MS + 6 * 60000);
  const [bid] = walked.stocks.get("2344").tape.book.bids[0];
  walked.finish();
  assert.deepEqual([walked.desk.orders.at(-1).fills[0].price, walked.desk.orders.at(-1).placedAt], [bid, OPEN_MS + 6 * 60000]);
}

{ // 淨收付: a short not bought back has its tax off already, as the ledger counts every sell (capital.py).
  const walked = new RecordedDay(day), funds = () => walked.desk.answer("GET", "/api/paper-wallet/orders/funds").capital.pending[0].amount;
  walked.moveTo(OPEN_MS + 5 * 60000);
  walked.desk.answer("POST", "/api/paper-wallet/orders", { code: "2344", side: "賣出", qty: 1000, price_type: "market", tif: "IOC", reserve_price: 110 });
  walked.moveTo(OPEN_MS + 6 * 60000);
  const gross = walked.desk.orders[0].fills[0].price / 10;
  assert.equal(funds(), gross - Math.ceil(gross * 0.000399 - 1e-6) - Math.floor(gross * 0.003 + 1e-6));
}

{ // 日盤 is measured from the close its US day had: 13:00 New York on a half day, not a trade of the hours after it.
  const half = structuredClone(day), row = (minute, close) => [minute, close, close, close, close, 10, close, 100, true];
  half.doc.us_regular = "2026-12-21"; half.doc.us_closes = { "2026-12-22": 960, "2026-12-21": 780 };
  half.doc.us_history["US.TSM"]["2026-12-21"] = [row(779, 1950000), row(781, 1960000), row(959, 1970000)];
  const { viewer, day: walked } = await walk(half, OPEN_MS + 7 * 60000), sent = [];
  viewer.reply = (type, payload) => sent.push([type, payload]); viewer.greeted = false;
  viewer.receive("health", {});
  const { us } = sent.find(([type]) => type === "session.current")[1];
  assert.deepEqual([us.day_regular_close, us.windows.day[0].trading_date], [780, walked.shown("2026-12-21")]);
  const rows = walked.us.get("US.TSM").history[walked.usRegular].map(([minute, , , , close]) => ({ trading_date: walked.usRegular, minute, close: close / 10000 }));
  assert.equal(usWindowReference("day", rows, null, 1, us), 195, "12:59's trade");
}

{ // The history before the day is moved back like the day; none of the day's own or later.
  const walked = new RecordedDay(day), rows = (dates) => dates.map((trading_date) => ({ trading_date, frames: {} }));
  const answer = walked.shownHistory({ ok: true, days: rows(["2026-12-21", "2026-12-22", "2026-12-23", "2026-12-24"]), next_before: "2026-12-21", horizons: { 5: "2026-07-26" } }, "2026-12-23");
  assert.deepEqual(answer.days.map((row) => row.trading_date), [walked.shown("2026-12-21"), walked.shown("2026-12-22")]);
  assert.equal(answer.next_before, walked.shown("2026-12-21"));
  assert.ok(answer.horizons[5] < answer.days[0].trading_date, "the days before the replayed one are inside what is kept");
  assert.equal(new Date(`${walked.day}T00:00:00Z`).getUTCDay(), new Date("2026-12-23T00:00:00Z").getUTCDay(), "the same weekday");
}
console.log("trade simulator engine: nothing from later, no date, forward only");
