"use strict";
// A failure says why where it is shown (user 12-25), in a real Chromium (run with Electron): a product header whose view
// failed, and the product list whose 自訂商品頁 could not be read. The reason is text on the page (never a hover title,
// user 10-20) and stays inside the row it is in: the quote's price, the tabs and the list's tools are not covered.
const { makeTempDir } = require("./support/temp_dirs.cjs");
const { app, BrowserWindow } = require("electron");
const fs = require("node:fs");
const path = require("node:path");
const { pathToFileURL } = require("node:url");

app.disableHardwareAcceleration();
app.setPath("userData", makeTempDir("stockmonitor-failure-reason-ui-"));
app.on("window-all-closed", () => {});

async function scenario(base) {
  const fail = (message) => { throw new Error(message); };
  const frames = () => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
  window.desktopAPI = { networkManifest: { routes: [["/api/", "app_api"]], services: { app_api: { url: "http://app.invalid" } } } };
  window.fetch = async (input) => new Response(JSON.stringify({ ok: false, error: `not served: ${String(input?.url || input)}` }),
    { status: 404, headers: { "Content-Type": "application/json" } });
  const { productQuoteHeaderShell, syncProductQuoteFailure } = await import(`${base}js/core/components/product_quote_header.js`);
  const { UnifiedProductListComponent } = await import(`${base}js/features/realtime/components/futu/product_list_components.js`);
  const { publishTaiwanProductPages } = await import(`${base}js/features/realtime/taiwan_product_list_store.js`);
  const inside = (inner, outer, what) => {
    const a = inner.getBoundingClientRect(), b = outer.getBoundingClientRect();
    if (a.left < b.left - 0.5 || a.right > b.right + 0.5 || a.top < b.top - 0.5 || a.bottom > b.bottom + 0.5) {
      fail(`${what}: ${JSON.stringify([a.left, a.right, a.top, a.bottom])} in ${JSON.stringify([b.left, b.right, b.top, b.bottom])}`);
    }
  };

  document.getElementById("pageContainer").innerHTML = `<div style="position:absolute;left:0;top:0;width:460px">
    <div id="quoteSlot">${productQuoteHeaderShell({ primary: "台積電", secondary: "2330" })}</div>
    <div id="productSlot" style="position:relative;margin-top:20px;height:260px"></div></div>`;
  const header = document.querySelector("#quoteSlot .product-quote-header");
  const center = header.querySelector(".product-quote-center");
  const height = header.getBoundingClientRect().height;
  if (!syncProductQuoteFailure(center, { viewError: "Market Runtime 沒有 2330 的分區資料" })) fail("the failure owns the centre");
  await frames();
  if (center.textContent !== "載入失敗：Market Runtime 沒有 2330 的分區資料") fail(`header: ${center.textContent}`);
  if (center.title) fail("no hover title");
  if (header.getBoundingClientRect().height !== height) fail(`the header keeps its height: ${header.getBoundingClientRect().height} vs ${height}`);
  inside(center, header, "the reason stays in the header");
  if (center.scrollHeight > center.clientHeight + 1 || center.scrollWidth > center.clientWidth + 1) fail("a usual reason is shown whole");
  if (center.getBoundingClientRect().right > header.querySelector(".product-quote-price-box").getBoundingClientRect().left) fail("the price is not covered");

  const slot = document.getElementById("productSlot");
  publishTaiwanProductPages({ overview: { id: "overview", name: "總覽", codes: [] }, pages: [], activePageId: "overview",
    loadError: "GET /api/settings/watch-pages failed: 503" });
  const list = new UnifiedProductListComponent();
  list.mount({ host: slot });
  await frames();
  const notice = slot.querySelector(".product-list-pages-error");
  if (notice?.textContent !== "自訂商品頁讀取失敗：GET /api/settings/watch-pages failed: 503") fail(`notice: ${notice?.textContent}`);
  if (notice.title) fail("no hover title");
  inside(notice, slot.querySelector(".product-list-header"), "the notice stays in the list's header");
  const tools = slot.querySelector(".product-list-tools").getBoundingClientRect();
  if (notice.getBoundingClientRect().right > tools.left + 0.5) fail(`the tools are not covered: ${notice.getBoundingClientRect().right} vs ${tools.left}`);
  // Read again after it worked: the notice goes; a later failure says its own reason.
  publishTaiwanProductPages({ overview: { id: "overview", name: "總覽", codes: [] }, pages: [], activePageId: "overview", loadError: "" });
  await frames();
  if (slot.querySelector(".product-list-pages-error")) fail("no notice once the pages are read");
  publishTaiwanProductPages({ overview: { id: "overview", name: "總覽", codes: [] }, pages: [], activePageId: "overview", loadError: "Failed to fetch" });
  await frames();
  if (slot.querySelector(".product-list-pages-error")?.textContent !== "自訂商品頁讀取失敗：連不上服務") fail("the next reason");
  return { ok: true };
}

app.whenReady().then(async () => {
  const win = new BrowserWindow({ show: false, width: 700, height: 420, webPreferences: { sandbox: false, backgroundThrottling: false, offscreen: true } });
  await win.loadURL(pathToFileURL(path.join(__dirname, "fixtures", "renderer_ui_geometry.html")).href);
  const base = pathToFileURL(path.join(__dirname, "..", "ui", "renderer") + path.sep).href;
  let failure = null;
  try { await win.webContents.executeJavaScript(`(${scenario.toString()})(${JSON.stringify(base)}).then((r) => r.ok)`); } catch (error) { failure = error; }
  if (process.env.UI_TEST_SCREENSHOT) fs.writeFileSync(process.env.UI_TEST_SCREENSHOT, (await win.webContents.capturePage()).toPNG());
  if (failure) console.error("failure reason ui contract FAILED:", failure?.message || failure);
  else console.log("failure reason ui contract passed");
  app.exit(failure ? 1 : 0);
});
