"use strict";

const { clamp } = require("./numbers");
const { fetchJson } = require("../../service/platform/js/fetch_timeout");
const { installReloadInputGuard } = require("./reload_input_guard");
const { createStartupOutcomes, errorReason } = require("./controller_client");

// How long the business APIs may take before the start is given up on with an error dialog.
const BACKEND_START_TIMEOUT_MS = 120000;
// One read of the readiness contract from an API Health already found serving.
const BACKEND_READINESS_TIMEOUT_MS = 500;

// This class does not reach into any service supervisor, backend controller, daemon host, live engine or
// startup diagnostics: all of that lifecycle authority lives in the standalone health/ process, and this class is
// only ever an HTTP client of it (ui/main/controller_client.js). The StartupCoordinator/STARTUP_UNITS state machine
// in ./startup_lifecycle.js drives the startup UI; the leaf callbacks passed into its run() below are controllerClient
// HTTP calls.

const STORAGE_MOVE_STATES = { sizing: "準備", scanning: "比對", copying: "複製", verifying: "核對", placing: "放入新資料夾", activating: "啟用",
  deleting_source: "刪除舊資料夾", rolling_back: "還原" };

// The startup screen's line for Health's history folder move (/status/startup `storage_move`).
function storageMoveText(move) {
  const gb = (bytes) => (Number(bytes) / 1024 ** 3).toFixed(1);
  const head = `搬移資料到 ${move.to}：${STORAGE_MOVE_STATES[move.state] || move.state}`;
  if (move.state === "copying" && Number(move.bytes_total) > 0) {
    const percent = Math.floor((Number(move.bytes_done) / Number(move.bytes_total)) * 100);
    return `${head} ${gb(move.bytes_done)} / ${gb(move.bytes_total)} GB（${percent}%，${move.files_done} / ${move.files_total} 檔）`;
  }
  if (move.state === "placing" && move.entries_total) return `${head} ${move.entries_done} / ${move.entries_total}`;
  return head;
}

class AppLifecycleController {
  constructor({
    electron,
    node,
    runtime,
    startupCoordinator,
    controllerClient,
    fetchImpl = fetch,
    apiEndpoints,
    shutdownController,
    desktopWindows,
    appSingleInstance,
    applyStartupTestDelay,
    startupMetrics,
    shutdownHandoff,
    productOperations,
    healthBootstrap = null,
    tray = null,
    logger = console,
  }) {
    Object.assign(this, {
      electron,
      node,
      runtime,
      startupCoordinator,
      controllerClient,
      fetchImpl,
      apiEndpoints,
      shutdownController,
      desktopWindows,
      appSingleInstance,
      applyStartupTestDelay,
      startupMetrics,
      shutdownHandoff,
      productOperations,
      logger,
      tray,
    });
    this.closeChoiceInProgress = false;
    this.suppressCloseChoice = false;
    // Cached from the most recent startup-unit callbacks below, purely for
    // diagnostics (acceptance report, failure dialog): this process owns no
    // backend or daemon host to read them from.
    this._lastBackendPid = null;
    this._lastDaemonPid = null;
    // Health starts every service on its own; this process only waits for the outcomes of the start-all attempt its
    // bootstrap asked for.
    this.startupOutcomes = createStartupOutcomes({
      getStartupStatus: (timeoutMs) => controllerClient.getStartupStatus(timeoutMs),
      expectedAttempt: () => healthBootstrap?.expectedStartupAttempt?.() || null,
    });
  }

  // Market Runtime's start outcome, for the renderer's /live connection: it connects once Health says A serves, not
  // before and then by retrying (the startup order; A may still be replaying its WAL when the APIs are up).
  marketRuntimeReady() {
    return this.startupOutcomes.rendererOutcome("market_runtime");
  }

  // The Futu provider's start outcome, for the renderer's Futu product store: every /api/futu/* call is proxied to it,
  // so the store reads once Health says it serves.
  futuProviderReady() {
    return this.startupOutcomes.rendererOutcome("futu");
  }

  // A provider's start for its startup row: serving with its pid, or an error (the row goes on degraded) -- a start
  // that did not settle in time is no more proven than a failed one.
  async _providerStarted(name) {
    const step = await this.startupOutcomes.outcome(name);
    if (step.status !== "ready" && step.status !== "skipped") throw new Error(step.detail);
    const [record] = Object.values(step.services);
    return { ok: true, health: { daemon_pid: record.pid ?? null } };
  }

  // Closing the window closes the window only (user decision): Health, the market services and the recording keep
  // running, and the tray icon (tray_controller.js) reopens it or closes more. The three scopes are the tray's menu.
  closeUiAndBackend() {
    return this.shutdownController.requestGracefulQuit({ stopPersistentDaemons: false, reason: "user_close_ui_backend" });
  }

  fullShutdown() {
    return this.shutdownController.requestGracefulQuit({ stopPersistentDaemons: true, reason: "user_full_shutdown" });
  }

  createWindow() {
    const windowRef = this.desktopWindows.createWindow();
    windowRef.on("close", (event) => {
      if (this.shutdownController.quitting) {
        // Full shutdown may need tens of seconds to durably flush broker data.
        // Keep the progress surface visible until ShutdownController destroys
        // it after the service receipts are complete.
        event.preventDefault();
        return;
      }
      this.logger.log("[APP UI] main window closed; Service Controller/Backend/market daemons retained");
    });
    windowRef.once("closed", () => this.tray?.windowClosed());
    this.tray?.windowOpened();
    return windowRef;
  }

  reopenMainWindow() {
    if (this.shutdownController.quitting) return null;
    const existing = this.electron.BrowserWindow.getAllWindows().find((win) => win && !win.isDestroyed());
    return existing || this.createWindow();
  }

  // Direct Electron -> FastAPI HTTP calls. These are explicitly still
  // allowed under the Part 2 architecture ("Electron --HTTP--> FastAPI for
  // everything else") -- readiness/heartbeat polling is not a
  // process-lifecycle decision, so it does not go through the Controller.
  async fetchBackendJson(pathname, timeoutMs = 800) {
    const url = this.apiEndpoints.urlFor(pathname);
    return fetchJson(this.fetchImpl, url, { cache: "no-store" }, Math.max(100, Number(timeoutMs) || 800));
  }

  async runAutomatedStartupAcceptance() {
    const reportPath = String(this.node.processRef.env.STOCK_MONITOR_ACCEPTANCE_REPORT || "").trim();
    const mainWindow = this.desktopWindows.getMainWindow();
    if (!reportPath || !mainWindow || mainWindow.isDestroyed()) return;
    const timeoutMs = clamp(
      Number(this.node.processRef.env.STOCK_MONITOR_ACCEPTANCE_TIMEOUT_MS) || 20000,
      3000,
      120000
    );
    const startedAt = this.node.performance.now();
    const deadline = Date.now() + timeoutMs;
    let snapshot = { ok: false, checks: {}, error: "renderer acceptance surface unavailable" };
    let futuresViewPrepared = false;
    while (Date.now() < deadline && !mainWindow.isDestroyed()) {
      try {
        if (!futuresViewPrepared) {
          futuresViewPrepared = Boolean(await mainWindow.webContents.executeJavaScript(
            "(() => { const button = document.querySelector('button[data-panel-tab-key=\"futuresTrend\"]'); if (!button) return false; button.click(); return true; })()",
            true
          ));
          if (futuresViewPrepared) await new Promise((resolve) => setTimeout(resolve, 100));
        }
        snapshot = await mainWindow.webContents.executeJavaScript(
          "window.__stockMonitorStartupAcceptance?.() || ({ok:false,checks:{}})",
          true
        );
        if (snapshot?.ok) break;
      } catch (error) {
        snapshot = { ok: false, checks: {}, error: String(error?.message || error) };
      }
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    const row = {
      at: new Date().toISOString(),
      ok: Boolean(snapshot?.ok),
      elapsed_ms: Math.round(this.node.performance.now() - startedAt),
      electron_pid: this.node.processRef.pid,
      backend_pid: this._lastBackendPid || null,
      daemon_pid: this._lastDaemonPid || null,
      snapshot,
    };
    try {
      this.node.fs.mkdirSync(this.node.path.dirname(reportPath), { recursive: true });
      this.node.fs.appendFileSync(reportPath, `${JSON.stringify(row)}\n`, "utf8");
    } catch (error) {
      this.logger.error(`[ACCEPTANCE] report write failed: ${error?.message || error}`);
    }
    this.logger.log(`[ACCEPTANCE] ok=${row.ok} elapsed_ms=${row.elapsed_ms}`);
    await this.shutdownController.requestGracefulQuit({
      stopPersistentDaemons: true,
      reason: "automated_acceptance_complete",
    });
  }

  handleBackendStartupFailure(reason) {
    this.electron.dialog.showErrorBox(
      "Python API 啟動失敗",
      `無法啟動並驗證本次程式所需的 FastAPI backend。\n原因：${reason}\n診斷紀錄：${this.node.path.join(this.runtime.varPaths.logs, this.runtime.logSession)}`
    );
  }

  registerShellEvents() {
    const refreshUiScaleForDisplayChange = () => {
      setTimeout(() => this.desktopWindows.applyAdaptiveUiScale(true), 100);
    };
    this.electron.screen.on("display-metrics-changed", refreshUiScaleForDisplayChange);
    this.electron.screen.on("display-added", refreshUiScaleForDisplayChange);
    this.electron.screen.on("display-removed", refreshUiScaleForDisplayChange);
    this.electron.app.on("activate", () => {
      if (!this.shutdownController.quitting && this.electron.BrowserWindow.getAllWindows().length === 0) this.createWindow();
    });
    this.electron.app.on("before-quit", (event) => {
      if (this.shutdownController.quitting) return;
      event.preventDefault();
      void this.shutdownController.requestGracefulQuit({ stopPersistentDaemons: true, reason: "explicit_app_quit" });
    });
    this.electron.app.on("window-all-closed", () => {
      // UI-only close intentionally leaves the primary Electron process alive.
    });
    this.node.processRef.on("SIGINT", () => {
      void this.shutdownController.requestGracefulQuit({ stopPersistentDaemons: true, reason: "sigint" });
    });
    this.node.processRef.on("SIGTERM", () => {
      void this.shutdownController.requestGracefulQuit({ stopPersistentDaemons: true, reason: "sigterm" });
    });
    this.node.processRef.on("uncaughtException", (error) => {
      this.logger.error("[UNCAUGHT EXCEPTION]", error);
      void this.shutdownController.requestGracefulQuit({ stopPersistentDaemons: true, reason: "uncaught_exception" });
    });
  }

  // Electron has no service-lifecycle authority of its own any more, so
  // before it can do anything it must confirm the Service Controller is up.
  async start() {
    const unavailable = await this.controllerClient.unavailableReason(800);
    if (unavailable) {
      this.logger.error(`[STARTUP] Service Controller not available: ${unavailable}`);
      this.electron.dialog.showErrorBox(
        "Service Controller 無法啟動",
        `找不到執行中的 Service Controller。\n原因：${unavailable}\n請透過 StockMonitor 捷徑或正式啟動器開啟程式。`
      );
      this.electron.app.quit();
      return { ok: false, backendReady: false };
    }
    this.shutdownController.markStartupCoordinatorStarted();
    this.electron.Menu.setApplicationMenu(null);
    // Menu removal alone is not a complete reload policy: Chromium can still
    // receive reload accelerators directly. Guard every current/future
    // webContents at the app boundary before the first BrowserWindow exists.
    installReloadInputGuard(this.electron.app);
    const previousShutdownHandoff = this.shutdownHandoff.load();
    if (previousShutdownHandoff) {
      this.startupMetrics.markTrace("PREVIOUS_SHUTDOWN_HANDOFF", {
        clean: Boolean(previousShutdownHandoff.clean),
        shutdown_elapsed_ms: previousShutdownHandoff.shutdown_elapsed_ms || null,
        daemon_instance_id: previousShutdownHandoff.daemon_instance_id || null,
      });
    }
    this.registerShellEvents();
    this.tray?.start();
    // The endpoints Health started the services with, before the first window asks for them: nothing is handed out
    // until Health confirms them (a window that loads before that is reloaded once it does).
    await this.apiEndpoints.refreshFromHealth(this.controllerClient, "startup");
    // From here Health announces any shutdown to this UI before it stops the services the windows will use.
    this.shutdownController.followHealth();

    const startupResult = await this.startupCoordinator.run({
      applyStartupTestDelay: this.applyStartupTestDelay,
      createWindow: () => this.createWindow(),
      onRendererReady: () => this.desktopWindows.applyAdaptiveUiScale(true),
      startPythonBackend: async () => {
        const step = await this.startupOutcomes.wait("backend", { timeoutMs: BACKEND_START_TIMEOUT_MS,
          onStorageMove: (move) => this.startupCoordinator.updateStep("fastapi_process", storageMoveText(move)) });
        if (step.status !== "ready" && step.status !== "skipped") {
          throw new Error(`${step.status === "timeout" ? "等待服務啟動逾時" : "服務啟動失敗"}：${step.detail}`);
        }
        this._lastBackendPid = step.services.realtime_api?.pid || this._lastBackendPid || null;
        // The addresses the services were really started with (they can differ from the resolver's view at launch,
        // e.g. while a network operation is being completed after a Health bootstrap restart).
        await this.apiEndpoints.refreshFromHealth(this.controllerClient, "startup");
        return { ok: true, pid: this._lastBackendPid };
      },
      getBackendPid: () => this._lastBackendPid,
      fetchBackendReadiness: () => this.fetchBackendJson("/api/diagnostics/readiness", BACKEND_READINESS_TIMEOUT_MS)
        .catch((error) => { throw new Error(errorReason(error, BACKEND_READINESS_TIMEOUT_MS)); }),
      ensureMarketDaemon: async () => {
        const started = await this._providerStarted("shioaji");
        this._lastDaemonPid = started.health.daemon_pid || this._lastDaemonPid || null;
        return started;
      },
      fetchBackendHeartbeat: (timeoutMs = 800) => this.fetchBackendJson("/api/diagnostics/heartbeat", timeoutMs),
      ensureMoomooDaemon: () => this._providerStarted("futu"),
      previousShutdownHandoff,
      markStartupTrace: this.startupMetrics.markTrace,
      markStartupMetric: this.startupMetrics.mark,
      // A reload after a provider master refresh: the catalog rebuilds itself when its source masters changed.
      loadProductCatalogIndex: () => this.productOperations.loadProductCatalogIndex(),
      reloadProductCatalogIndex: () => this.productOperations.loadProductCatalogIndex(),
      refreshFutuCatalog: this.productOperations.refreshFutuProductCatalog,
      runAutomatedStartupAcceptance: () => this.runAutomatedStartupAcceptance(),
      electronProcessStartedAt: this.startupMetrics.electronProcessStartedAt,
      onBackendReady: async () => {
        // Recovery-request handling is now entirely owned by
        // health/main.js's own recoveryConsumer,
        // started unconditionally at Controller startup -- Electron no
        // longer creates or gates one on backend readiness.
        const mainWindow = this.desktopWindows.getMainWindow();
        if (mainWindow && !mainWindow.isDestroyed()) mainWindow.webContents.send("backend-ready");
      },
      onBackendFailed: (reason) => this.handleBackendStartupFailure(reason),
    });
    return startupResult;
  }

  // The whole startup, for main.js to await inside fatal_startup.js: a failure here ends the process there (logged,
  // shown once, singleton released), never a dialog over a process left holding the lock without a window.
  bind() {
    return this.electron.app.whenReady().then(() => this.start());
  }
}

module.exports = { AppLifecycleController };
