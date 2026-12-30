"use strict";
// 12-17 01:20: Market Runtime (A) replayed its whole WAL after a checkpoint change (~1.7 h). Every required startup
// unit was settled, but the overlay waited for all 21, and the optional `realtime_ws` waits for A: the App sat on the
// startup screen for the whole recovery. The App opens once every REQUIRED unit is settled (`startup_ready`); an
// optional one goes on behind it.
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { loadSourceSettings } = require("../config/js/source_settings");
const { StartupCoordinator, STARTUP_UNITS } = require("../ui/main/startup_lifecycle");

const sources = loadSourceSettings({ STOCK_MONITOR_SOURCES: "shioaji,futu" });
const coordinator = new StartupCoordinator({ electronPid: 1, sources, logger: { log() {}, warn() {}, error() {} } });
const units = STARTUP_UNITS;
for (const unit of units) if (unit.id !== "realtime_ws") coordinator.completeStep(unit.id);
coordinator.startStep("realtime_ws", "等待 Market Runtime 就緒");

const waiting = coordinator.snapshot();
assert.equal(waiting.startup_progress_complete, false, "the optional unit is still running");
assert.equal(waiting.startup_ready, true, "every required unit is settled: the App opens");
assert.equal(waiting.startup_blocking_failure, false);

const fresh = new StartupCoordinator({ electronPid: 1, sources, logger: { log() {}, warn() {}, error() {} } });
assert.equal(fresh.snapshot().startup_ready, false, "nothing settled yet");
fresh.completeStep("realtime_ws");
assert.equal(fresh.snapshot().startup_ready, false, "an optional unit alone opens nothing");

// The renderer dismisses the overlay on startup_ready, not on every unit settling.
const app = fs.readFileSync(path.join(__dirname, "..", "ui", "renderer", "app.js"), "utf8");
assert.match(app, /if \(snapshot\.startup_ready && !snapshot\.startup_blocking_failure\) \{/);
assert.doesNotMatch(app, /snapshot\.startup_progress_complete && !snapshot\.startup_blocking_failure/);

console.log("startup ready required units contract ok");
