"use strict";
// The renderer's Futu product store asks for Health's provider_futu start outcome before its first
// /api/futu/* read (10-29: it read while the provider was still starting and logged FUTU_PROVIDER_UNAVAILABLE).
// The answer comes from createStartupOutcomes (a ready one kept, any other asked again), shared with the startup row of
// the same provider, and is reachable from every page through the IPC contract. A provider start that did not settle in
// time is an error for its startup row, never "started, pid=?".
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { AppLifecycleController } = require("../ui/main/app_lifecycle_controller.js");
const { CHANNELS } = require("../ui/main/ipc_contract.js");

(async () => {
  const answers = [
    { attempt: { generation: 1 }, services: { provider_futu: { status: "failed", error: "OpenD is not running", attempt: 1 } } },
    { attempt: { generation: 1 }, services: { provider_futu: { status: "ready", pid: 42, attempt: 1 } } },
  ];
  let reads = 0;
  const controller = new AppLifecycleController({ electron: {}, logger: { error: () => {} },
    controllerClient: { getStartupStatus: async () => { reads += 1; return answers[Math.min(reads, answers.length) - 1]; } } });
  assert.deepEqual(await controller.futuProviderReady(), { status: "failed", detail: "provider_futu: OpenD is not running" });
  assert.deepEqual(await controller.futuProviderReady(), { status: "ready", detail: "" }, "a start that did not come up is asked again");
  assert.deepEqual(await controller.futuProviderReady(), { status: "ready", detail: "" });
  assert.equal(reads, 2, "a ready answer is kept");
  assert.deepEqual(await controller._providerStarted("futu"), { ok: true, health: { daemon_pid: 42 } }, "the startup row names the daemon's pid");
  assert.equal(reads, 2, "the row and the page share the one answer");

  const unsettled = new AppLifecycleController({ electron: {}, logger: { error: () => {} }, controllerClient: {} });
  unsettled.startupOutcomes = { outcome: async () => ({ status: "timeout", services: { provider_futu: undefined }, detail: "did not settle" }) };
  await assert.rejects(unsettled._providerStarted("futu"), /did not settle/, "a timeout is not a started provider");

  assert.deepEqual(CHANNELS["startup:futu-provider"], CHANNELS["startup:market-runtime"], "an invoke every page may make");
  const read = (file) => fs.readFileSync(path.join(__dirname, "..", file), "utf8");
  assert.match(read("ui/main/preload.js"), /waitForFutuProvider: \(\) => ipcRenderer\.invoke\("startup:futu-provider"\)/);
  assert.match(read("ui/main/ipc_registration.js"), /router\.handle\("startup:futu-provider", \(\) => futuProviderReady\(\)\)/);
  assert.match(read("ui/main/desktop_application.js"), /futuProviderReady: \(\) => appLifecycle\.futuProviderReady\(\)/);
  console.log("futu provider ready gate contract passed");
})().catch((error) => { console.error(error); process.exit(1); });
