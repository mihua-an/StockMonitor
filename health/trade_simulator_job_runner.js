"use strict";

// 交易模擬's day check (service/trade_simulator/job.py): Health starts it, watches it and stops it; which days there are
// and what becomes of each is the job's own ledger (<storage>/trade-simulator/days.json).
//
// It is due when no check has run yet, when no check went through every day in today's day format
// (config/trade_simulator.json day_format: a new version changed it), when the Shioaji session owner published a newer settled STK day than the last
// check (<output>/materialization_jobs/settled/shioaji.json), or `recheck_minutes` after a check that left days for
// later (a US date not stored yet, days left at the quiet hours). It never starts inside `quiet`
// (config/trade_simulator.json: the 台股 session), nor while the materializer or the training job works, and it never
// starts twice within `recheck_minutes`. A check that failed as a whole is tried again then, a day that could not be made
// at the next check; either is a retry, recorded as a remediation.

const { spawn: defaultSpawn } = require("node:child_process");
const { readJsonObject } = require("../service/platform/js/atomic_files");
const { TRIGGERS, endChildTree } = require("../service/platform/js/forced_termination");
const { childEnv } = require("../service/platform/js/child_env");
const { createLogSink } = require("./services/log_sink");
const { taipeiClock } = require("./training_job_runner.js");

const POLL_MS = 30_000;
const TIMEOUT_MS = 3 * 60 * 60 * 1000;
const RESULT_TAIL_CHARS = 64 * 1024;

function lastJson(text) {
  const line = text.trimEnd().split("\n").at(-1);
  try { return JSON.parse(line); } catch (_error) { /* not an error: no result line; the caller reports the check as failed */ return null; }
}

function createTradeSimulatorJobRunner({ projectRoot, pythonExecutable, ledgerDir, settledFile, logDir, fs, path, busy = () => false,
  spawnImpl = defaultSpawn, now = () => new Date(), logger = console, env = () => childEnv(process.env), remediation = null, timeoutMs = TIMEOUT_MS, pollMs = POLL_MS }) {
  const read = (file) => readJsonObject(file, { fsImpl: fs, label: "a trade simulator file" });
  const settings = read(path.join(projectRoot, "config", "trade_simulator.json"));
  const recheckMs = settings.recheck_minutes * 60_000;
  let timer = null, child = null, running = null, lastResult = null, startedAt = -Infinity, stopping = false;

  function due() {
    const { hhmm } = taipeiClock(now());
    if (hhmm >= settings.quiet.from && hhmm < settings.quiet.to) return false;
    if (now().getTime() - startedAt < recheckMs) return false;
    const ledger = read(path.join(ledgerDir(), "days.json"));
    if (!ledger?.checked_at || ledger.format !== settings.day_format || lastResult?.error) return true;
    const checked = Date.parse(ledger.checked_at), settled = read(settledFile)?.sessions?.["STK:DAY"];
    if (settled?.status === "materialized" && Date.parse(settled.settled_at) > checked) return true;
    return Boolean(ledger.waiting?.length || ledger.unfinished?.length) && now().getTime() - checked >= recheckMs;
  }

  function finish(result) {
    lastResult = { ...result, started_at: running.started_at, completed_at: now().toISOString() };
    child = null; running = null;
    if (!result.ok) logger.error(`[TRADE SIMULATOR JOB] ${result.error || `failed days: ${(result.failed || []).join(", ")}`}`);
  }

  function start() {
    if (lastResult?.ok === false) {
      remediation?.emit({ component: "trade_simulator_job_runner", mechanismId: "trade_simulator.check_retry", triggerReason: "previous_check_failed", outcome: "started",
        identity: {}, detail: { error: lastResult.error ?? null, failed_days: (lastResult.failed || []).join(",") } });
    }
    startedAt = now().getTime();
    running = { started_at: now().toISOString(), day: null, done: 0, steps: 0 };
    // A log that cannot be written is counted by its sink, never an error of Health's.
    const log = createLogSink(fs, path.join(logDir, "trade_simulator_job.log"));
    let output = "", timedOut = false, settledOnce = false;
    const end = (result) => { if (settledOnce) return; settledOnce = true; clearTimeout(limit); finish(result); };
    const limit = setTimeout(() => { timedOut = true; void stopChild(TRIGGERS.JOB_TIMEOUT, `ran past ${timeoutMs} ms`); }, timeoutMs);
    limit.unref?.();
    try {
      fs.mkdirSync(logDir, { recursive: true });
      child = spawnImpl(pythonExecutable, ["-m", "service.trade_simulator.job"], { cwd: projectRoot, windowsHide: true, stdio: ["ignore", "pipe", "pipe"], env: { ...env(), PYTHONUNBUFFERED: "1" } });
    } catch (error) {
      end({ ok: false, error: `could not start: ${error?.message || error}` });   // not an error: recorded -- finish() logs it and keeps it as the last result
      return;
    }
    running.pid = child.pid;
    child.stdout.on("data", (chunk) => {
      output = (output + chunk).slice(-RESULT_TAIL_CHARS);
      const said = output.endsWith("\n") ? lastJson(output) : null;
      if (running && said?.steps) Object.assign(running, { day: said.day, done: said.done, steps: said.steps });
    });
    child.stderr.on("data", (chunk) => log.write(chunk));
    child.once("error", (error) => end({ ok: false, error: `process error: ${error?.message || error}` }));
    child.once("close", (code) => {
      const said = lastJson(output);
      if (stopping) end({ ok: true, interrupted: true });
      else if (timedOut) end({ ok: false, error: `timed out after ${timeoutMs} ms` });
      else end(typeof said?.ok === "boolean" ? said : { ok: false, error: `exited code=${code} without a result` });
    });
  }

  const stopChild = (trigger, reason) => endChildTree(child, remediation, { component: "trade_simulator_job_runner", serviceId: "trade_simulator_job", trigger, reason }, { logger });

  function tick() {
    if (stopping || child || busy() || !due()) return;
    start();
  }

  return {
    start() { if (timer) return; stopping = false; timer = setInterval(tick, pollMs); timer.unref?.(); tick(); },
    tick,
    // Full shutdown: a running check is ended; the days it finished are in its ledger and the next one goes on from there.
    async stopAndWait() {
      stopping = true;
      clearInterval(timer); timer = null;
      const pid = child?.pid ?? null, stopped = child ? await stopChild(TRIGGERS.STOP_GRACE_EXCEEDED, "Health is stopping") : true;
      return { ok: stopped, stopped, still_running: stopped ? [] : [pid] };
    },
    probe() { return { alive: Boolean(timer), running, last_result: lastResult }; },
  };
}

module.exports = { createTradeSimulatorJobRunner };
