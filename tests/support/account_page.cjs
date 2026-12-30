"use strict";
// 帳務中心 itself in a real Chromium, for the tests run with Electron: the page's own markup and module over a fake app_api
// that answers from tests/fixtures/account_page_answers.json (what the ledger service answers over a made-up ledger, today
// being 2026-11-03; tests/test_account_page_answers.py keeps it true).
//
// runAccountPageTest(name, scenario, options) is a whole test: `scenario(page)` runs in the page, `page` being what
// `pageTools` returns. inAccountPage(win, scenario) runs one in a window of the test's own and answers its result.
const { app, BrowserWindow } = require("electron");
const fs = require("node:fs");
const path = require("node:path");
const { pathToFileURL } = require("node:url");
const { fixViewport } = require("./fixed_viewport.cjs");
const { makeTempDir } = require("./temp_dirs.cjs");

const renderer = path.join(__dirname, "..", "..", "ui", "renderer");

async function pageTools(base, accountHtml, answers) {
  const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
  const fail = (message) => { throw new Error(message); };
  const same = (what, got, want) => { if (JSON.stringify(got) !== JSON.stringify(want)) fail(`${what}: ${JSON.stringify(got)}, not ${JSON.stringify(want)}`); };
  const text = (element) => element?.textContent.replace(/\s+/g, " ").trim();
  window.desktopAPI = { networkManifest: { routes: [["/", "app_api"]], services: { app_api: { url: "http://app.invalid" } } } };

  const reads = [];
  // A path's answer of the test's own, before the fixture's: a body, or a function of the URL and
  // fetch's options (it may wait).
  const custom = {};
  const dashboard = () => ({ ok: true, status: { last_sync_success_at: "2026-11-03T09:00:00" }, errors: [], positions: answers["/positions"].positions,
    capital: { 台股: { today: "2026-11-03", pending: [], used_today: 400000, daily_limit: 600000, remaining_today: 200000 } } });
  window.fetch = async (input, init) => {
    const url = new URL(String(input?.url || input)), local = url.pathname.replace(/^\/api\/(actual-account|paper-wallet)/, "");
    reads.push(decodeURIComponent(url.pathname + url.search).replaceAll("+", " "));
    const own = custom[local], query = new URLSearchParams([...url.searchParams].sort(([a], [b]) => (a < b ? -1 : 1)));
    const body = own ? (typeof own === "function" ? await own(url, init) : own)
      : local === "/dashboard" ? dashboard()
        : local === "/config" ? { auto_sync_on_page_open: false, gas_url: "" }
          : local === "/api/sources" ? { source_settings: { enabled_sources: [], sources: {} } }
            : answers[`${local}?${query}`];
    if (body instanceof Response) return body;
    return new Response(JSON.stringify(body || { ok: false, error: `no answer for ${local}?${decodeURIComponent(query)}` }), { status: body ? 200 : 404, headers: { "Content-Type": "application/json" } });
  };

  // The window's own box for a page (layout/app-shell.css gives it in the App): full height, its content scrolls inside.
  document.body.style.cssText = "margin:0;padding:8px;box-sizing:border-box;height:100vh;overflow:hidden";
  const main = document.querySelector("main");
  main.style.cssText = "display:block;height:100%;margin:0;padding:0";
  main.innerHTML = accountHtml;
  (await import(`${base}js/core/page_frame.js`)).hydratePageFrames(document);
  const page = await import(`${base}js/pages/account.js`);
  const state = await import(`${base}js/features/account/account_state.js`);

  const panel = (view = state.account.currentView) => document.querySelector(`[data-account-view-panel="${view}"]`);
  /** The page's rows, without the ones of a table inside an opened row. */
  const rows = (view) => [...panel(view).querySelectorAll("tbody > tr:not([data-row-detail])")].filter((row) => !row.parentElement.closest("[data-row-detail]"));
  /** A row's cells as text. */
  const cells = (row) => [...row.cells].map(text);
  /** Waits until `ready()` holds; the page's reads and draws are not awaited by a click. */
  const until = async (ready, what) => {
    for (let i = 0; i < 200; i += 1) { if (ready()) return; await wait(20); }
    fail(`still not: ${what}; the page shows ${text(panel())?.slice(0, 300)}`);
  };
  const settled = () => until(() => panel().childElementCount && !text(panel()).includes("載入中"), "every read answered");
  const click = async (selector, root = document) => {
    const element = typeof selector === "string" ? root.querySelector(selector) : selector;
    if (!element) fail(`no ${selector} to click`);
    element.click();
    await wait(30);
    await settled();
  };
  return {
    base, page, state, answers, reads, custom, wait, fail, same, text, panel, rows, cells, until, settled, click,
    /** Opens 帳務中心 on `mode`'s ledger ("actual" | "paper"). */
    open: async (mode = "actual") => {
      localStorage.setItem("accountLedgerMode", mode);
      page.initAccountLedgerPage();
      await page.refreshAccountLedgerPage(false);
      await settled();
    },
    show: (view) => click(`[data-account-view="${view}"]`),
    /** Clicks a control of the page by what it does (page_markup.js act). */
    act: (name, value = "") => click(`[data-account-do="${name}"][data-account-value="${value}"]`),
    type: async (name, value) => {
      const input = panel().querySelector(`[data-account-input="${name}"]`);
      input.value = value;
      input.dispatchEvent(new Event("input", { bubbles: true }));
      await wait(30);
      await settled();
    },
  };
}

async function inAccountPage(win, scenario) {
  await win.loadURL(pathToFileURL(path.join(__dirname, "..", "fixtures", "renderer_ui_geometry.html")).href);
  const [width, height] = win.getContentSize();
  await fixViewport(win, width, height);
  const read = (...file) => fs.readFileSync(path.join(...file), "utf8");
  const args = [pathToFileURL(renderer + path.sep).href, read(renderer, "pages", "account.html"), JSON.parse(read(__dirname, "..", "fixtures", "account_page_answers.json"))];
  return win.webContents.executeJavaScript(`(async () => { const page = await (${pageTools})(...${JSON.stringify(args)}); return (${scenario})(page); })()`);
}

function runAccountPageTest(name, scenario, { width = 1456, height = 900, motion = false } = {}) {
  app.disableHardwareAcceleration();
  if (motion) require("./keep_motion.cjs").keepMotion(app);
  app.setPath("userData", makeTempDir("stockmonitor-account-page-ui-"));
  app.on("window-all-closed", () => {});
  app.whenReady().then(async () => {
    try {
      const win = new BrowserWindow({ show: false, width, height, useContentSize: true, webPreferences: { sandbox: false, offscreen: true, backgroundThrottling: false } });
      win.webContents.setFrameRate(60);
      await inAccountPage(win, scenario);
      console.log(`${name} passed`);
      app.exit(0);
    } catch (error) {
      console.error(`${name} FAILED:`, error?.message || error);
      app.exit(1);
    }
  });
}

module.exports = { inAccountPage, runAccountPageTest };
