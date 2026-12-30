"use strict";
// 交易模擬's frame through the web gateway: shown inside the App's own pages only, without the desktopAPI shim every page gets.
const assert = require("node:assert/strict");
const { openWebGateway } = require("./support/web_gateway_harness.cjs");

(async () => {
  const pageFetch = globalThis.fetch, web = await openWebGateway({ backend: async (url) => { throw new Error(`unexpected request in this test: ${url}`); } });
  try {
    const read = async (name) => { const answer = await pageFetch(`${web.origin}/${name}`); return { status: answer.status, headers: answer.headers, html: await answer.text() }; };
    const frame = await read("simulator_frame.html"), page = await read("detached_view.html");
    assert.equal(frame.status, 200);
    assert.ok(!frame.html.includes("/web/desktop_api.js") && page.html.includes("/web/desktop_api.js"));
    assert.deepEqual([frame.headers.get("content-security-policy"), frame.headers.get("x-frame-options")], ["frame-ancestors 'self'", "SAMEORIGIN"]);
    assert.deepEqual([page.headers.get("content-security-policy"), page.headers.get("x-frame-options")], ["frame-ancestors 'none'", "DENY"]);
    const refused = await pageFetch(`${web.origin}/web/ipc/startup%3Aget-state`, { method: "POST", headers: { "content-type": "application/json", origin: web.origin, "x-stockmonitor-client": "0".repeat(32), "x-stockmonitor-page": "simulator_frame.html" }, body: "{}" });
    assert.equal(refused.status, 400, "it is no page of the IPC");
    console.log("web gateway simulator frame contract passed");
  } finally { await web.close(); }
})().catch((error) => { console.error(error); process.exit(1); });
