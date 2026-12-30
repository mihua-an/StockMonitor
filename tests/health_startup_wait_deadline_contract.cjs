"use strict";
// How a UI (Electron main, the web gateway) waits for a start Health makes (ui/main/controller_client.js
// createStartupOutcomes): one wall-clock deadline, request timeouts included (480 attempts of up to 1.5 s once stretched
// a nominal 120 s to ~14 minutes); exactly the start-all attempt asked for; and a budget that restarts from each newer
// progress any service of the start-all reports.
const assert = require("node:assert/strict");
const { createStartupOutcomes } = require("../ui/main/controller_client.js");

const waiting = (getStartupStatus, options = {}) => createStartupOutcomes({ getStartupStatus, intervalMs: 10, ...options });

(async () => {
  const timeouts = [];
  // A Health that never answers inside the request timeout it is given.
  const slowHealth = (timeoutMs) => new Promise((resolve) => { timeouts.push(timeoutMs); setTimeout(() => resolve(null), timeoutMs); });
  const started = Date.now();
  const result = await waiting(slowHealth, { intervalMs: 50 }).wait("backend", { timeoutMs: 1200 });
  const elapsed = Date.now() - started;
  assert.equal(result.status, "timeout");
  assert.ok(elapsed < 1200 + 400, `the deadline holds (${elapsed} ms)`);
  assert.ok(timeouts.every((ms) => ms <= 1200), "no request outlives the deadline");

  const ready = await waiting(async () => ({ attempt: { generation: 1, health_instance: "h" },
    services: { provider_futu: { status: "ready", pid: 7, attempt: 1 } } })).wait("futu");
  assert.deepEqual([ready.status, ready.services.provider_futu.pid], ["ready", 7]);

  // Attached to a Health that outlived an earlier UI, a "ready" of that boot's attempt is not this
  // UI's; the wait holds until the attempt the UI asked for (by number, never by wall clock) settles.
  let polls = 0;
  const fresh = await waiting(async () => (++polls < 4
    ? { attempt: { generation: 1, health_instance: "h" }, services: { provider_futu: { status: "ready", pid: 7, attempt: 1 } } }
    : { attempt: { generation: 2, health_instance: "h" }, services: { provider_futu: { status: "ready", pid: 8, attempt: 2 } } }),
  { expectedAttempt: () => ({ instance: "h", generation: 2 }) }).wait("futu", { timeoutMs: 3000 });
  assert.deepEqual([fresh.status, fresh.services.provider_futu.pid, polls], ["ready", 8, 4], "the earlier boot's ready is not taken");
  // Another Health's outcomes are never this UI's.
  const foreign = await waiting(async () => ({ attempt: { generation: 2, health_instance: "other" },
    services: { provider_futu: { status: "ready", pid: 9, attempt: 2 } } }),
  { expectedAttempt: () => ({ instance: "h", generation: 2 }) }).wait("futu", { timeoutMs: 200 });
  assert.equal(foreign.status, "timeout");

  // A start that keeps reporting progress (A replaying its whole WAL after a checkpoint change, 12-17 ~1.7 h) is waited
  // for past the budget -- by whoever waits for it, and by whoever waits for a provider that starts only after it.
  for (const [name, sid] of [["market_runtime", "market_runtime"], ["futu", "provider_futu"], ["shioaji", "provider_shioaji"]]) {
    let tick = 0;
    const replaying = async () => (++tick < 40
      ? { attempt: { generation: 1, health_instance: "h" }, progress_at: tick,
        services: { market_runtime: { status: "starting", attempt: 1, progress_at: tick } } }
      : { attempt: { generation: 1, health_instance: "h" }, progress_at: null, services: { [sid]: { status: "ready", pid: 5, attempt: 1 } } });
    const recovered = await waiting(replaying).wait(name, { timeoutMs: 150 });
    assert.equal(recovered.status, "ready", `${name}: 40 polls of A's progress outlast a 150 ms budget`);
  }
  const gaveUp = await waiting(async () => ({ attempt: { generation: 1, health_instance: "h" }, progress_at: 7,
    services: { market_runtime: { status: "starting", attempt: 1, progress_at: 7 } } })).wait("market_runtime", { timeoutMs: 150 });
  assert.equal(gaveUp.status, "timeout", "a progress that no longer moves does not extend the wait");
  assert.match(gaveUp.detail, /market_runtime/);

  // Failed and skipped starts say which they are.
  const failed = await waiting(async () => ({ attempt: { generation: 1 }, services: {
    app_api: { status: "ready", attempt: 1 }, realtime_api: { status: "failed", error: "port held", attempt: 1 } } })).wait("backend");
  assert.deepEqual([failed.status, failed.detail], ["failed", "realtime_api: port held"]);
  const skipped = await waiting(async () => ({ attempt: { generation: 1 }, services: { provider_futu: { status: "skipped", attempt: 1 } } })).wait("futu");
  assert.equal(skipped.status, "skipped");
  console.log("health startup wait deadline contract ok");
})().catch((error) => { console.error(error); process.exit(1); });
