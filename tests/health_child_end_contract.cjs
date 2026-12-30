"use strict";
// How a service's process ended reaches the log and the automatic restart's record: every host follows its child with
// forced_termination's watchChildEnd, logs any end but exit code 0 (a Python service that crashed left nothing in
// Health's log), and its probe carries `exit_code` (the `health.service_restart` record's was always null). A
// market_runtime that did not exit when its stop terminated it keeps a second one from starting on its data.
const assert = require("node:assert/strict");
const test = require("node:test");
const { EventEmitter } = require("node:events");
const fs = require("node:fs");
const path = require("node:path");
const { makeTempDir } = require("./support/temp_dirs.cjs");
const { PythonServiceHost } = require("../health/services/python_service_host.js");
const { AnalysisRuntimeHost } = require("../health/services/analysis_runtime_host.js");
const { MarketRuntimeHost } = require("../health/services/market_runtime_host.js");
const { watchChildEnd } = require("../service/platform/js/forced_termination.js");

const { PassThrough } = require("node:stream");

const effective = { revision: null, services: { app_api: { host: "127.0.0.1", port: 1 }, market_runtime: { host: "127.0.0.1", port: 1 } } };

function crashing(code) {
  const child = Object.assign(new EventEmitter(), { pid: 4242, exitCode: null, signalCode: null, stdout: new PassThrough(), stderr: new PassThrough(),
    kill() {} });
  setTimeout(() => { child.exitCode = code; child.emit("exit", code, null); }, 10);
  return child;
}

test("a service that crashes is logged with its exit code, and its probe carries it", async () => {
  const root = makeTempDir("child-end-");
  const fsWithBinary = { ...fs, existsSync: () => true };
  const errors = [];
  const logger = { log() {}, warn() {}, error: (line) => errors.push(line) };
  const common = { effective, projectRoot: root, dataRoot: root, configRoot: root, logDir: root, fs: fsWithBinary, path, logger,
    spawnImpl: () => crashing(3), env: () => ({}) };
  const hosts = {
    app_api: new PythonServiceHost({ ...common, serviceId: "app_api", pythonExecutable: "python", managementToken: "t" }),
    analysis_runtime: new AnalysisRuntimeHost({ ...common, eventsDir: root, historicalDir: () => root, tokenFile: "t" }),
    market_runtime: new MarketRuntimeHost({ ...common, credentialsFile: "c", controllerToken: "t", timing: { pollMs: 10 } }),
  };
  for (const [sid, host] of Object.entries(hosts)) {
    host.portPresent = async () => false;
    assert.equal((await host.supervisorProbe()).exit_code, null, `${sid}: nothing ended yet`);
    await assert.rejects(host.ensure(), /exited with code 3/, sid);
    assert.equal((await host.supervisorProbe()).exit_code, 3, sid);
    assert.equal(host.child, null, sid);
    assert.ok(errors.some((line) => line.includes(`[HEALTH] ${sid} pid=4242 exited code=3`)), `${sid}: ${JSON.stringify(errors)}`);
  }
});

test("a clean exit is not an error; one ended by a signal names it", () => {
  const errors = [];
  const ends = [];
  const watch = () => {
    const child = Object.assign(new EventEmitter(), { pid: 7 });
    watchChildEnd(child, { label: "[HEALTH] app_api", logger: { error: (line) => errors.push(line) }, onEnd: (end) => ends.push(end) });
    return child;
  };
  watch().emit("exit", 0, null);
  assert.deepEqual(errors, []);
  watch().emit("exit", null, "SIGKILL");
  assert.match(errors[0], /app_api pid=7 exited code=null signal=SIGKILL/);
  assert.deepEqual(ends.map(({ code, signal }) => [code, signal]), [[0, null], [null, "SIGKILL"]]);
});

test("a market_runtime that did not exit when its stop terminated it keeps a second one from starting", async (t) => {
  const records = [];
  const host = new MarketRuntimeHost({ fs, path, effective, logger: { log() {}, warn() {}, error() {} },
    remediation: { emit: (event) => records.push(event) } });
  host.child = Object.assign(new EventEmitter(), { pid: 77, exitCode: null, signalCode: null, kill() {} });
  host.supervisorProbe = async () => ({ occupied: true, verified: true, instance_id: "mr-1" });
  host.control = async () => ({ payload: { clean: true } });
  // The 10 s stop budget and the 5 s wait for the exit pass on a mocked clock.
  t.mock.timers.enable({ apis: ["setTimeout", "Date"] });
  const stopping = host.stop("control request: restart");
  let result = null;
  stopping.then((value) => { result = value; });
  while (!result) {
    t.mock.timers.tick(500);
    await new Promise((resolve) => setImmediate(resolve));
  }
  t.mock.timers.reset();
  assert.deepEqual([result.ok, result.forced, result.exited], [false, true, false]);
  assert.match(result.error, /pid 77 did not exit/);
  assert.equal(records[0].outcome, "failed");
  await assert.rejects(host.ensure(), /pid 77 was ended but has not exited; no replacement is started beside it/);
});
