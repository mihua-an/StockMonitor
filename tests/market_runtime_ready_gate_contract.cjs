"use strict";
// 10-22 (Codex 1022-ST-02, ST-06): the renderer's /live connection waited for nothing but the two APIs, so on a cold
// start it connected while Market Runtime was still replaying its WAL and then retried (the startup order says a
// component starts only once what it needs is READY). It now asks Electron main (or the web gateway), which waits for
// Health's market_runtime outcome within A's own start limit; and the start-all the UI waits for is never shorter than
// the recovery Health still lets A run.
const assert = require("node:assert/strict");
const budget = require("../config/js/startup_budget.js");
const { createStartupOutcomes } = require("../ui/main/controller_client.js");
const { AppLifecycleController } = require("../ui/main/app_lifecycle_controller.js");

const status = (step) => ({ attempt: { generation: 1 }, services: { market_runtime: { attempt: 1, ...step } } });

(async () => {
  assert.ok(budget.START_ALL_TIMEOUT_MS > budget.MARKET_RUNTIME_START_MAX_MS,
    "start-all outlasts A's longest start (the UI never gives up on a start Health still lets run)");
  assert.equal(budget.MARKET_RUNTIME_START_MAX_MS,
    budget.MARKET_RUNTIME_FIRST_ANSWER_MS + budget.MARKET_RUNTIME_SCAN_LIMIT_MS + budget.MARKET_RUNTIME_RECOVERY_STALL_MS,
    "A's longest start without progress: a replay that advances extends every wait (no total limit)");
  assert.equal(budget.MARKET_RUNTIME_RECOVERY_LIMIT_MS, undefined, "no total recovery limit");

  const answers = [status({ status: "failed", error: "WAL scan did not finish" }), status({ status: "ready" })];
  let reads = 0;
  const controller = new AppLifecycleController({ electron: {}, logger: { error: () => {} },
    controllerClient: { getStartupStatus: async () => { reads += 1; return answers.shift(); } } });
  assert.deepEqual(await controller.marketRuntimeReady(), { status: "failed", detail: "market_runtime: WAL scan did not finish" });
  assert.deepEqual(await controller.marketRuntimeReady(), { status: "ready", detail: "" }, "a failed start is asked again");
  assert.deepEqual(await controller.marketRuntimeReady(), { status: "ready", detail: "" });
  assert.equal(reads, 2, "a ready answer is kept: later windows do not wait again");

  let release;
  let calls = 0;
  const shared = createStartupOutcomes({ getStartupStatus: () => { calls += 1; return new Promise((resolve) => { release = resolve; }); } });
  const both = Promise.all([shared.rendererOutcome("market_runtime"), shared.outcome("market_runtime")]);
  release(status({ status: "ready" }));
  const [forPage, full] = await both;
  assert.deepEqual(forPage, { status: "ready", detail: "" });
  assert.equal(full.services.market_runtime.status, "ready");
  assert.equal(calls, 1, "callers that come together share one wait");
  console.log("market runtime ready gate contract passed");
})().catch((error) => { console.error(error); process.exit(1); });
