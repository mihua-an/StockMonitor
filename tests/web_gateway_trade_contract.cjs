"use strict";
// A new trade from the web version: what the browser shim sends passes the same channel schema as the desktop's
// preload.js, reaches the shared trade form with the business API's address, and an answer that is not the form's
// confirmation page is kept in the gateway run's log folder. Google and the APIs are the test's own answers: no form
// is ever sent.
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { CHANNELS } = require("../ui/main/ipc_contract.js");
const { savedFormConfig } = require("./support/trade_form_settings.cjs");
const { openWebGateway } = require("./support/web_gateway_harness.cjs");

const trade = { trade_date: "2026-11-16", market: "台股", action: "買進", code: "2330", trade_info: "1@100", trade_time: "" };
const FORM = "https://docs.google.com/forms/d/e/SAVED/viewform";
const RESPONSE = "https://docs.google.com/forms/d/e/SAVED/formResponse";

(async () => {
  let answerPage = '<div class="freebirdFormviewerViewResponseConfirmationMessage">ok</div>';
  const calls = [];
  const web = await openWebGateway({ backend: async (url, options) => {
    calls.push({ url, body: options?.body });
    if (url === "http://127.0.0.1:18001/api/actual-account/config") {
      const text = JSON.stringify(savedFormConfig(FORM));
      return { ok: true, status: 200, url, text: async () => text };
    }
    if (url === RESPONSE) return { ok: true, status: 200, url, text: async () => answerPage };
    throw new Error(`unexpected request in this test: ${url}`);
  } });
  try {
    await web.confirmEndpoints();
    const { desktopAPI, requests } = web.openPage("trade_window.html");

    const answer = await desktopAPI.submitGoogleFormTrade(trade);
    assert.equal(requests.length, 1);
    assert.equal(CHANNELS["google-form:submit-trade"].schema(requests[0].payload), true, "the web payload passes the shared schema");
    assert.deepEqual(requests[0].payload, { trade });
    assert.deepEqual(answer, { ok: true, status: 200 });
    assert.deepEqual(calls.map((call) => call.url), ["http://127.0.0.1:18001/api/actual-account/config", RESPONSE]);
    assert.equal(new URLSearchParams(calls[1].body).get("entry.3"), "2330");

    // The form page again (a refused field): the outcome is uncertain and the page is kept for reading.
    answerPage = "<html><title>form again</title></html>";
    const uncertain = await desktopAPI.submitGoogleFormTrade(trade);
    assert.deepEqual([uncertain.ok, uncertain.uncertain, uncertain.reason], [false, true, "NOT_CONFIRMED"]);
    const runs = fs.readdirSync(path.join(web.varRoot, "logs"));
    assert.equal(runs.length, 1, "the gateway run's own log folder");
    const kept = fs.readdirSync(path.join(web.varRoot, "logs", runs[0])).filter((name) => name.startsWith("google-form-unconfirmed-"));
    assert.equal(kept.length, 1);
    assert.equal(fs.readFileSync(path.join(web.varRoot, "logs", runs[0], kept[0]), "utf8"), answerPage);
  } finally { await web.close(); }
  console.log("web gateway trade contract passed");
})().catch((error) => { console.error(error); process.exit(1); });
