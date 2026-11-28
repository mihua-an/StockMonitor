// Every product filter and search box matches by one rule, core/stock_match.js (docs/decisions.md, A-1127-28):
// the code from its start ("30" finds 3008, not 2330), the name anywhere.
import assert from "node:assert/strict";
import fs from "node:fs";
import { matchesStock } from "../ui/renderer/js/core/stock_match.js";

const tsmc = { code: "2330", name: "台積電" };
const largan = { code: "3008", name: "大立光" };
assert.equal(matchesStock(largan, "30"), true, "the code from its start");
assert.equal(matchesStock(tsmc, "30"), false, "not the middle of a code");
assert.equal(matchesStock(tsmc, "積電"), true, "the name anywhere");
assert.equal(matchesStock(tsmc, " 2330 "), true, "spaces around the text do not count");
assert.equal(matchesStock(tsmc, ""), true, "an empty text matches everything");
assert.equal(matchesStock({ code: "US.AAPL", name: "Apple" }, "aap"), true, "a Futu symbol from its start, any case");
assert.equal(matchesStock({ code: "US.AAPL", name: "Apple" }, "us.a"), true, "a full Futu code from its start");
assert.equal(matchesStock({ code: "US.AAPL", name: "Apple" }, "APL"), false, "not the middle of a Futu symbol");
assert.equal(matchesStock({ code: "US.AAPL", name: "Apple" }, "PPL"), true, "a Futu name anywhere");

// Each filter calls the shared rule and keeps no code/name comparison of its own.
const users = [
  "js/features/account/paper_order_history_view.js",
  "js/features/history/trade_list.js",
  "js/pages/history.js",
  "js/pages/settings_subscriptions.js",
  "js/features/workspace/workspace_product_dock.js",
  "js/features/realtime/components/futu/search_provider_logic.js",
];
const own = /code[^;\n]{0,30}\.(includes|startsWith)\((q|query|needle|term|filter|text)\b/;
for (const path of users) {
  const source = fs.readFileSync(new URL(`../ui/renderer/${path}`, import.meta.url), "utf8");
  assert.match(source, /import \{ matchesStock \} from "[./]+core\/stock_match\.js"/, `${path} imports the shared rule`);
  assert.ok(!own.test(source), `${path} compares no code of its own`);
  assert.ok(!/function matchesStock/.test(source), `${path} defines no matchesStock of its own`);
}

console.log("renderer stock match contract passed");
