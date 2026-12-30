"use strict";
const { makeTempDir } = require("./support/temp_dirs.cjs");
// Model training is a process Health starts -- after the close (auto) or on a request model_api left
// (manual) -- never a thread inside an API, so closing the UI and FastAPI does not interrupt it.
// When an auto attempt is due is the training domain's own ledger (schedule.json, written by the job): the
// fake job below writes it the way service/analysis/online_training/job.py does; Health keeps no retry timing.
const assert = require("assert");
const fs = require("fs");
const os = require("os");
const path = require("path");
const { EventEmitter } = require("events");
const { createTrainingJobRunner, taipeiClock } = require("../health/training_job_runner.js");

function fakeChild(pid) {
  const child = new EventEmitter();
  Object.assign(child, { pid, exitCode: null, stdout: new EventEmitter(), stderr: new EventEmitter(),
    stdin: Object.assign(new EventEmitter(), { written: null, end(data = "") { this.written = data; } }) });
  child.finish = (result, code = 0) => {
    child.stdout.emit("data", Buffer.from(`log line\n${JSON.stringify(result)}\n`));
    child.exitCode = code;
    child.emit("exit", code);
  };
  child.kill = () => { child.exitCode = 1; child.emit("exit", 1); };
  return child;
}

(async () => {
  const projectRoot = makeTempDir("training-runner-");
  const dataRoot = path.join(projectRoot, "data");
  fs.mkdirSync(path.join(projectRoot, "config"), { recursive: true });
  fs.writeFileSync(path.join(projectRoot, "config", "model_training.json"), JSON.stringify({
    schema: "model-training-v1", stall_minutes: 15, auto: { retry_minutes: 30, max_failures: 3, quiet: { from: "09:00", to: "13:30" } },
  }));
  let clock = new Date("2026-10-05T06:30:00Z"); // 14:30 Asia/Taipei
  let idle = true;
  const spawned = [];
  const ledgerFile = path.join(dataRoot, "model", "online_training", "schedule.json");
  const ledger = (entry) => { fs.mkdirSync(path.dirname(ledgerFile), { recursive: true }); fs.writeFileSync(ledgerFile, JSON.stringify(entry)); };
  // The session owner's settled notice (service/market/shared/materialization_jobs.py publish_settled_session).
  const settledFile = path.join(projectRoot, "output", "materialization_jobs", "settled", "shioaji.json");
  const settle = (date, status = "materialized") => {
    fs.mkdirSync(path.dirname(settledFile), { recursive: true });
    fs.writeFileSync(settledFile, JSON.stringify({ schema: "session-settled-v1", source: "shioaji",
      sessions: { "FUT:NIGHT": { trading_date: "2026-10-01", status: "materialized", settled_at: "2026-10-02T05:10:00+08:00" },
        "STK:DAY": { trading_date: date, status, settled_at: clock.toISOString() } } }));
  };
  const statusFile = path.join(dataRoot, "model", "online_training", "status.json");
  const status = (value) => { fs.mkdirSync(path.dirname(statusFile), { recursive: true }); fs.writeFileSync(statusFile, JSON.stringify(value)); };
  // What the job records: an attempt when it starts; when it ends DONE, WAITING due 30 min after that end (FAILED), or
  // WAITING with none (NOT_READY: the next settled notice starts the next one). `--record-end` does it for a job that
  // could not.
  const recorded = [];
  const recordEnd = (args, child) => {
    const [state, jobId] = [args[args.indexOf("--record-end") + 1], args[args.indexOf("--job-id") + 1]];
    recorded.push({ state, jobId, reason: args[args.indexOf("--reason") + 1], child, write: () => {
      const entry = JSON.parse(fs.readFileSync(ledgerFile, "utf8"));
      if (entry.state === "RUNNING") ledger({ ...entry, state: "WAITING", finished_at: clock.toISOString(), last_result: { state },
        next_due_at: new Date(clock.getTime() + (state === "INTERRUPTED" ? 0 : 30 * 60000)).toISOString() });
      status({ job_id: jobId, state, finished_at: clock.toISOString() });
      child.exitCode = 0;
      child.emit("exit", 0);
    } });
  };
  const jobLedger = (args, child) => {
    if (!args.includes("auto")) return;
    const date = args[args.indexOf("--trading-date") + 1];
    const attempts = (fs.existsSync(ledgerFile) ? JSON.parse(fs.readFileSync(ledgerFile, "utf8")).attempts : 0) + 1;
    ledger({ trading_date: date, attempts, state: "RUNNING", job_id: args[args.indexOf("--job-id") + 1], next_due_at: null });
    const finish = child.finish;
    child.finish = (result, code) => {
      const done = result.state === "SUCCEEDED" || String(result.state).startsWith("SKIPPED");
      ledger({ trading_date: date, attempts, state: done ? "DONE" : "WAITING", finished_at: clock.toISOString(),
        next_due_at: result.state === "NOT_READY" ? null : new Date(clock.getTime() + 30 * 60000).toISOString() });
      finish(result, code);
    };
  };
  const runner = createTrainingJobRunner({ platform: "linux",
    projectRoot, dataRoot, pythonExecutable: "python.exe", analysisRuntimeBinary: () => "B.exe", securityMaster: "master.csv", logDir: path.join(projectRoot, "logs"),
    fs, path, now: () => clock, materializerIdle: () => idle, logger: { warn() {} }, env: () => ({}), createdMsAsync: async (pid) => 1000 + pid, processAlive: () => false, settledFile,
    spawnImpl: (file, args, options) => { const child = fakeChild(100 + spawned.length);
      if (args.includes("--record-end")) { recordEnd(args, child); return child; }
      jobLedger(args, child); spawned.push({ file, args, options, child }); return child; },
  });

  assert.deepStrictEqual(taipeiClock(new Date("2026-10-05T06:31:00Z")), { date: "2026-10-05", hhmm: "14:31" });

  // No clock starts it: at 14:30 with the day not settled, nothing starts -- not even a NOT_READY attempt.
  runner.tick();
  assert.strictEqual(spawned.length, 0, "no settled notice yet");
  settle("2026-10-05", "failed");
  runner.tick();
  assert.strictEqual(spawned.length, 0, "a session that settled failed has nothing to train on");

  // Settled materialized, but the materializer is still running another job: still nothing.
  clock = new Date("2026-10-05T06:42:00Z");
  settle("2026-10-05");
  idle = false;
  runner.tick();
  assert.strictEqual(spawned.length, 0, "the materializer is still busy");

  // Idle: the auto job starts once, for the settled date, with B's binary for the feature export.
  idle = true;
  runner.tick();
  assert.strictEqual(spawned.length, 1);
  const auto = spawned[0];
  assert.deepStrictEqual(auto.args.slice(0, 4), ["-m", "service.analysis.online_training.job", "--mode", "auto"]);
  assert.ok(auto.args.includes("--trading-date") && auto.args.includes("2026-10-05"));
  assert.strictEqual(auto.options.env.STOCK_MONITOR_ANALYSIS_RUNTIME_EXE, "B.exe");
  assert.strictEqual(auto.args[auto.args.indexOf("--security-master") + 1], "master.csv", "the security master Health gives B");
  runner.tick();
  assert.strictEqual(spawned.length, 1, "one job at a time");

  // NOT_READY: no clock retry -- only a settled notice newer than that attempt starts another.
  auto.child.finish({ ok: true, state: "NOT_READY" });
  assert.strictEqual(runner.probe().last_result.state, "NOT_READY");
  clock = new Date("2026-10-05T08:00:00Z");
  runner.tick();
  assert.strictEqual(spawned.length, 1, "an hour later, the same notice: nothing");
  settle("2026-10-05");
  runner.tick();
  assert.strictEqual(spawned.length, 2, "settled again: the next attempt");

  // FAILED: retried retry_minutes after it ended, not before.
  spawned[1].child.finish({ ok: false, state: "FAILED" });
  clock = new Date("2026-10-05T08:20:00Z");
  runner.tick();
  assert.strictEqual(spawned.length, 2, "not due yet");
  clock = new Date("2026-10-05T08:31:00Z");
  runner.tick();
  assert.strictEqual(spawned.length, 3, "retried 30 minutes later");

  // SUCCEEDED: done for the date.
  spawned[2].child.finish({ ok: true, state: "SUCCEEDED" });
  assert.strictEqual(runner.probe().schedule.state, "DONE");
  clock = new Date("2026-10-05T12:00:00Z");
  runner.tick();
  assert.strictEqual(spawned.length, 3);

  // The next day settles inside the TW day session (an App started mid-session catching up the close): it waits.
  clock = new Date("2026-10-06T02:00:00Z"); // 10:00 Asia/Taipei
  settle("2026-10-06");
  runner.tick();
  assert.strictEqual(spawned.length, 3, "no training starts during the day session");
  clock = new Date("2026-10-06T05:31:00Z"); // 13:31
  runner.tick();
  assert.strictEqual(spawned.length, 4, "after the session it starts");

  // It is never ended for how long it takes: hours of moving progress, one poll after another, are a running job.
  const jobId = spawned[3].args[spawned[3].args.indexOf("--job-id") + 1];
  const pass = (seconds, beat) => { clock = new Date(clock.getTime() + seconds * 1000); if (beat) status({ job_id: jobId, state: "RUNNING", updated_at: clock.toISOString() }); runner.tick(); };
  for (let i = 0; i < 3 * 360; i += 1) pass(10, i % 60 === 0);           // three hours, a step every ten minutes
  assert.strictEqual(spawned[3].child.exitCode, null, "progress moved: the job runs on");
  // The machine slept for hours: that is not the job standing still.
  pass(6 * 3600, false);
  assert.strictEqual(spawned[3].child.exitCode, null, "time in which this runner did not run is not counted");
  // Its progress stands still for the bound: ended, and nothing starts until the job module recorded that end.
  for (let i = 0; i < 100 && spawned[3].child.exitCode === null; i += 1) { pass(10, false); await new Promise((resolve) => setImmediate(resolve)); }
  assert.notStrictEqual(spawned[3].child.exitCode, null, "no progress for 15 minutes: ended");
  assert.strictEqual(runner.probe().last_result.state, "TIMED_OUT");
  assert.strictEqual(runner.probe().schedule.state, "RUNNING", "the ended job could not write its end");
  runner.tick();
  runner.tick();
  assert.deepStrictEqual(recorded.map((r) => [r.state, r.jobId, r.reason]), [["TIMED_OUT", jobId, "no progress for 15 minutes"]], "asked once");
  assert.strictEqual(spawned.length, 4, "nothing starts before it is recorded");
  recorded[0].write();
  const ended = clock.getTime();
  clock = new Date(ended + 29 * 60000);
  runner.tick();
  assert.strictEqual(spawned.length, 4, "retried retry_minutes after the end, not at once");
  clock = new Date(ended + 31 * 60000);
  runner.tick();
  assert.strictEqual(spawned.length, 5, "due: the next attempt starts");

  // Stopped with the App (or crashed): what stands as RUNNING is recorded as interrupted before anything starts. A
  // recording that fails is reported and tried again a minute later, and nothing starts meanwhile.
  const lost = spawned[4].args[spawned[4].args.indexOf("--job-id") + 1];
  spawned[4].child.finish = null;
  const later = createTrainingJobRunner({ platform: "linux",
    projectRoot, dataRoot, pythonExecutable: "python.exe", analysisRuntimeBinary: () => "B.exe", securityMaster: "master.csv", logDir: path.join(projectRoot, "logs"),
    fs, path, now: () => clock, logger: { warn() {} }, env: () => ({}), createdMsAsync: async (pid) => 1000 + pid, processAlive: () => false, settledFile,
    spawnImpl: (file, args, options) => { const child = fakeChild(400); if (args.includes("--record-end")) recordEnd(args, child); else spawned.push({ file, args, options, child }); return child; },
  });
  const quiet = console.error;
  const recordErrors = [];
  console.error = (...args) => recordErrors.push(args.join(" "));
  later.tick();
  assert.deepStrictEqual([recorded.at(-1).state, recorded.at(-1).jobId], ["INTERRUPTED", lost]);
  recorded.at(-1).child.emit("exit", 1);
  later.tick();
  assert.deepStrictEqual([recorded.length, spawned.length], [2, 5], "not at once again, and nothing started");
  assert.ok(recordErrors.length === 1 && recordErrors[0].includes(lost), recordErrors.join(" | "));
  console.error = quiet;
  clock = new Date(clock.getTime() + 61000);
  later.tick();
  assert.strictEqual(recorded.length, 3);
  recorded.at(-1).write();
  assert.strictEqual(spawned.length, 6, "an interrupted attempt goes on at once");
  spawned.pop();

  // Too many failures for the date: the ledger says so and nothing starts by itself.
  spawned[4].child.exitCode = 0; spawned[4].child.emit("exit", 0);
  ledger({ trading_date: "2026-10-06", attempts: 3, failures: 3, state: "GAVE_UP", next_due_at: null, finished_at: "2026-10-06T00:00:00.000Z" });
  clock = new Date(clock.getTime() + 3600000);
  runner.tick();
  assert.strictEqual(spawned.length, 5, "GAVE_UP: only 重新訓練 or the next date starts one");

  // A damaged ledger stops auto starts (never read as "nothing attempted yet") and is reported once.
  fs.writeFileSync(ledgerFile, "{\"trading_date\": \"2026-10-07\", \"att");
  const damageErrors = [];
  const originalError = console.error;
  console.error = (...args) => damageErrors.push(args.join(" "));
  clock = new Date("2026-10-07T07:01:00Z");
  runner.tick();
  runner.tick();
  console.error = originalError;
  assert.strictEqual(spawned.length, 5, "a damaged schedule ledger starts nothing");
  assert.strictEqual(damageErrors.length, 1, damageErrors.join(" | "));
  assert.ok(runner.probe().schedule.damaged);
  ledger({ trading_date: "2026-10-06", attempts: 1, state: "DONE", next_due_at: "2026-10-06T07:00:00.000Z" });

  // A manual request is taken even after the day's auto run. The job removes it once its own status is written
  // (service/analysis/online_training/job.py), so it stays while the job starts; the runner does not drop it first.
  const requests = path.join(dataRoot, "model", "online_training", "requests");
  fs.mkdirSync(requests, { recursive: true });
  const request1 = path.join(requests, "manual-1.json");
  fs.writeFileSync(request1, "{}");
  runner.tick();
  assert.strictEqual(spawned.length, 6);
  assert.deepStrictEqual(spawned[5].args.slice(2, 6), ["--mode", "manual", "--job-id", "manual-1"]);
  assert.deepStrictEqual(spawned[5].args.slice(-2), ["--request-file", request1]);
  assert.ok(fs.existsSync(request1), "the request is the job's to remove once its status is on disk");
  runner.tick();
  assert.strictEqual(spawned.length, 6, "a request whose job runs is not started twice");

  // Full shutdown ends a running job and reports it as interrupted.
  const receipt = await runner.stopAndWait(200);
  assert.strictEqual(receipt.ok, true);
  assert.strictEqual(receipt.interrupted.job_id, "manual-1");
  assert.strictEqual(runner.probe().last_result.state, "INTERRUPTED");

  // A job that dies without a result line is a failure, never a success.
  const silent = createTrainingJobRunner({ platform: "linux",
    projectRoot, dataRoot, pythonExecutable: "python.exe", analysisRuntimeBinary: () => "B.exe", securityMaster: "master.csv", logDir: path.join(projectRoot, "logs"),
    fs, path, now: () => clock, logger: { warn() {} }, env: () => ({}), createdMsAsync: async (pid) => 1000 + pid, processAlive: () => false,
    spawnImpl: () => { const child = fakeChild(200); setImmediate(() => { child.exitCode = 3; child.emit("exit", 3); }); return child; },
  });
  fs.writeFileSync(path.join(requests, "manual-2.json"), "{}");
  silent.tick();
  await new Promise((resolve) => setImmediate(resolve));
  assert.strictEqual(silent.probe().last_result.state, "FAILED");
  assert.ok(!fs.existsSync(path.join(requests, "manual-2.json")), "a job that ended before taking its request: removed here");

  // Its log cannot be written (here: a folder stands in its place): counted by the sink, never an error nobody takes,
  // which would end Health and Market Runtime with it.
  const noLogs = path.join(projectRoot, "no-logs");
  fs.mkdirSync(path.join(noLogs, "training_job.log"), { recursive: true });
  let unloggedChild = null;
  const unlogged = createTrainingJobRunner({ platform: "linux",
    projectRoot, dataRoot, pythonExecutable: "python.exe", analysisRuntimeBinary: () => "B.exe", securityMaster: "master.csv", logDir: noLogs,
    fs, path, now: () => clock, logger: { warn() {} }, env: () => ({}), createdMsAsync: async (pid) => 1000 + pid, processAlive: () => false,
    spawnImpl: () => { unloggedChild = fakeChild(250); return unloggedChild; },
  });
  fs.writeFileSync(path.join(requests, "manual-3.json"), "{}");
  unlogged.tick();
  unloggedChild.stderr.emit("data", Buffer.from("a line\n"));
  await new Promise((resolve) => setTimeout(resolve, 100));
  unloggedChild.finish({ ok: true, state: "SUCCEEDED" });
  assert.strictEqual(unlogged.probe().last_result.state, "SUCCEEDED", "the job itself is not touched by it");

  // A request starts its job when the file appears, not on the next poll (an hour here).
  const watchedSpawns = [];
  const watched = createTrainingJobRunner({ platform: "linux",
    projectRoot, dataRoot: path.join(projectRoot, "watched"), pythonExecutable: "python.exe", analysisRuntimeBinary: () => "B.exe",
    logDir: path.join(projectRoot, "logs"), fs, path, now: () => clock, logger: { warn() {} }, env: () => ({}), createdMsAsync: async (pid) => 1000 + pid, processAlive: () => false, pollSeconds: 3600,
    spawnImpl: (file, args) => { const child = fakeChild(300); watchedSpawns.push(args); return child; },
  });
  watched.start();
  const watchedRequests = path.join(projectRoot, "watched", "model", "online_training", "requests");
  assert.ok(fs.existsSync(watchedRequests), "the requests directory exists to be watched");
  fs.writeFileSync(path.join(watchedRequests, "manual-3.json"), "{}");
  const deadline = Date.now() + 3000;
  while (!watchedSpawns.length && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 20));
  assert.strictEqual(watchedSpawns.length, 1, "the request started its job without waiting for the poll");
  assert.ok(watchedSpawns[0].includes("manual-3"));
  await watched.stopAndWait(200);
  fs.rmSync(projectRoot, { recursive: true, force: true });
  console.log("training job runner contract passed");
})().catch((error) => { console.error(error); process.exit(1); });
