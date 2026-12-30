const { makeTempDir } = require("./support/temp_dirs.cjs");
// The two product lists drawn as cards in a narrow pane, in the pane's own tab strip, in a real Chromium (run with
// Electron). Checked, for Shioaji's and Futu's:
//   * narrow: the pane's only tab names the page shown (not "… 商品列表"; its other tabs are not shown), same pill, and opens a menu of every page; picking
//     one shows that page's cards and names it on the tab; the menu closes, and Escape / a click outside close it too;
//   * a count that changes while the menu is open is written in place: the tab and the menu stay the same nodes;
//   * wide: the plain title, the pane's other tabs and the page tabs are back, on the page picked;
//   * another tab chosen: the list's tab is its plain title again, and no menu is left in the document.
// And for Shioaji's, without a click: every row takes its name when the catalog answers after the rows were drawn, and a
// product with futures its 現／期 picker when its months, not readable at the start, are read again on the catalog's
// change; a later read that fails keeps the pickers.
// Usage: electron tests/renderer_product_list_narrow_pages_ui.cjs [folder for screenshots]
const { app, BrowserWindow } = require("electron");
const fs = require("node:fs");
const path = require("node:path");
const { pathToFileURL } = require("node:url");

app.disableHardwareAcceleration();
app.setPath("userData", makeTempDir("stockmonitor-product-narrow-pages-ui-"));
app.on("window-all-closed", () => {});

async function setup(base) {
  const fail = (message) => { throw new Error(message); };
  const frames = async (count = 3) => { for (let i = 0; i < count; i += 1) await new Promise((resolve) => requestAnimationFrame(resolve)); };
  const until = async (what, read) => {
    for (let i = 0; i < 120; i += 1) { if (read()) return; await frames(1); }
    fail(`timed out: ${what}`);
  };
  const item = (code) => ({ code, name: "" });
  const page = (id, name, source, codes) => ({ id, name, source, market: source === "futu" ? "us" : "tw", codes, items: codes.map(item), count: codes.length });
  const pages = [
    page("mem", "記憶體", "shioaji", ["2344", "2337", "2408"]), page("panel", "面板", "shioaji", ["2409", "3481"]),
    page("chips", "晶片", "futu", ["US.NVDA", "US.AMD"]), page("ev", "電動車", "futu", ["US.TSLA"]),
  ];
  const NAMES = { 2344: "華邦電", 2337: "旺宏", 2408: "南亞科", 2409: "友達", 3481: "群創" };
  const catalogListeners = [];
  const subscriptions = { served: false };
  let answerNames;
  const namesReady = new Promise((resolve) => { answerNames = resolve; });
  window.desktopAPI = {
    networkManifest: { routes: [["/api/", "app_api"]], services: { app_api: { url: "http://app.invalid" } } },
    sourceSettings: { enabled_sources: ["shioaji", "futu"], sources: {} },
    waitForFutuProvider: async () => ({ status: "ready", detail: "" }),
    loadWatchPagesLocal: async () => ({ ok: true, pages }),
    onProductCatalogChanged: (callback) => { catalogListeners.push(callback); return () => {}; },
    productCatalogNames: async (source, codes) => {
      await namesReady;
      return { ok: true, revision: 7, items: codes.map((code) => ({ source, code, name: NAMES[code] || "" })) };
    },
  };
  const stock = (code, months) => ({ source: "shioaji", market: "STK", code, name: NAMES[code], trade: true, orderbook: true,
    futures: months ? { on: false, trade: true, orderbook: true, months: [], category: "FZ" + code[3], months_listed: months } : null });
  window.fetch = async (input) => {
    const url = String(input?.url || input);
    const json = (body, status) => new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
    if (url.includes("/api/subscriptions") && subscriptions.served) {
      return json({ ok: true, instruments: [stock("2344", ["202701", "202702"]), stock("2337", ["202701"]), stock("2408", null)] }, 200);
    }
    return json({ ok: false, error: `not served: ${url}` }, 404);
  };

  const { TabbedComponentHost } = await import(`${base}js/core/tabbed_component_host.js`);
  const { ComponentRegistry } = await import(`${base}js/core/component_registry.js`);
  const { UnifiedProductListComponent, MoomooProductListComponent } = await import(`${base}js/features/realtime/components/futu/product_list_components.js`);
  const selection = await import(`${base}js/features/realtime/selection_controller.js`);
  const { viewResources } = await import(`${base}js/features/realtime/live_page_state.js`);

  const registry = new ComponentRegistry();
  const define = (id, title, provider, create) => registry.register({ id, title, provider, supportedHosts: ["inline"], supportedSlots: ["left", "right"], supportedModes: ["live"], create });
  define("productList", "Shioaji 商品列表", "shioaji", () => new UnifiedProductListComponent());
  define("productListA", "Futu 商品列表", "futu", () => new MoomooProductListComponent());
  define("other", "其他", "shioaji", () => ({ mount({ host }) { host.textContent = "其他"; }, destroy() {} }));

  document.getElementById("pageContainer").innerHTML = ["left", "right"].map((id, index) =>
    `<div id="${id}" style="position:absolute;left:${20 + index * 660}px;top:10px;width:205px;height:420px;display:flex;flex-direction:column;overflow:hidden;border-radius:10px;background:var(--surface-panel)"></div>`).join("");
  viewResources.activate();
  const slot = (id, componentId) => new TabbedComponentHost({ host: document.getElementById(id), hostId: id, pageId: "realtime", slotId: id,
    context: { mode: "live", id: "test", services: {}, supports: () => true }, registry, config: { componentIds: [componentId, "other"], activeComponentId: componentId } }).mount();
  const hosts = { left: slot("left", "productList"), right: slot("right", "productListA") };
  selection.bindWatchPageSources();
  selection.bindProductSides();
  await selection.loadWatchPages();
  window.__ui = { fail, frames, until, hosts, answerNames, pages, selection, subscriptions, catalogChanged: () => catalogListeners.forEach((listener) => listener({ revision: 8 })) };
}

async function namesScenario() {
  const { fail, frames, until, answerNames } = window.__ui;
  const cards = () => [...document.querySelectorAll("#left [data-card-code]")];
  await until("the cards are drawn", () => cards().length === 5);
  const names = () => cards().map((card) => card.querySelector(".history-stock-name").textContent);
  if (names().some(Boolean)) fail(`the catalog has not answered yet: ${names()}`);
  answerNames();
  await frames(6);
  if (names().join() !== "華邦電,旺宏,南亞科,友達,群創") fail(`every row takes its name when the catalog answers: ${names()}`);
}

async function pickersScenario() {
  const { fail, frames, until, subscriptions, catalogChanged } = window.__ui;
  const pickers = () => [...document.querySelectorAll("#left [data-card-code]")].filter((card) => card.querySelector(".expand-picker")).map((card) => card.dataset.cardCode).join();
  if (pickers()) fail(`no months were read yet: ${pickers()}`);
  subscriptions.served = true;
  catalogChanged();
  await until("the pickers", () => pickers() === "2344,2337");
  const shown = document.querySelector('#left [data-card-code="2344"] .expand-picker').textContent;
  if (shown !== "現0102期") fail(`2344's sides and months: ${shown}`);
  subscriptions.served = false;
  catalogChanged();
  await frames(20);
  if (pickers() !== "2344,2337") fail(`a failed read keeps the pickers: ${pickers()}`);
}

async function menuScenario({ id, system, first, second, count }) {
  const { fail, frames, until } = window.__ui;
  const slot = document.getElementById(id);
  const tab = () => slot.querySelector(".tab-strip-slot .panel-tab.active");
  const label = () => tab().querySelector(".panel-tab-main").textContent.trim();
  const codes = () => [...slot.querySelectorAll("[data-card-code]")].map((card) => card.dataset.cardCode).join();
  const openMenu = () => document.querySelector("body > .event-feed-date-menu");
  const press = () => tab().querySelector(".panel-tab-main").click();
  const option = (name) => [...openMenu().querySelectorAll('[role="option"]')].find((node) => node.textContent.startsWith(name));

  await until(`${id}: the overview's cards`, () => codes() === [...first.codes, ...second.codes].join());
  if (label() !== "總覽▾") fail(`${id}: the tab names the page shown: ${label()}`);
  if (slot.querySelector(".tab-strip-slot").textContent.includes("商品列表")) fail(`${id}: no list title in a narrow pane`);
  if (slot.querySelectorAll(".tab-strip-slot .panel-tab").length !== 1) fail(`${id}: only the product page's tab is shown`);
  const pill = getComputedStyle(tab());
  if (pill.height !== "24px" || pill.borderRadius !== "12px") fail(`${id}: the same pill as every tab: ${pill.height} ${pill.borderRadius}`);
  if (!tab().querySelector(".panel-tab-close")) fail(`${id}: the tab still closes`);

  press();
  if (!openMenu()) fail(`${id}: the tab opens its menu`);
  const listed = [...openMenu().querySelectorAll('[role="option"]')].map((node) => node.textContent);
  if (listed.join("|") !== `${system}|總覽 ${count}|${first.name} ${first.codes.length}|${second.name} ${second.codes.length}`) fail(`${id}: every page is listed: ${listed.join("|")}`);
  const box = openMenu().getBoundingClientRect(), button = tab().querySelector(".panel-tab-main").getBoundingClientRect();
  if (Math.abs(box.left - button.left) > 1 || box.top < button.bottom) fail(`${id}: the menu hangs from the tab's left edge: ${box.left},${box.top} vs ${button.left},${button.bottom}`);
  document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
  if (openMenu()) fail(`${id}: Escape closes the menu`);
  press();
  document.body.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true }));
  if (openMenu()) fail(`${id}: a press outside closes the menu`);
  press();
  option(second.name).click();
  await until(`${id}: ${second.name}'s cards`, () => codes() === second.codes.join());
  if (label() !== `${second.name}▾` || openMenu()) fail(`${id}: the picked page is on the tab and the menu is closed: ${label()}`);
  press();
  if (!option(second.name).classList.contains("active") || openMenu().querySelectorAll(".active").length !== 1) fail(`${id}: the shown page is marked in the menu`);
  await frames();
}

async function restScenario({ id, title, first, second }) {
  const { fail, frames, until, pages, hosts, selection } = window.__ui;
  const slot = document.getElementById(id);
  const tab = () => slot.querySelector(".tab-strip-slot .panel-tab.active");
  const openMenu = () => document.querySelector("body > .event-feed-date-menu");

  const firstOption = () => [...(openMenu()?.querySelectorAll('[role="option"]') || [])].find((node) => node.textContent.startsWith(first.name));

  // The menu is open from the last scenario: a page that gains a product is written into it.
  const nodes = [tab(), openMenu(), firstOption()];
  const target = pages.find((page) => page.name === first.name);
  const added = id === "left" ? "2303" : "US.MU";
  target.codes = [...target.codes, added];
  target.items = [...target.items, { code: added, name: "" }];
  target.count = target.codes.length;
  if (id === "left") await selection.loadWatchPages(); else await hosts.right.componentHost.component.loadPages();
  await until(`${id}: the new count`, () => firstOption()?.textContent === `${first.name} ${first.codes.length + 1}`);
  if (tab() !== nodes[0] || openMenu() !== nodes[1] || firstOption() !== nodes[2]) fail(`${id}: the tab and the open menu are patched, not rebuilt`);
  document.body.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true }));

  slot.style.width = "640px";
  await until(`${id}: wide shows the table`, () => slot.querySelector(".product-list").dataset.listView === "table");
  await frames();
  if (!tab().textContent.includes(title) || tab().querySelector("[aria-haspopup]")) fail(`${id}: wide shows the plain title: ${tab().textContent}`);
  const strip = () => [...slot.querySelectorAll(".tab-strip-slot .panel-tab-main")].map((node) => node.textContent.trim()).join();
  if (strip() !== `${title},其他`) fail(`${id}: wide shows every tab of the pane: ${strip()}`);
  const shown = slot.querySelector(".product-list-pages .panel-tab.active .panel-tab-main").textContent.trim();
  if (!shown.startsWith(second.name)) fail(`${id}: the page tabs are on the picked page: ${shown}`);
  const rows = [...slot.querySelectorAll("tr[data-realtime-code]")].map((row) => row.dataset.realtimeCode).join();
  if (rows !== second.codes.join()) fail(`${id}: the table shows the picked page: ${rows}`);

  slot.style.width = "205px";
  await until(`${id}: narrow again`, () => tab().querySelector("[aria-haspopup]"));
  tab().querySelector(".panel-tab-main").click();
  hosts[id].select("other");
  if (openMenu()) fail(`${id}: another tab chosen leaves no menu`);
  if (strip() !== `${title},其他`) fail(`${id}: every tab is shown, the list's by its title, when the list is not: ${strip()}`);
  if (slot.querySelector(".tab-strip-slot [aria-haspopup]")) fail(`${id}: no tab keeps the menu`);
  hosts[id].select(id === "left" ? "productList" : "productListA");
  await until(`${id}: shown again`, () => tab().querySelector(".panel-tab-main").textContent.startsWith(second.name));
  hosts[id].destroy();
  if (openMenu()) fail(`${id}: destroyed without a menu left`);
}

app.whenReady().then(async () => {
  const win = new BrowserWindow({ show: false, width: 1340, height: 460, webPreferences: { sandbox: false, backgroundThrottling: false, offscreen: true } });
  const shots = process.argv[2] && !process.argv[2].startsWith("-") ? process.argv[2] : "";
  await win.loadURL(pathToFileURL(path.join(__dirname, "fixtures", "renderer_ui_geometry.html")).href);
  const base = pathToFileURL(path.join(__dirname, "..", "ui", "renderer") + path.sep).href;
  const run = (scenario, argument) => win.webContents.executeJavaScript(`(${scenario.toString()})(${JSON.stringify(argument)}).then(() => true)`);
  const problems = [];
  const attempt = async (name, scenario, argument) => {
    try { await run(scenario, argument); } catch (error) { problems.push(`${name}: ${error?.message || error}`); return false; }
    return true;
  };
  try {
    await run(setup, base);
    await attempt("names", namesScenario);
    await attempt("pickers", pickersScenario);
    for (const list of [
      { id: "left", title: "Shioaji 商品列表", system: "實際庫存 0|模擬庫存 0", count: 5, first: { name: "記憶體", codes: ["2344", "2337", "2408"] }, second: { name: "面板", codes: ["2409", "3481"] } },
      { id: "right", title: "Futu 商品列表", system: "實際庫存 0", count: 3, first: { name: "晶片", codes: ["US.NVDA", "US.AMD"] }, second: { name: "電動車", codes: ["US.TSLA"] } },
    ]) {
      const opened = await attempt(`${list.id} menu`, menuScenario, list);
      if (shots) {
        await new Promise((resolve) => setTimeout(resolve, 200));
        fs.writeFileSync(path.join(shots, `narrow-${list.id}.png`), (await win.webContents.capturePage()).toPNG());
      }
      if (opened) await attempt(`${list.id} rest`, restScenario, list);
    }
    if (problems.length) throw new Error(`\n  ${problems.join("\n  ")}`);
    console.log("renderer product list narrow pages ui passed");
    app.exit(0);
  } catch (error) {
    console.error("renderer product list narrow pages ui FAILED:", error?.message || error);
    app.exit(1);
  }
});
