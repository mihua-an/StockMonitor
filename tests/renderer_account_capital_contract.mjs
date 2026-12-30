// 設定 → 資金 keeps both ledgers' settings in the account domain's own routes (what 帳務中心 shows of them is
// renderer_account_pages_ui.cjs').
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const read = (path) => readFileSync(new URL(`../${path}`, import.meta.url), "utf8");
const settings = read("ui/renderer/js/pages/settings_capital.js");
assert.match(settings, /\/api\/actual-account\/capital/);
assert.match(settings, /\/api\/paper-wallet\/capital/);
// Each ledger's card follows its scope (service/account/capital.py ACTUAL_SCOPE / PAPER_SCOPE).
assert.match(settings, /id: "actual"[^}]*markets: \[TW, US\], fields: \[LIMIT\]/);
assert.match(settings, /id: "paper"[^}]*markets: \[TW\], fields: \[PRINCIPAL, LIMIT, FEE, ODD_LOT\]/);
console.log("renderer account capital contract passed");
