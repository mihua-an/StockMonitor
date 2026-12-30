// A versioned settings write (core/settings_write.js): one request shape, the failure recorded once, one wording for a
// conflict and a refusal, and a failed request answered instead of thrown.
import assert from "node:assert/strict";
import { rendererNetworkManifest } from "./support/renderer_network_manifest.mjs";

globalThis.localStorage = { getItem: () => null, setItem() {} };
globalThis.window = {
  desktopAPI: { networkManifest: rendererNetworkManifest(), sourceSettings: { enabled_sources: ["shioaji", "futu"], sources: {} } },
  dispatchEvent() {},
};
globalThis.CustomEvent = class { constructor(type, options) { this.type = type; this.detail = options?.detail; } };
console.warn = () => {};

const { describeSettingsProblems, saveVersionedSetting } = await import("../ui/renderer/js/core/settings_write.js");

let reply = null;
const sent = [];
globalThis.fetch = async (_url, options = {}) => {
  sent.push(JSON.parse(options.body));
  if (reply instanceof Error) throw reply;
  return { ok: reply.status === 200, status: reply.status, json: async () => reply.body };
};

const records = [];
const save = (label = "") => saveVersionedSetting({ path: "/api/config/x", expectedRevision: undefined, values: { a: 1 }, label,
  recordFailure: (...args) => records.push(args) });

reply = { status: 200, body: { ok: true, revision: { revision: 7 } } };
const saved = await save();
assert.deepEqual(sent.at(-1), { expected_revision: null, values: { a: 1 }, summary: "settings page" });
assert.equal(saved.ok, true);
assert.equal(saved.result.revision.revision, 7);
assert.equal(records.length, 0, "a save that went through records nothing");

reply = { status: 409, body: { ok: false, error: "REVISION_CONFLICT" } };
const conflict = await save("保存天數");
assert.equal(conflict.ok, false);
assert.equal(conflict.conflict, true);
assert.equal(conflict.text, "保存天數保存衝突：其他視窗已保存新版本，已重新載入，請確認後再保存");
assert.deepEqual(records.at(-1), ["saving", "PUT /api/config/x", reply.body]);

reply = { status: 422, body: { ok: false, error: "INVALID", problems: [{ code: "PORT_IN_USE", service_id: "health" }, { message: "太大" }] } };
const refused = await save();
assert.equal(refused.conflict, false);
assert.equal(refused.text, "保存失敗：PORT_IN_USE (health)；太大");

reply = { status: 422, body: { ok: false, error: "INVALID" } };
assert.equal((await save()).text, "保存失敗：INVALID", "without problems: the error code");

reply = new Error("connection refused");
const failed = await save();
assert.equal(failed.ok, false);
assert.equal(failed.conflict, false);
assert.match(failed.text, /^保存失敗：.*connection refused/);
assert.equal(records.at(-1)[2], reply, "a failed request is recorded with its error");

assert.equal(describeSettingsProblems(null), "");

// --- one section of a settings page (createVersionedSection), through 設定 → 大單 ------------------------------------
const nodes = {};
const fakeNode = () => ({ textContent: "", hidden: false, disabled: false, dataset: {}, listeners: {}, options: [], children: [], value: "",
  classList: { add() {}, remove() {}, toggle() {}, contains: () => false }, querySelectorAll: () => [], querySelector: () => null,
  setAttribute() {}, removeAttribute() {}, append() {}, replaceChildren(...children) { this.children = children; },
  addEventListener(name, listener) { this.listeners[name] = listener; } });
nodes.sectionSave = fakeNode(); nodes.sectionNote = fakeNode();
globalThis.document = { getElementById: (id) => nodes[id] || null, querySelector: () => null, querySelectorAll: () => [], createElement: fakeNode,
  body: fakeNode(), addEventListener() {} };
const { createVersionedSection } = await import("../ui/renderer/js/core/settings_write.js");
const settle = () => new Promise((resolve) => { setTimeout(resolve, 20); });
let drawn = 0, busy = [];
const section = createVersionedSection({ path: "/api/config/x", name: "x", label: "門檻", button: "sectionSave", message: "sectionNote", savedText: "已儲存",
  values: () => ({ a: 2 }), render: () => { drawn += 1; }, update: () => { busy.push(section.saving); },
  problem: () => (section.config.latest.values.a === 0 ? "不是曲線" : "") });
const requests = [];
let answers = [];
globalThis.fetch = async (_url, options = {}) => {
  requests.push([options.method, options.body ? JSON.parse(options.body) : null]);
  const body = answers.shift();
  return { ok: body.ok, status: body.ok ? 200 : 409, json: async () => body };
};
const read = (a, latest) => ({ ok: true, latest: { values: { a } }, pointer: { latest } });
answers = [read(0, 4)];
section.open(); await settle();
assert.deepEqual([drawn, nodes.sectionNote.textContent], [1, "不是曲線"], "what is wrong with the answer is said");
answers = [{ ok: false, error: "REVISION_CONFLICT" }, read(1, 5)];
nodes.sectionSave.listeners.click(); nodes.sectionSave.listeners.click(); await settle();
assert.deepEqual(requests.map(([method, body]) => [method, body?.expected_revision ?? null]), [["GET", null], ["PUT", 4], ["GET", null]],
  "one save for two clicks, over the revision read, then read again");
assert.match(nodes.sectionNote.textContent, /^門檻保存衝突/);
assert.equal(busy[0], true);
assert.equal(busy.at(-1), false, "儲存 is drawn again when the save has ended");
answers = [read(1, 6)];
section.open(); section.close(); await settle();
assert.deepEqual([drawn, section.config.pointer.latest], [2, 5], "a page left meanwhile is not written");

const { draftFromRule, previewRows, taiwanRule, valuesWithDraft } = await import("../ui/renderer/js/pages/settings_large_order.js");
assert.equal(previewRows({ points: [{ price: NaN, lots: NaN }], member: 0.5 }, [100])[0].text, "--", "no curve yet: a missing value");
// The attack settings are a rule's own three, or settings_api's defaults for a rule that has none: none is kept here.
const attackKeys = ["episode_gap_ms", "episode_max_ms", "member_min_fraction"];
const attackIn = (rule) => attackKeys.map((key) => rule[key]);
const defaults = { episode_gap_ms: 1200, episode_max_ms: 2500, member_min_fraction: 0.4 };
const stockRule = { rule_id: "tw", match: { source: "shioaji", market: "STK" }, threshold_type: "volume", threshold: 100 };
const withAttack = { ...stockRule, episode_gap_ms: 900, episode_max_ms: 1800, member_min_fraction: 0.2 };
const savedAs = (rule, member) => attackIn(taiwanRule(valuesWithDraft({ rules: rule ? [rule] : [] },
  { points: [{ price: 10, lots: 50 }, { price: 50, lots: 15 }], member }, defaults)));
assert.equal(draftFromRule(withAttack, defaults).member, 0.2);
assert.equal(draftFromRule(stockRule, defaults).member, 0.4);
assert.deepEqual(savedAs(withAttack, 0.3), [900, 1800, 0.3], "the rule's own, with the share the page edits");
assert.deepEqual(savedAs(stockRule, 0.4), [1200, 2500, 0.4], "a rule without them gets settings_api's");
assert.deepEqual(savedAs(null, 0.4), [1200, 2500, 0.4], "and so does a rule the page adds");
assert.ok(Number.isNaN(draftFromRule(null, {}).member), "nothing read: no share is made up");
console.log("renderer settings write contract passed");
