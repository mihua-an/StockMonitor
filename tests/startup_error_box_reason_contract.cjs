"use strict";
// Every error box of a desktop start that cannot go on says why: the business APIs that did not start (failed, or not
// within the wait), an API that listens but does not answer its readiness contract, and a Service Controller that does
// not answer. The start's recorded state (BACKEND_FAILED) carries the same reason, which the page shows.
const assert = require("node:assert/strict");
const path = require("node:path");
const { StartupCoordinator } = require("../ui/main/startup_lifecycle.js");
const { AppLifecycleController } = require("../ui/main/app_lifecycle_controller.js");
const { createControllerClient, errorReason } = require("../ui/main/controller_client.js");

const quiet = { log() {}, warn() {}, error() {} };

async function start({ outcome, readiness, unavailable = null }) {
  const boxes = [];
  const logged = [];
  const coordinator = new StartupCoordinator({ electronPid: 1, logger: quiet });
  const controller = new AppLifecycleController({
    electron: {
      app: { on() {}, quit() {} }, screen: { on() {} }, Menu: { setApplicationMenu() {} }, BrowserWindow: { getAllWindows: () => [] },
      dialog: { showErrorBox: (title, text) => boxes.push({ title, text }) },
    },
    node: { path, processRef: { on() {}, env: {} } },
    runtime: { varPaths: { logs: path.join("D:", "var", "logs") }, logSession: "20261225_050000-abcdef" },
    startupCoordinator: coordinator,
    controllerClient: { unavailableReason: async () => unavailable },
    fetchImpl: readiness,
    apiEndpoints: { refreshFromHealth: async () => {}, urlFor: (name) => `http://127.0.0.1:18002${name}` },
    shutdownController: { markStartupCoordinatorStarted() {}, followHealth() {}, quitting: false },
    desktopWindows: { createWindow: () => ({ on() {}, once() {} }), applyAdaptiveUiScale() {}, getMainWindow: () => null },
    applyStartupTestDelay: async () => {}, startupMetrics: { mark() {}, markTrace() {} }, shutdownHandoff: { load: () => null },
    productOperations: {}, logger: { ...quiet, error: (line) => logged.push(line) },
  });
  controller.startupOutcomes = { wait: async () => outcome };
  await controller.start();
  coordinator.stop();
  return { boxes, logged, state: coordinator.snapshot() };
}

(async () => {
  const ready = { status: "ready", services: { realtime_api: { pid: 5 } }, detail: "" };

  const failed = await start({ outcome: { status: "failed", services: {}, detail: "app_api: port 8001 is held by an unverified occupant" } });
  assert.deepEqual(failed.boxes.map((box) => box.title), ["Python API 啟動失敗"]);
  assert.match(failed.boxes[0].text, /原因：服務啟動失敗：app_api: port 8001 is held/);
  assert.ok(failed.boxes[0].text.includes(path.join("logs", "20261225_050000-abcdef")), "and where this run's logs are");
  assert.equal(failed.state.state, "BACKEND_FAILED");
  assert.match(failed.state.last_detail, /port 8001 is held/, "the page is told the same reason");

  const late = await start({ outcome: { status: "timeout", services: {}, detail: "did not settle (realtime_api)" } });
  assert.match(late.boxes[0].text, /原因：等待服務啟動逾時：did not settle \(realtime_api\)/);

  const refused = await start({ outcome: ready, readiness: async () => ({ ok: false, status: 503, json: async () => ({ ok: false }) }) });
  assert.match(refused.boxes[0].text, /原因：已監聽但 Heartbeat 驗證失敗：HTTP 503/);
  assert.match(refused.state.last_detail, /HTTP 503/);

  const silent = await start({ outcome: ready, readiness: (_url, { signal }) => new Promise((_resolve, reject) => {
    signal.addEventListener("abort", () => reject(signal.reason));
  }) });
  assert.match(silent.boxes[0].text, /原因：已監聽但 Heartbeat 驗證失敗：no answer within 500 ms/);

  const noHealth = await start({ unavailable: "HTTP 401 UNAUTHORIZED" });
  assert.deepEqual(noHealth.boxes.map((box) => box.title), ["Service Controller 無法啟動"]);
  assert.match(noHealth.boxes[0].text, /原因：HTTP 401 UNAUTHORIZED/);
  assert.ok(noHealth.logged.some((line) => line.includes("HTTP 401")), "and it is logged");

  // Where that reason comes from: a missing token, a refused connection (fetch says only "fetch failed"), no answer.
  process.env.STOCK_MONITOR_AUTH_ROOT = require("./support/temp_dirs.cjs").makeTempDir("no-token-");
  const client = createControllerClient({ fs: require("node:fs"), baseUrl: "http://127.0.0.1:9" });
  assert.match(await client.unavailableReason(200), /no controller auth token found/);
  assert.equal(errorReason(Object.assign(new TypeError("fetch failed"), { cause: { message: "connect ECONNREFUSED 127.0.0.1:9" } }), 800),
    "fetch failed (connect ECONNREFUSED 127.0.0.1:9)");
  assert.equal(errorReason(Object.assign(new Error("This operation was aborted"), { name: "AbortError" }), 800), "no answer within 800 ms");
  console.log("startup error box reason contract passed");
  process.exit(0);
})().catch((error) => { console.error(error); process.exit(1); });
