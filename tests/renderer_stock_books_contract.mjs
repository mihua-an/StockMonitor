// 下單格的買賣報價跟著它自己那檔股票：頁面改選別檔，它照樣更新；關掉就放掉（features/realtime/stock_books.js）。
import assert from "node:assert/strict";
import { createStockBooks } from "../ui/renderer/js/features/realtime/stock_books.js";

const views = new Map(), dateListeners = new Set(), frames = [];
let date = "", kept = null;
const price = { 2344: 111.5, 2408: 299 };
const gateway = { subscribe(spec, listener) { const key = `${spec.code}|${spec.trading_date}`; views.set(key, listener); return () => views.delete(key); } };
const books = createStockBooks({ gateway, dateListeners, viewSpec: (code) => ({ code, trading_date: date }), build: (code) => ({ code, price: price[code] }),
  keepBooks: (codes) => { kept = codes; }, frame: (fn) => frames.push(fn), cancelFrame: (id) => { frames[id - 1] = null; } });
const paint = () => { for (const fn of frames.splice(0)) fn?.(); };

const seen = [];
const stop = books.follow("2344", (vm) => seen.push(vm));
assert.deepEqual(kept, ["2344"], "Market Runtime is asked for its book beside the selected product's");
assert.equal(views.size, 0, "no view before the session names a trading date");
date = "2026-12-28"; for (const bind of [...dateListeners]) bind();
assert.deepEqual([...views.keys()], ["2344|2026-12-28"]);

// Another panel's stock comes and goes; the book of this one keeps coming, once a frame.
const other = books.follow("2408", () => {});
assert.deepEqual(kept, ["2344", "2408"]);
price[2344] = 110.5;
views.get("2344|2026-12-28")(); views.get("2344|2026-12-28")();
assert.equal(frames.length, 1);
paint();
assert.equal(seen.at(-1).price, 110.5, "the price of now, not of when another stock was selected");
assert.ok(seen.at(-1).presentationRevision > seen[0].presentationRevision, "each delivery is newer to the component's gate");
other();
assert.deepEqual(kept, ["2344"]);

views.get("2344|2026-12-28")();
const count = seen.length;
stop(); stop(); paint();
assert.equal(seen.length, count, "nothing is delivered once the panel is closed");
assert.equal(views.size, 0); assert.equal(dateListeners.size, 0); assert.deepEqual(kept, []);
console.log("stock books: the panel's own stock, whatever is selected; released when it closes");
