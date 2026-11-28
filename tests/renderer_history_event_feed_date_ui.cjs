const { makeTempDir } = require("./support/temp_dirs.cjs");
// 歷史回放's event list picking another day is the page's one date switch (selectHistoryDate), in a real Chromium (run
// with Electron) on the real history.html with a fake API. Checked:
//   * the replay of the day left is ended (its engine closed, historyState.replay cleared) even when the new day's
//     product list cannot be read -- it was left running under the new day;
//   * that failed read shows in the product list, and the new day stays the picked one.
const { app, BrowserWindow } = require("electron");
const path = require("node:path");
const fs = require("node:fs");
const { pathToFileURL } = require("node:url");

app.disableHardwareAcceleration();
app.setPath("userData", makeTempDir("stockmonitor-history-event-feed-date-ui-"));
app.on("window-all-closed", () => {});

async function scenario(base, historyHtml) {
  const fail = (message) => { throw new Error(message); };
  window.desktopAPI = { networkManifest: { routes: [["/api/", "app_api"]], services: { app_api: { url: "http://app.invalid" } } } };
  window.fetch = async (input) => {
    const url = new URL(String(input?.url || input));
    const json = (body, status = 200) => new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
    if (url.pathname === "/api/history/dates") return json({ ok: true, dates: ["2026-11-04", "2026-11-03"] });
    if (url.pathname === "/api/history/stocks") {
      if (url.searchParams.get("date") === "2026-11-03") throw new TypeError("Failed to fetch");
      return json({ ok: true, date: url.searchParams.get("date"), stocks: [] });
    }
    if (url.pathname === "/api/sources") return json({ source_settings: { enabled_sources: [], sources: {} } });
    return json({ ok: false, error: `not served in this test: ${url.pathname}` }, 404);
  };
  const tick = (ms = 60) => new Promise((resolve) => setTimeout(resolve, ms));
  const container = document.getElementById("pageContainer");
  const page = await import(`${base}js/pages/history.js`);
  const { historyState, historyPage } = await import(`${base}js/features/history/history_state.js`);
  const { replayHistoryContext } = await import(`${base}js/core/dashboard_context.js`);
  container.innerHTML = historyHtml;
  page.bindHistoryEvents();
  await page.refreshHistoryPage().catch(() => {});
  await tick(600);
  if (historyState.pickedDate !== "2026-11-04") fail(`the newest day opens: ${historyState.pickedDate}`);

  // A replay of 11-04 is running.
  let closed = 0;
  historyPage.engine = { active: true, playing: true, close: async () => { closed += 1; }, pause: async () => {} };
  historyState.replay = { date: "2026-11-04", code: "2330" };

  replayHistoryContext.services.eventFeed.onDateSelect("2026-11-03");
  await tick(200);
  if (historyState.pickedDate !== "2026-11-03") fail(`the event list's day is picked: ${historyState.pickedDate}`);
  const status = document.getElementById("historyProductLoadStatus");
  const problems = [];
  if (historyState.replay !== null || closed < 1) problems.push(`the left day's replay ended: replay=${JSON.stringify(historyState.replay)} closed=${closed}`);
  if (status?.dataset.state !== "error") problems.push(`the failed product list shows its failure: ${status?.dataset.state}`);
  if (problems.length) fail(problems.join("; "));
  historyPage.engine = null;
  page.disposeHistoryPage();
  return { ok: true };
}

app.whenReady().then(async () => {
  const win = new BrowserWindow({ show: false, width: 1500, height: 1000, webPreferences: { sandbox: false, backgroundThrottling: false, offscreen: true } });
  await win.loadURL(pathToFileURL(path.join(__dirname, "fixtures", "renderer_ui_geometry.html")).href);
  const renderer = path.join(__dirname, "..", "ui", "renderer");
  const base = pathToFileURL(renderer + path.sep).href;
  const historyHtml = fs.readFileSync(path.join(renderer, "pages", "history.html"), "utf8");
  try {
    await win.webContents.executeJavaScript(`(${scenario.toString()})(${JSON.stringify(base)}, ${JSON.stringify(historyHtml)}).then((r) => r.ok)`);
    console.log("history event feed date ui contract passed");
    app.exit(0);
  } catch (error) {
    console.error("history event feed date ui contract FAILED:", error?.message || error);
    app.exit(1);
  }
});
