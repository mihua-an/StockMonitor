"use strict";
// 交易模擬's day check (health/trade_simulator_job_runner.js): started when a day was settled, never at the market's hours,
// never beside the materializer or the training job, tried again only as a recorded remediation, ended at a full shutdown.
const assert = require("node:assert/strict"), fs = require("node:fs"), path = require("node:path"), { EventEmitter } = require("node:events");
const { makeTempDir } = require("./support/temp_dirs.cjs");
const { createTradeSimulatorJobRunner } = require("../health/trade_simulator_job_runner.js");

const root = makeTempDir("simulator-job-"), at = (...parts) => path.join(root, ...parts);
const write = (file, value) => { fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, JSON.stringify(value)); };
write(at("config", "trade_simulator.json"), JSON.parse(fs.readFileSync(path.join(__dirname, "..", "config", "trade_simulator.json"), "utf8")));
const settledFile = at("settled", "shioaji.json"), ledgerFile = at("days", "days.json");

let clock = Date.parse("2026-12-23T14:00:00+08:00"), busy = false;
const minutes = (count) => { clock += count * 60000; }, children = [], events = [];
const settle = (status = "materialized") => write(settledFile, { sessions: { "STK:DAY": { trading_date: "2026-12-23", status, settled_at: new Date(clock).toISOString() } } });
const { day_format } = JSON.parse(fs.readFileSync(at("config", "trade_simulator.json"), "utf8"));
const checked = (extra = {}) => write(ledgerFile, { schema: "trade-simulator-days-v1", days: {}, format: day_format, checked_at: new Date(clock).toISOString(), ...extra });
const runner = createTradeSimulatorJobRunner({ projectRoot: root, pythonExecutable: "python.exe", ledgerDir: () => at("days"), settledFile, logDir: at("logs"), fs, path, busy: () => busy,
  now: () => new Date(clock), logger: { error() {}, warn() {} }, env: () => ({ PATH: "x" }), remediation: { emit: (event) => events.push(event) },
  spawnImpl: (file, args, options) => { const child = Object.assign(new EventEmitter(), { pid: 100 + children.length, exitCode: null, signalCode: null, stdout: new EventEmitter(), stderr: new EventEmitter(), args, options, kill() { this.exitCode = 1; this.emit("exit", 1); this.emit("close", 1); return true; } }); children.push(child); return child; } });
const say = (child, value) => child.stdout.emit("data", Buffer.from(`${JSON.stringify(value)}\n`));
const end = (child, value) => { say(child, value); child.exitCode = value.ok ? 0 : 1; child.emit("exit", child.exitCode); child.emit("close", child.exitCode); };
const started = () => { const before = children.length; runner.tick(); return children.length > before ? children.at(-1) : null; };

(async () => {
  busy = true;
  assert.equal(started(), null, "the materializer or the training job works");
  busy = false; clock = Date.parse("2026-12-23T10:00:00+08:00");
  assert.equal(started(), null, "the market is open");
  clock = Date.parse("2026-12-23T14:00:00+08:00");
  const first = started();
  assert.deepEqual(first.args, ["-m", "service.trade_simulator.job"], "no check has run yet");
  assert.equal(started(), null, "one at a time");
  say(first, { day: "2026-12-23", done: 3, steps: 90 });
  assert.deepEqual([runner.probe().running.day, runner.probe().running.done, runner.probe().running.steps], ["2026-12-23", 3, 90]);
  minutes(2); checked(); end(first, { ok: true, ready: ["2026-12-23"], failed: [] });
  assert.equal(runner.probe().last_result.ok, true);

  minutes(120);
  assert.equal(started(), null, "nothing new was settled");
  settle("failed"); assert.equal(started(), null, "a close that failed settles nothing");
  minutes(1); settle();
  const second = started();
  assert.ok(second, "a day was settled after the last check");
  checked({ waiting: ["2026-12-23"] }); end(second, { ok: true, waiting: ["2026-12-23"], failed: [] });
  assert.equal(started(), null, "a day waiting for its US date is looked at again only after a while");
  minutes(61);
  const third = started();
  assert.ok(third); assert.equal(events.length, 0, "waiting is no failure");

  // A new version writes other day files: every day is to be made again, whatever was settled, until a check went
  // through them all (one that was cut short left the older format standing).
  checked(); end(third, { ok: true, failed: [] }); minutes(61);
  assert.equal(started(), null, "nothing new was settled");
  checked({ format: day_format - 1 });
  const remade = started();
  assert.ok(remade, "the days are in an older format"); assert.equal(events.length, 0, "which is no failure");

  // A check that failed, tried again: a remediation.
  end(remade, { ok: false, error: "OSError: disk" });
  minutes(5); assert.equal(started(), null); minutes(60);
  const fourth = started();
  assert.equal(events.length, 1);
  assert.deepEqual([events[0].mechanismId, events[0].triggerReason, events[0].detail.error], ["trade_simulator.check_retry", "previous_check_failed", "OSError: disk"]);
  // One that ends without a word failed too.
  fourth.exitCode = 3; fourth.emit("close", 3);
  assert.match(runner.probe().last_result.error, /exited code=3/);

  // Its log cannot be written (here: a folder stands in its place) or the log folder not made: Health goes on -- an
  // error nobody takes would end it, and Market Runtime with it.
  fs.rmSync(at("logs"), { recursive: true, force: true }); fs.mkdirSync(at("logs", "trade_simulator_job.log"), { recursive: true });
  minutes(61);
  const unlogged = started();
  unlogged.stderr.emit("data", Buffer.from("a line\n"));
  await new Promise((resolve) => setTimeout(resolve, 100));
  end(unlogged, { ok: true, failed: [] });
  assert.equal(runner.probe().last_result.ok, true, "the check itself is not touched by it");
  fs.rmSync(at("logs"), { recursive: true, force: true }); fs.writeFileSync(at("logs"), "");
  checked({ waiting: ["2026-12-23"] }); minutes(61);
  assert.equal(started(), null);
  assert.match(runner.probe().last_result.error, /could not start: .*(EEXIST|ENOTDIR)/);
  fs.rmSync(at("logs"));

  assert.deepEqual(await runner.stopAndWait(), { ok: true, stopped: true, still_running: [] });
  minutes(61); assert.equal(started(), null, "Health is stopping");
  console.log("trade simulator job contract passed");
})().catch((error) => { console.error(error); process.exit(1); });
