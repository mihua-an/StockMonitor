"use strict";
// A real web gateway (ui/web/gateway.js) on a loopback port with temporary data and token folders, and the browser
// shim (ui/web/desktop_api.js) run in a page of its own. globalThis.fetch -- the gateway's only way out -- is replaced
// by `backend(url, options)` before the gateway is built, so nothing here reaches Health, a business API or Google.
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const vm = require("node:vm");

const ROOT = path.join(__dirname, "..", "..");

async function openWebGateway({ backend, logger = { log() {}, warn() {}, error() {} } }) {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), "web-gateway-"));
  const varRoot = path.join(temp, "var");
  const authRoot = path.join(temp, "auth");
  fs.mkdirSync(authRoot, { recursive: true });
  // The controller token is read through process.env (controller_client.js): never the installed one.
  process.env.STOCK_MONITOR_VAR_ROOT = varRoot;
  process.env.STOCK_MONITOR_AUTH_ROOT = authRoot;
  delete process.env.STOCK_MONITOR_LOG_SESSION;
  const browserFetch = globalThis.fetch;
  globalThis.fetch = async (url, options) => backend(String(url), options);
  const { createWebGateway } = require("../../ui/web/gateway.js");
  const env = { ...process.env, STOCK_MONITOR_WEB_AUTH: "none" };
  const gateway = createWebGateway({ env, logger, host: "127.0.0.1", port: 0 });
  await new Promise((resolve, reject) => { gateway.server.once("error", reject); gateway.server.listen(0, "127.0.0.1", resolve); });
  const origin = `http://127.0.0.1:${gateway.server.address().port}`;

  // Health's confirmed endpoints: app_api and realtime_api at addresses only `backend` answers.
  const confirmEndpoints = () => gateway.apiEndpoints.refreshFromHealth({ getNetworkEffective: async () => ({
    ok: true, effective: true, health_instance_id: "health-test", revision: null,
    renderer: { schema: "stock-monitor-renderer-endpoints-v1", revision: null, mode: "split", services: {
      app_api: { url: "http://127.0.0.1:18001" }, realtime_api: { url: "http://127.0.0.1:18002" } } } }) }, "test");

  // The page's window.desktopAPI, its requests sent to the gateway above as the browser would.
  function openPage(page) {
    const streams = [];
    const window = {
      __STOCKMONITOR_WEB_BOOT__: { page, bootstrap: { ok: true } },
      crypto: globalThis.crypto, location: { origin, protocol: "http:", host: origin.slice("http://".length), hash: "" },
      addEventListener() {}, setTimeout,
    };
    class EventSource { constructor(url) { this.url = url; streams.push(this); } addEventListener() {} }
    const requests = [];
    const fetch = (url, options) => {
      requests.push({ url, payload: JSON.parse(options.body).payload });
      return browserFetch(`${origin}${url}`, { method: options.method, headers: { ...options.headers, origin }, body: options.body });
    };
    vm.runInNewContext(fs.readFileSync(path.join(ROOT, "ui", "web", "desktop_api.js"), "utf8"),
      { window, document: { documentElement: null }, fetch, EventSource, console, setTimeout, URL, encodeURIComponent, decodeURIComponent });
    return { desktopAPI: window.desktopAPI, requests };
  }

  async function close() {
    await gateway.stop();
    globalThis.fetch = browserFetch;
    fs.rmSync(temp, { recursive: true, force: true });
  }
  return { gateway, origin, varRoot, confirmEndpoints, openPage, close };
}

module.exports = { openWebGateway };
