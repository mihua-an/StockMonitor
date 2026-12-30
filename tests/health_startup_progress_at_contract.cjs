"use strict";
// A long start that reports progress (Market Runtime replaying its WAL) stamps `progress_at` on its startup record, and
// /health carries the newest one (`startup_progress_at`): the UI's waits for it (controller_client.js
// createStartupOutcomes, health_bootstrap.js) restart their budget from each newer progress instead of giving up on a
// recovery Health still lets run (12-17: a whole-WAL replay of ~1.7 h).
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { Supervisor } = require("../health/supervisor.js");

test("each progress report of a start stamps progress_at, cleared once it is ready", async () => {
  let clock = 1000;
  let release;
  const seen = [];
  const host = {
    running: false,
    async ensure({ report }) {
      report("行情引擎復原中 1%");
      clock = 2000;
      report("行情引擎復原中 2%");
      await new Promise((resolve) => { release = resolve; });
      this.running = true;
      return { pid: 5 };
    },
    async stop() { return { ok: true }; },
    async supervisorProbe() { return { alive: this.running, verified: this.running, instance_id: "mr-1" }; },
  };
  const supervisor = new Supervisor({ entries: { market_runtime: { host, autostart: true, watch: true } },
    logger: { warn() {}, error() {}, log() {} }, now: () => clock });
  assert.equal(supervisor.startupProgressAt(), null, "no start reported progress yet");
  const ensured = supervisor.ensure("market_runtime");
  await new Promise((resolve) => setImmediate(resolve));
  seen.push(supervisor.startup.market_runtime.progress_at, supervisor.startupProgressAt());
  release();
  await ensured;
  assert.deepEqual(seen, [2000, 2000], "the newest report's time");
  assert.equal(supervisor.startup.market_runtime.status, "ready");
  assert.equal(supervisor.startupProgressAt(), null, "a settled start reports no progress");
});

test("/health and /status/startup carry the supervisor's newest start progress", () => {
  const source = fs.readFileSync(path.join(__dirname, "..", "health", "control_api.js"), "utf8");
  assert.match(source, /startup_progress_at: supervisor\.startupProgressAt\(\)/);
  assert.match(source, /[^_]progress_at: supervisor\.startupProgressAt\(\)/);
  const bootstrap = fs.readFileSync(path.join(__dirname, "..", "ui", "main", "health_bootstrap.js"), "utf8");
  assert.match(bootstrap, /progressAt: ours \? Number\(payload\.startup_progress_at\) \|\| 0 : 0/);
});
