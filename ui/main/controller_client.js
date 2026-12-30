"use strict";

// Electron main's connection to a running Health (health/control_api.js): an HTTP client, never an owner. (The
// bootstrap that spawns Health makes its own startup calls, with this protocol and the same credential.) Every route
// needs the controller credential, which Electron main reads (never creates) and never hands to a renderer.
// Health decides and starts every service itself; Electron reads startup progress, the shared monitoring
// snapshot, renews the monitoring-detail scope while a monitoring page is visible, previews/applies network
// operations on the user's behalf, requests shutdown, and follows Health's announcement that a shutdown is about to
// stop the services the windows use.
//
// The controller address is the launch runtime's (runtime.network.controllerBaseUrl) unless a baseUrlProvider gives one: Electron
// main passes health_bootstrap's, which reads Health's own record (CONFIG_ROOT/bootstrap/health_endpoint.json), so a
// self-endpoint change is followed (06 section 6) -- never by scanning ports.

const { fetchJson: fetchJsonWithTimeout } = require("../../service/platform/js/fetch_timeout");
const http = require("http");
const path = require("path");
const { readControllerToken } = require("../../service/platform/js/daemon_auth.js");
const { MARKET_RUNTIME_START_MAX_MS, START_ALL_TIMEOUT_MS } = require("../../config/js/startup_budget.js");

const PROTOCOL = "stock-monitor-controller-v2";

// What a UI waits for -> the service_ids Health records startup outcomes under (health/supervisor.js), and how long
// that start may go without progress. "backend" is the business APIs: the renderer needs all of them addressable
// before it bootstraps. A provider starts after Market Runtime, so its wait is bounded by the whole start-all.
const STARTUP_SERVICES = Object.freeze({
  backend: { services: ["app_api", "realtime_api"], timeoutMs: START_ALL_TIMEOUT_MS },
  shioaji: { services: ["provider_shioaji"], timeoutMs: START_ALL_TIMEOUT_MS },
  futu: { services: ["provider_futu"], timeoutMs: START_ALL_TIMEOUT_MS },
  market_runtime: { services: ["market_runtime"], timeoutMs: MARKET_RUNTIME_START_MAX_MS },
});
const STARTUP_POLL_MS = 250;
const STARTUP_REQUEST_MS = 1500;

/**
 * The start outcomes a UI (Electron main, the web gateway) reads back from Health. Health starts every service on its
 * own; this only follows its startup record (GET /status/startup) until the named start settles.
 * `expectedAttempt()`: the start-all attempt this UI asked for ({instance, generation}), or null for Health's current one.
 */
function createStartupOutcomes({ getStartupStatus, expectedAttempt = () => null, intervalMs = STARTUP_POLL_MS }) {
  // Start -> its pending or ready outcome (outcome()).
  const outcomes = new Map();

  // One wall-clock deadline, request timeouts included. It restarts from each newer progress any service of the
  // start-all reports (A replaying its WAL holds back everything after it), and while Health moves the stored history
  // to a new folder, when no service starts yet; `onStorageMove(progress)` gets each progress read of that move.
  // Resolves { status: "ready" | "skipped" | "failed" | "timeout", detail, services: service_id -> Health's record }.
  async function wait(name, { timeoutMs = STARTUP_SERVICES[name].timeoutMs, onStorageMove = null } = {}) {
    const serviceIds = STARTUP_SERVICES[name].services;
    let deadline = Date.now() + timeoutMs;
    let services = {};
    let lastProgressAt = 0;
    while (Date.now() < deadline) {
      const snapshot = await getStartupStatus(Math.max(1, Math.min(STARTUP_REQUEST_MS, deadline - Date.now())));
      const progressAt = Number(snapshot?.progress_at) || 0;
      if (snapshot?.storage_move) {
        deadline = Date.now() + timeoutMs;
        onStorageMove?.(snapshot.storage_move);
      } else {
        if (progressAt > lastProgressAt) {
          lastProgressAt = progressAt;
          deadline = Date.now() + timeoutMs;
        }
        services = Object.fromEntries(serviceIds.map((sid) => [sid, snapshot?.services?.[sid]]));
        const steps = Object.entries(services);
        // An outcome counts only when it belongs to exactly the attempt waited for: a Health that outlived an earlier
        // UI still holds that boot's outcomes until the new attempt redoes them, and a later attempt is someone else's.
        const expected = expectedAttempt();
        const sameHealth = !expected?.instance || snapshot?.attempt?.health_instance === expected.instance;
        const wanted = expected?.generation ?? snapshot?.attempt?.generation ?? null;
        const settled = ([, step]) => step && ["ready", "skipped", "failed"].includes(step.status)
          && sameHealth && wanted !== null && Number(step.attempt) === Number(wanted);
        if (steps.every(settled)) {
          const failed = steps.filter(([, step]) => step.status === "failed");
          if (failed.length) return { status: "failed", services, detail: failed.map(([sid, step]) => `${sid}: ${step.error || "failed"}`).join("; ") };
          return { status: steps.every(([, step]) => step.status === "skipped") ? "skipped" : "ready", services, detail: "" };
        }
      }
      await new Promise((resolve) => setTimeout(resolve, intervalMs));
    }
    const pending = serviceIds.filter((sid) => !services[sid]).join(", ");
    return { status: "timeout", services, detail: `Health startup status did not settle within timeout (${pending || serviceIds.join(", ")})` };
  }

  // wait() shared by callers that come together. A ready answer is kept for the process; any other is asked again by
  // the next caller.
  function outcome(name) {
    if (!outcomes.has(name)) {
      outcomes.set(name, wait(name).then((step) => {
        if (step.status !== "ready") outcomes.delete(name);
        return step;
      }, (error) => { outcomes.delete(name); throw error; }));
    }
    return outcomes.get(name);
  }

  // The same for a renderer (startup:market-runtime, startup:futu-provider): the outcome without Health's records.
  const rendererOutcome = (name) => outcome(name).then(({ status, detail }) => ({ status, detail }));

  return { wait, outcome, rendererOutcome };
}

// Why a request to Health failed, in words: a fetch that could not connect says only "fetch failed", the reason is its cause.
function errorReason(error, timeoutMs) {
  if (error?.name === "AbortError") return `no answer within ${timeoutMs} ms`;
  const cause = error?.cause?.message || error?.cause?.code;
  return `${error?.message || error}${cause ? ` (${cause})` : ""}`;
}

function createControllerClient({ fs, env = process.env, baseUrl, baseUrlProvider = null }) {
  // With a bootstrap, its view of the Health process it spawned is authoritative (pid-matched record).
  const current = () => (baseUrlProvider ? (baseUrl = baseUrlProvider() || baseUrl) : baseUrl);

  function currentToken() {
    return readControllerToken({ fs, path, processRef: process });
  }

  async function fetchJson(pathname, { method = "GET", body, timeoutMs = 2000 } = {}) {
    const token = currentToken();
    if (!token) throw new Error("CONTROLLER_NOT_RUNNING: no controller auth token found yet");
    return fetchJsonWithTimeout(fetch, `${current()}${pathname}`, {
      method,
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` },
      body: body === undefined ? undefined : JSON.stringify(body),
    }, timeoutMs);
  }

  // Whether Health answers as itself: null, or why not (the UI shows it when it cannot start).
  async function unavailableReason(timeoutMs = 800) {
    try {
      const { response, payload } = await fetchJson("/health", { timeoutMs });
      if (response.ok && payload?.ok === true && payload?.protocol === PROTOCOL) return null;
      return response.ok ? `protocol ${payload?.protocol ?? "missing"}, expected ${PROTOCOL}` : `HTTP ${response.status} ${payload?.error || ""}`.trim();
    } catch (error) {
      // not an error: the reason is returned, and the caller logs and shows it
      return errorReason(error, timeoutMs);
    }
  }

  async function shutdown(scope, timeoutMs = 10000) {
    const { payload } = await fetchJson("/control/shutdown", { method: "POST", body: { scope }, timeoutMs });
    return payload;
  }

  // Health's announcements to this UI (GET /control/ui-events, health/ui_closing_channel.js), held open while Health
  // runs: onOpened() once Health accepted the stream; onClosing({id, scope}) for each shutdown about to stop the
  // services the windows use, answered with acknowledgeUiClosing(id) once they stopped; onEnded(error, {opened}) once,
  // when the stream ends -- error null when Health ended it (Health is exiting), set when it broke or never opened.
  // Returns the function that stops following.
  //
  // The stream is silent by design (nothing to announce for hours), so it is read with node:http and no idle timer:
  // global fetch (undici) ends a response body that sends nothing for 300 s (bodyTimeout) -- the stream broke 300 s
  // after every start. Its own connection (agent: false) is never a pooled keep-alive socket Health already closed.
  function followUiEvents({ onOpened = () => {}, onClosing, onEnded }) {
    let stopped = false;
    let ended = false;
    let opened = false;
    let request = null;
    const end = (error) => {
      if (ended) return;
      ended = true;
      if (stopped) return;   // not an error: this UI stopped following
      onEnded(error, { opened });
    };
    const fail = (error) => end(error instanceof Error ? error : new Error(String(error)));
    let buffer = "";
    const consume = (chunk) => {
      buffer += chunk;
      for (let at = buffer.indexOf("\n\n"); at >= 0; at = buffer.indexOf("\n\n")) {
        const lines = buffer.slice(0, at).split("\n");
        buffer = buffer.slice(at + 2);
        const event = lines.find((line) => line.startsWith("event:"))?.slice(6).trim();
        const data = lines.filter((line) => line.startsWith("data:")).map((line) => line.slice(5).trim()).join("\n");
        if (event !== "closing") continue;
        let announcement = null;
        try { announcement = JSON.parse(data); } catch (error) { console.error(`[CONTROLLER ui event] not JSON: ${data.slice(0, 200)}`, error); continue; }
        Promise.resolve().then(() => onClosing(announcement))
          .catch((error) => console.error("[CONTROLLER ui closing announcement] handling failed", error));
      }
    };
    try {
      const token = currentToken();
      if (!token) throw new Error("CONTROLLER_NOT_RUNNING: no controller auth token found yet");
      request = http.request(`${current()}/control/ui-events`, { method: "GET", agent: false,
        headers: { Authorization: `Bearer ${token}`, Accept: "text/event-stream", "Cache-Control": "no-store" } }, (response) => {
        if (response.statusCode !== 200) {
          response.resume();
          fail(new Error(`HTTP ${response.statusCode}`));
          return;
        }
        opened = true;
        try { onOpened(); } catch (error) { console.error("[CONTROLLER ui event stream opened] handling failed", error); }
        response.setEncoding("utf8");
        response.on("data", consume);
        // complete: Health ended the stream (its final chunk arrived); otherwise the connection broke mid-stream.
        response.on("end", () => (response.complete ? end(null) : fail(new Error("the stream broke before Health ended it"))));
        response.on("aborted", () => fail(new Error("the stream broke before Health ended it")));
        response.on("error", fail);
      });
      request.on("error", fail);
      request.end();
    } catch (error) {
      queueMicrotask(() => fail(error));
    }
    return () => { stopped = true; request?.destroy(); };
  }

  async function acknowledgeUiClosing(id, timeoutMs = 2000) {
    const { payload } = await fetchJson("/control/ui-closing-done", { method: "POST", body: { id }, timeoutMs });
    return payload?.ok === true;
  }

  async function getStatus(timeoutMs = 2000) {
    const { payload } = await fetchJson("/status", { timeoutMs });
    return payload;
  }

  // {attempt: {generation, health_instance, ...}, services: service_id -> {status, attempt, ms, error?}, progress_at} as
  // Health records them; progress_at is the newest progress (ms) any start still being made reported, null when none has.
  async function getStartupStatus(timeoutMs = 1500) {
    try {
      const { payload } = await fetchJson("/status/startup", { timeoutMs });
      return payload?.services ? { attempt: payload.attempt || null, services: payload.services, progress_at: payload.progress_at ?? null,
        storage_move: payload.storage_move || null } : null;
    } catch (error) { console.warn("[CONTROLLER /status/startup read] failed", error); return null; }
  }

  // The shared monitoring snapshot (07): one read for every settings window, never a per-window service scan.
  let lastSnapshotFailure = null;
  // trendSince: the trend points Health sampled after this time (ms; 0 for all); null, no trend.
  async function getSnapshot({ trendSince = null, timeoutMs = 2500 } = {}) {
    try {
      const { payload } = await fetchJson(`/snapshot${trendSince === null ? "" : `?trend_since=${trendSince}`}`, { timeoutMs });
      lastSnapshotFailure = null;
      return payload || { ok: false, snapshot: null, stale: true };
    } catch (error) {
      // Read every few seconds while a monitoring page is open: a failure is logged when its reason changes.
      // not an error: the same reason again repeats one already logged (the page shows the snapshot as stale)
      const reason = String(error?.message || error);
      if (reason !== lastSnapshotFailure) console.warn(`[CONTROLLER /snapshot read] failed: ${reason}`);
      lastSnapshotFailure = reason;
      return { ok: false, snapshot: null, stale: true, error: reason };
    }
  }

  // Remediation events for Health's ledger (service/platform/js/remediation_client.js): resolves how many leading
  // events Health settled; throws when Health did not answer (the client keeps them and sends them again).
  async function postRemediation(events, timeoutMs) {
    const { response, payload } = await fetchJson("/control/remediation", { method: "POST", body: { events }, timeoutMs });
    if (!response.ok || payload?.ok !== true) throw new Error(`Health refused the remediation batch: HTTP ${response.status} ${payload?.error || ""}`.trim());
    return Number(payload.settled) || 0;
  }

  // Renewed while a monitoring page is visible; detail (metrics, OS resources) stops when renewals stop.
  // `appPids`: Electron's own process ids (main first) -- 系統 CPU counts them beside the services.
  async function requestMonitoringDetail({ appPids = null, timeoutMs = 1500 } = {}) {
    try {
      const body = appPids ? { monitoring_detail: true, app_pids: appPids } : { monitoring_detail: true };
      const { payload } = await fetchJson("/control/ui-scope", { method: "POST", body, timeoutMs });
      return Boolean(payload?.ok);
    } catch (error) { console.warn("[CONTROLLER monitoring-detail request] failed", error); return false; }
  }

  // Electron's own process ids on their own, page open or not: Health's background CPU / 記憶體 trend needs them for a
  // total, so a monitoring page that opens has the last minutes to draw. A failure is logged when its reason changes.
  let lastAppProcessFailure = null;
  async function reportAppProcesses(appPids, timeoutMs = 1500) {
    try {
      const { payload } = await fetchJson("/control/ui-scope", { method: "POST", body: { app_pids: appPids }, timeoutMs });
      lastAppProcessFailure = null;
      return Boolean(payload?.ok);
    } catch (error) {
      // not an error: the same reason again repeats one already logged (Health not up yet, or restarting)
      const reason = String(error?.message || error);
      if (reason !== lastAppProcessFailure) console.warn(`[CONTROLLER app-process report] failed: ${reason}`);
      lastAppProcessFailure = reason;
      return false;
    }
  }

  async function previewNetwork(candidateRevision, timeoutMs = 5000) {
    const { payload } = await fetchJson("/operations/network/preview", { method: "POST", body: { candidate_revision: candidateRevision }, timeoutMs });
    return payload;
  }

  // Long: Health drains, stops, rebinds and verifies every affected service before answering.
  async function applyNetwork({ operationId, candidateRevision, expectedActiveRevision }, timeoutMs = 180000) {
    const { payload } = await fetchJson("/operations/network/apply", {
      method: "POST", timeoutMs,
      body: { operation_id: operationId, candidate_revision: candidateRevision, expected_active_revision: expectedActiveRevision, requested_by: "settings" },
    });
    return payload;
  }

  // `waitMs`: Health holds the read until its effective endpoints settle (at most that long); 0 answers at once.
  async function getNetworkEffective(waitMs = 0) {
    const wait = Math.max(0, Math.floor(Number(waitMs) || 0));
    const { payload } = await fetchJson(wait ? `/network/effective?wait_ms=${wait}` : "/network/effective", { timeoutMs: wait + 2000 });
    return payload;
  }

  // The broker SDK install Health runs (health/provider_sdk_job.js): its status with the job's progress, and starting it.
  async function getProviderSdk(timeoutMs = 35000) {
    const { payload } = await fetchJson("/provider-sdk", { timeoutMs });
    return payload;
  }

  async function getProviderSdkJob(timeoutMs = 2000) {
    const { payload } = await fetchJson("/provider-sdk/job", { timeoutMs });
    return payload;
  }

  async function installProviderSdk(provider, timeoutMs = 5000) {
    const { payload } = await fetchJson("/provider-sdk/install", { method: "POST", body: { provider }, timeoutMs });
    return payload;
  }

  async function getOperations(timeoutMs = 2000) {
    const { payload } = await fetchJson("/operations", { timeoutMs });
    return payload;
  }

  return { unavailableReason, shutdown, followUiEvents, acknowledgeUiClosing, getStatus, getStartupStatus, getSnapshot, requestMonitoringDetail, reportAppProcesses,
    postRemediation, previewNetwork, applyNetwork, getOperations, getNetworkEffective, getProviderSdk, getProviderSdkJob, installProviderSdk };
}

module.exports = { PROTOCOL, createControllerClient, createStartupOutcomes, errorReason };
