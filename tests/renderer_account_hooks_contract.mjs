// 帳務中心's hooks for its page modules fail loudly until the page installs them: a saved trade whose page never refreshes,
// or an answer that is never drawn, must be an error, not a silent no-op.
import assert from "node:assert/strict";

globalThis.localStorage ??= { getItem: () => null, setItem() {}, removeItem() {} };
globalThis.window ??= { addEventListener() {}, desktopAPI: {} };
globalThis.document ??= { getElementById: () => null, addEventListener() {}, querySelector: () => null };

const { accountHooks, installAccountPageHooks } = await import("../ui/renderer/js/features/account/account_state.js");
await assert.rejects(() => accountHooks.refreshAfterChange(), /not installed/);
assert.throws(() => accountHooks.redraw(), /not installed/);
assert.throws(() => accountHooks.show("home"), /not installed/);
const calls = [];
const hooks = { refreshAfterChange: async () => { calls.push("refresh"); }, redraw: () => calls.push("redraw"), show: (view) => calls.push(view) };
for (const name of Object.keys(hooks)) assert.throws(() => installAccountPageHooks({ ...hooks, [name]: undefined }), TypeError, name);
installAccountPageHooks(hooks);
await accountHooks.refreshAfterChange();
accountHooks.redraw();
accountHooks.show("pairs");
assert.deepEqual(calls, ["refresh", "redraw", "pairs"]);

console.log("renderer account hooks contract passed");
