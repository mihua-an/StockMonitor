"use strict";
// The web version opens its main interface once the business APIs serve and the product catalog was read, while Market
// Runtime still replays its WAL (which can run for hours) and so no provider has started. The provider rows settle
// behind the open App once Health says they serve.
const assert = require("node:assert/strict");
const { openWebGateway } = require("./support/web_gateway_harness.cjs");

const until = async (what, read, ms = 4000) => {
  const deadline = Date.now() + ms;
  for (;;) {
    const value = await read();
    if (value) return value;
    if (Date.now() > deadline) throw new Error(`not within ${ms} ms: ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 30));
  }
};

(async () => {
  const web = await openWebGateway({ backend: async (url) => {
    if (url.endsWith("/api/product-catalog/bootstrap")) {
      return { ok: true, status: 200, json: async () => ({ ok: true, items: [], status: { revision: 1 } }) };
    }
    if (url.endsWith("/api/product-catalog/events")) return new Promise(() => {});
    throw new Error(`unexpected request in this test: ${url}`);
  } });
  try {
    await web.confirmEndpoints();
    let replaying = true;
    let progress = 0;
    web.gateway.controllerClient.getStartupStatus = async () => ({
      attempt: { generation: 1, health_instance: "health-test" }, storage_move: null, progress_at: replaying ? (progress += 1) : null,
      services: {
        app_api: { status: "ready", pid: 1, attempt: 1 }, realtime_api: { status: "ready", pid: 2, attempt: 1 },
        market_runtime: replaying ? { status: "starting", attempt: 1, progress_at: progress } : { status: "ready", pid: 3, attempt: 1 },
        ...(replaying ? {} : { provider_shioaji: { status: "ready", pid: 4, attempt: 1 },
          provider_futu: { status: "failed", error: "OpenD is not running", attempt: 1 } }),
      },
    });
    const { desktopAPI } = web.openPage("index.html");
    let backendReady = 0;
    desktopAPI.onBackendReady(() => { backendReady += 1; });

    const row = (snapshot, id) => snapshot.steps.find((step) => step.id === id);
    const opened = await until("the page is ready while A replays", async () => {
      const snapshot = await desktopAPI.getStartupState();
      return snapshot.state === "BACKEND_READY" ? snapshot : null;
    });
    assert.equal(row(opened, "product_search_index").status, "done", "the catalog was read first");
    for (const id of ["shioaji_daemon", "live_ingress", "moomoo_daemon"]) {
      assert.ok(["running", "skipped"].includes(row(opened, id).status), `${id} goes on behind the open App (${row(opened, id).status})`);
    }

    replaying = false;
    const settled = await until("the provider rows settle once Health started them", async () => {
      const snapshot = await desktopAPI.getStartupState();
      return ["running", "pending"].includes(row(snapshot, "shioaji_daemon").status)
        || ["running", "pending"].includes(row(snapshot, "moomoo_daemon").status) ? null : snapshot;
    });
    assert.ok(["done", "skipped"].includes(row(settled, "shioaji_attach").status));
    assert.ok(["degraded", "skipped"].includes(row(settled, "moomoo_attach").status));
    assert.equal(settled.state, "BACKEND_READY", "a provider that failed does not take the page down");
    assert.equal(settled.startup_blocking_failure, false);
  } finally { await web.close(); }
  console.log("web gateway startup contract passed");
  process.exit(0);
})().catch((error) => { console.error(error); process.exit(1); });
