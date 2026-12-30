"use strict";
// 交易模擬 in real windows (run with Electron): the App's page holds the round's frame, the frame runs the real 即時報價 on a
// made-up day, and everything it shows comes from the engine -- the frame has no desktopAPI of the App, no socket and no
// request of its own. Checked: a day is drawn and opens, it plays, the edit button is not there, no real date is on
// screen, an order fills, a K-bar window follows the round and closes with it, leaving the page pauses it, and the
// finished round is shown and kept once.
const { app, BrowserWindow } = require("electron");
const assert = require("node:assert/strict"), fs = require("node:fs"), http = require("node:http"), path = require("node:path"), { pathToFileURL } = require("node:url");
const { makeTempDir } = require("./support/temp_dirs.cjs");

app.disableHardwareAcceleration();
app.setPath("userData", makeTempDir("stockmonitor-trade-simulator-ui-"));
app.on("window-all-closed", () => {});
const RENDERER = pathToFileURL(path.join(__dirname, "..", "ui", "renderer") + path.sep).href;
const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function serve(day) {
  const files = { "day.json.zst": Buffer.from(JSON.stringify(day.doc)), "trades.zst": Buffer.from(day.trades), "books.zst": Buffer.from(day.books) }, seen = [], rounds = [];
  const server = http.createServer((request, response) => {
    const { pathname, searchParams } = new URL(request.url, "http://x"), headers = { "access-control-allow-origin": "*", "access-control-allow-headers": "*" };
    if (request.method === "OPTIONS") { response.writeHead(200, headers); response.end(); return; }
    seen.push(`${request.method} ${pathname}`);
    const json = (value) => { response.writeHead(200, { ...headers, "content-type": "application/json" }); response.end(JSON.stringify(value)); };
    const file = /\/files\/([^/]+)\/(.+)$/.exec(pathname);
    if (file) { response.writeHead(200, headers); response.end(files[file[2]]); }
    else if (pathname.endsWith("/days")) json({ ok: true, days: [day.session.day], checked_at: "2026-12-24T14:00:00+08:00" });
    else if (pathname.endsWith("/session")) json(day.session);
    else if (pathname.endsWith("/rounds")) {
      let body = "";
      request.on("data", (part) => { body += part; }).on("end", () => { if (request.method === "POST") rounds.unshift({ ...JSON.parse(body), at: "2026-12-26T00:00:00+08:00" }); json({ ok: true, rounds }); });
    } else if (pathname.endsWith("/kline")) json(searchParams.get("resolution") === "minute"
      ? { ok: true, days: [{ trading_date: "2026-12-22", frames: Object.fromEntries([1, 3, 5, 15, 30, 60].map((size) => [size, [[540, 99, 101, 98, 100, 5]]])) }], next_before: null, horizons: {} } : { ok: true, bars: [], next_before: null });
    else json({ ok: false, error: "unexpected" });
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  return { url: `http://127.0.0.1:${server.address().port}`, seen, rounds, close: () => server.close() };
}

app.whenReady().then(async () => {
  const { syntheticDay } = await import(pathToFileURL(path.join(__dirname, "support", "trade_simulator_day.mjs")).href);
  const day = syntheticDay(), server = await serve(day), problems = [];
  const dir = makeTempDir("trade-simulator-page-"), page = path.join(dir, "host.html"), preload = path.join(dir, "preload.cjs");
  fs.writeFileSync(page, `<!doctype html><html><head><meta charset="utf-8"><base href="${RENDERER}"><link rel="stylesheet" href="styles/index.css"></head><body data-active-page="simulator"><div class="app app-bottom-nav"><main class="main main-with-bottom-nav"></main><section id="simulatorHost" class="simulator-host"></section></div></body></html>`);
  fs.writeFileSync(preload, `const { contextBridge } = require("electron"); const wanted = JSON.parse(decodeURIComponent(process.argv.find((a) => a.startsWith("--descriptor=")).slice(13)));
    contextBridge.exposeInMainWorld("desktopAPI", { detachedWindows: { technicalWindow: {} }, onDetachedViewDescriptor: (listener) => { setTimeout(() => listener(wanted), 0); return () => {}; }, onAppClosing: () => () => {} });`);
  const listen = (window) => window.webContents.on("console-message", ({ level, message }) => { if (["error", "warning"].includes(level) && !/Security|__STOCKMONITOR_CONNECT_SOURCES__/.test(message)) problems.push(message.slice(0, 400)); });
  const window = new BrowserWindow({ show: false, width: 1600, height: 900, webPreferences: { offscreen: true } });
  listen(window);
  await window.loadFile(page);
  const main = (code) => window.webContents.executeJavaScript(code), within = (ms, promise) => Promise.race([promise, wait(ms).then(() => { throw new Error("the frame did not answer"); })]);
  // A frame that is being replaced never answers what it was asked.
  const inside = (code, of = window) => within(3000, of.webContents.mainFrame.frames[0].executeJavaScript(code));
  const until = async (what, read) => { const end = Date.now() + 15000; for (;;) { let value = false; try { value = await read(); } catch (error) { if (Date.now() > end) throw new Error(`waiting for ${what}: ${error.message}: ${problems.join(" | ")}`); } if (value) return value; if (Date.now() > end) throw new Error(`waited for ${what}: ${problems.join(" | ")}\n${await inside("document.body.innerText.slice(0, 500)").catch(String)}`); await wait(50); } };
  const api = (method, route, body) => inside(`fetch("http://simulator.invalid/api/paper-wallet${route}", { method: "${method}"${body ? `, body: ${JSON.stringify(JSON.stringify(body))}` : ""} }).then((answer) => answer.json())`);
  const clock = () => inside('document.querySelector(".replay-bar-now")?.textContent');

  await main(`window.desktopAPI = { sourceSettings: { enabled_sources: ["shioaji", "futu"], sources: {} }, detachedWindows: { technicalWindow: {} }, networkManifest: { services: { app_api: { url: "${server.url}" } }, routes: [["/api/", "app_api"]] },
    loadWatchPagesLocal: async () => ({ ok: true, pages: [{ id: "p1", name: "我的", source: "shioaji", codes: ["2344", "9999"] }] }), openDetachedView: async (descriptor) => { window.opened = descriptor; } }; 0`);
  await main(`import("${RENDERER}js/pages/simulator.js").then((page) => { window.simulator = page; page.initSimulatorPage(); return page.showSimulatorPage(); }).then(() => 1)`);

  await until("the list of products", () => inside('document.querySelectorAll(\'[data-role="product-list-body"][data-provider="shioaji"] tr[data-realtime-code]\').length === 2'));
  assert.match(await inside('document.querySelector(\'[data-provider="shioaji"].product-list\').textContent'), /華邦電/);
  assert.equal(await inside('document.querySelectorAll(\'[data-role="product-page-edit"]\').length'), 0, "the product pages are not edited from a practice");
  assert.equal(await clock(), "09:00:00");
  assert.equal(await inside('document.querySelector(\'[data-act="finish"]\').closest("div").hidden'), true, "no result before an order");

  // It plays, and an order fills against the day's book.
  await inside('document.querySelector(\'[data-speed="60"]\').click(); document.querySelector(\'[data-act="play"]\').click(); 0');
  await until("the clock", async () => (await clock()) > "09:01:30");
  assert.equal((await api("POST", "/orders", { code: "2344", side: "買進", qty: 1000, price_type: "market", tif: "IOC", reserve_price: 110 })).ok, true);
  await until("the fill", async () => (await api("GET", "/orders")).orders[0].state === "filled");
  assert.equal((await api("GET", "/positions")).positions[0].code, "2344");
  await until("the way to the result", () => inside('!document.querySelector(\'[data-act="finish"]\').closest("div").hidden'));

  // A K-bar window of the round: its own frame, the same day, prints still coming in.
  await inside('window.desktopAPI.openDetachedView({ version: 1, componentId: "technicalWindow", contextMode: "live", contextId: "live:realtime", symbolMode: "pinned", symbol: "2344" }); 0');
  const descriptor = await until("the request for a window", () => main("window.opened"));
  assert.equal(descriptor.contextMode, "simulator"); assert.match(descriptor.contextId, /^simulator-/);
  const bars = new BrowserWindow({ show: false, width: 1200, height: 700, webPreferences: { offscreen: true, sandbox: false, preload, additionalArguments: [`--descriptor=${encodeURIComponent(JSON.stringify(descriptor))}`] } });
  listen(bars);
  let closed = false; bars.on("closed", () => { closed = true; });
  await bars.loadFile(path.join(__dirname, "..", "ui", "renderer", "detached_view.html"));
  await until("the K-bar window's price", () => inside('/\\d/.test(document.querySelector(\'[data-role="product-price"]\')?.textContent || "")', bars));

  // The page is left: the round waits; shown again it is the same round.
  await main("window.simulator.leaveSimulatorPage()");
  await wait(300);
  const left = await clock();
  await wait(400);
  assert.equal(await clock(), left, "paused while another page is shown");
  await main("window.simulator.showSimulatorPage().then(() => 1)");
  assert.equal(await clock(), left, "the same round, where it was left");

  // Nothing on screen or in the frame says which day it is, and the frame reaches nothing by itself.
  for (const window_ of [window, bars]) assert.doesNotMatch(await inside("document.body.textContent + JSON.stringify(Object.entries(localStorage.storage).filter(([name]) => name.startsWith('tradeSimulator:')))", window_), /2026/);
  assert.equal(await inside(`fetch("${server.url}/api/trade-simulator/days").then(() => "reached", (error) => error.message)`), `${server.url} is not reached from the simulator`);
  assert.equal(await inside("[...document.scripts].every((script) => script.src.startsWith('file:'))"), true);
  assert.equal(await main('Object.keys(localStorage).filter((name) => !name.startsWith("tradeSimulator")).join()'), "", "the App's own choices are not touched");

  // Ended: the position is closed, the result is shown and kept once.
  await inside('document.querySelector(\'[data-act="finish"]\').click(); 0');
  await until("the result", () => inside('Boolean(document.querySelector(".simulator-ended .simulator-chart"))'));
  assert.equal(server.rounds.length, 1);
  assert.deepEqual([server.rounds[0].day, server.rounds[0].stocks[0].code, server.rounds[0].stocks[0].count, server.rounds[0].stocks[0].actual], [day.session.day, "2344", 1, 500]);
  assert.match(await inside('document.querySelector(".simulator-ended").textContent'), /結束時平倉[\s\S]*當時的進場，照規則出場[\s\S]*練習紀錄/);
  await inside('document.querySelector(\'[data-choice="stop"] [data-value="0"]\').click(); 0');
  await until("the trips without a stop", () => inside('document.querySelector(\'[data-choice="stop"] [data-value="0"]\').getAttribute("aria-pressed") === "true"'));

  // Again: a new round of the same day; the windows of the old one close.
  await inside('setTimeout(() => document.querySelector(\'[data-go="again"]\').click(), 50); 0');   // the frame goes with the press
  await until("a new round", async () => (await clock()) === "09:00:00");
  await until("the old round's window to close", async () => closed);
  assert.equal(server.rounds.length, 1);
  assert.deepEqual([...new Set(server.seen)].filter((line) => !/trade-simulator|history\/kline$/.test(line)), [], "nothing but what the simulator reads was asked for");
  assert.deepEqual(problems, []);
  server.close();
  console.log("trade simulator ui contract passed");
  app.exit(0);
}).catch((error) => { console.error(error); app.exit(1); });
