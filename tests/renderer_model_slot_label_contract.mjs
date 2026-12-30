// A model slot's name is "N 分向上波動" / "N 分向下波動" (a space before 分) and only core/model_predictions.js slotLabel()
// writes it (docs/decisions.md, A-1127-26, user 12-24): 資料中心, 模型中心 and the event-feed columns all ask it.
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { slotLabel } from "../ui/renderer/js/core/model_predictions.js";
import { EVENT_FEED_COLUMNS } from "../ui/renderer/js/core/column_schemas.js";

assert.equal(slotLabel("3m_up"), "3 分向上波動");
assert.equal(slotLabel("15m_down"), "15 分向下波動");
assert.equal(slotLabel("other"), "other", "a key of another shape is shown as it is");
assert.equal(slotLabel(null), "");
assert.deepEqual(EVENT_FEED_COLUMNS.filter((c) => c.slot).map((c) => c.title), ["3 分向上波動", "3 分向下波動", "5 分向上波動", "5 分向下波動"]);

const root = fileURLToPath(new URL("../ui/renderer/", import.meta.url));
const read = (file) => fs.readFileSync(path.join(root, file), "utf8");
for (const file of ["js/features/data_center/days_view.js", "js/pages/training/model_center_view.js", "js/core/column_schemas.js"]) {
  assert.match(read(file), /import \{ slotLabel(?:, SWING_NAME)? \} from "[./]+(core\/)?model_predictions\.js"/, `${file} asks slotLabel`);
}

// No other renderer module writes a slot name itself: no 分上漲／分下跌／分向上波動／分向下波動 literal or template outside comments.
const walk = (dir) => fs.readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
  const full = path.join(dir, entry.name);
  return entry.isDirectory() ? walk(full) : entry.name.endsWith(".js") ? [full] : [];
});
for (const file of walk(path.join(root, "js"))) {
  if (file.endsWith(path.join("core", "model_predictions.js"))) continue;
  const code = fs.readFileSync(file, "utf8").replace(/\/\*[\s\S]*?\*\//g, "").replace(/^\s*\/\/.*$/gm, "").replace(/\s\/\/.*$/gm, "");
  assert.ok(!/分\s*(上漲|下跌|向[上下]波動)|分\$\{/.test(code), `${path.relative(root, file)} writes a slot name of its own`);
}

console.log("renderer model slot label contract passed");
