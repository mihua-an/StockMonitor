// The rows under an opening / closing block move with it, frame by frame, in a real Chromium (run with Electron)
// (使用者 11-02 影片：收合時內容淡出、空位留著，最後下面的列一次跳上來). Traced per animation frame: the row under
//   資料中心's 期貨指數 → 日盤／夜盤 (table rows themselves),
//   帳務 每日明細's day (the page draws the table again when the day's trades arrive).
// The row's last move before it rests must be small: it got there with the block, not in one jump at the end (a detail
// cell held at the page table's 40 px row height, a block that grew to an empty placeholder and then jumped to its
// content, a table row whose height cannot animate).
const { app, BrowserWindow } = require("electron");
const path = require("node:path");
const fs = require("node:fs");
const { pathToFileURL } = require("node:url");
const { inAccountPage } = require("./support/account_page.cjs");
const { makeTempDir } = require("./support/temp_dirs.cjs");

app.disableHardwareAcceleration();
require("./support/keep_motion.cjs").keepMotion(app);
app.setPath("userData", makeTempDir("stockmonitor-expand-motion-ui-"));
app.on("window-all-closed", () => {});

// Shared by both scenarios (stringified into the page).
const tracer = `
  const trace = async (act, probe, ms) => {
    const out = [];
    const t0 = performance.now();
    act();
    while (performance.now() - t0 < ms) {
      await new Promise((r) => requestAnimationFrame(r));
      const el = probe();
      if (el) out.push(Math.round(el.getBoundingClientRect().top));
    }
    return out;
  };`;

async function dataCenter(base, html) {
  const wait = (ms) => new Promise((r) => setTimeout(r, ms));
  window.desktopAPI = { networkManifest: { routes: [["/api/", "app_api"]], services: { app_api: { url: "http://app.invalid" } } } };
  const view = (products, quote, materialization) => ({ products, rows: { tick: 0, bidask: 0, quote }, bytes: 1000, materialization });
  const categories = [
    { id: "taiex", ...view(1, 5402, { state: "succeeded" }) },
    { id: "futures", ...view(1, 41876, null), sessions: [{ id: "DAY", ...view(1, 30110, { state: "succeeded" }) },
      { id: "NIGHT", ...view(1, 11766, { state: "succeeded" }) }] },
    { id: "industry", ...view(14, 61420, { state: "succeeded" }) },
  ];
  window.fetch = async (input) => {
    const url = new URL(String(input?.url || input));
    const json = (body) => new Response(JSON.stringify(body), { status: 200, headers: { "Content-Type": "application/json" } });
    if (url.pathname === "/api/sources") return json({ source_settings: { enabled_sources: [], sources: {} } });
    await wait(60);
    if (url.pathname === "/api/data-center/dates") return json({ ok: true, items: [
      { date: "2026-10-27", complete: true, storage: { ALL: { products: 1, rows: { tick: 100 }, bytes: 2048 } } },
      { date: "2026-10-24", complete: true, storage: { ALL: { products: 1, rows: { tick: 100 }, bytes: 2048 } } }] });
    if (url.pathname === "/api/data-center/date") return json({ ok: true, trading_date: url.searchParams.get("date"), categories });
    if (url.pathname === "/api/data-center/closing") return json({ ok: true, trading_date: null, stage: "waiting_close", sessions: [] });
    return json({ ok: true, items: [] });
  };
  document.querySelector("main").innerHTML = html;
  (await import(`${base}js/core/page_frame.js`)).hydratePageFrames(document);
  const page = await import(`${base}js/pages/data_center.js`);
  page.initDataCenterPage();
  await page.refreshDataCenter();
  document.querySelector("[data-open-day]").click();
  await wait(400);
  __TRACER__
  const futures = () => document.querySelector('tr[data-dc-category="futures"]');
  const below = () => [...document.querySelectorAll("#dataCenterDayCategories tbody > tr")].find((row) => row.textContent.includes("產業指數"));
  return {
    "資料中心 期貨指數 opens 日盤／夜盤": await trace(() => futures().click(), below, 520),
    "資料中心 期貨指數 closes": await trace(() => futures().click(), below, 450),
  };
}

// 帳務中心's own page (support/account_page.cjs); the day's trades arrive after the day opens.
async function accountDaily({ open, show, act, rows, wait }) {
  __TRACER__
  await open();
  await show("daily");
  await act("mode", "table");
  const slow = window.fetch;
  window.fetch = async (...args) => { await wait(80); return slow(...args); };
  const first = await trace(() => rows()[1].click(), () => rows()[2], 700);
  return {
    "帳務 每日明細 day opens": first,
    "帳務 每日明細 day closes": await trace(() => rows()[1].click(), () => rows()[2], 450),
    "帳務 每日明細 day opens again": await trace(() => rows()[1].click(), () => rows()[2], 520),
  };
}

app.whenReady().then(async () => {
  const fail = (message) => { console.error(`expand motion ui contract FAILED: ${message}`); app.exit(1); };
  const renderer = path.join(__dirname, "..", "ui", "renderer");
  const base = pathToFileURL(renderer + path.sep).href;
  const read = (name) => fs.readFileSync(path.join(renderer, "pages", name), "utf8");
  const traced = (scenario) => scenario.toString().replace("__TRACER__", tracer);
  const open = () => {
    const win = new BrowserWindow({ show: false, width: 1300, height: 1000, webPreferences: { sandbox: false, offscreen: true, backgroundThrottling: false } });
    win.webContents.setFrameRate(60);
    return win;
  };
  const dataCenterTraces = async () => {
    const win = open();
    await win.loadURL(pathToFileURL(path.join(__dirname, "fixtures", "renderer_ui_geometry.html")).href);
    const traces = await win.webContents.executeJavaScript(`(${traced(dataCenter)})(${JSON.stringify(base)}, ${JSON.stringify(read("data_center.html"))})`);
    win.destroy();
    return traces;
  };
  try {
    const traces = { ...(await dataCenterTraces()), ...(await inAccountPage(open(), traced(accountDaily))) };
    for (const [name, tops] of Object.entries(traces)) {
      const moves = tops.slice(1).map((top, i) => top - tops[i]).filter((step) => step !== 0);
      if (!moves.length) return fail(`${name}: the row under it never moved (${tops.join(" ")})`);
      const last = moves[moves.length - 1];
      if (Math.abs(last) > 4) return fail(`${name}: the row under it ended with a ${last}px jump (${tops.join(" ")})`);
      if (moves.length < 3) return fail(`${name}: the row under it moved in ${moves.length} step(s), not with the block (${tops.join(" ")})`);
    }
    console.log("expand motion ui contract passed");
    app.exit(0);
  } catch (error) {
    fail(error?.stack || error);
  }
});
