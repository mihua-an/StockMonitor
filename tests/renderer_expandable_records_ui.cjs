// The expandable record table (core/components/expandable_records.js) in a real Chromium (run with Electron) on 帳務中心's own
// page: a redraw keeps the record's row element (morphInto, not innerHTML); opening one changes no column; a click on a
// button in the detail does not close the record; one opens at a time; and a replay's panel keeps what its session drew.
// Statically: each expandable table of the renderer is drawn by the component, none keeps its own expand motion or open set.
const fs = require("node:fs");
const path = require("node:path");
const { runAccountPageTest } = require("./support/account_page.cjs");

// The opened row's colour is the shared component's on every page: 帳務中心's own stylesheet sets none.
if (/\.expanded[^{]*\{/.test(fs.readFileSync(path.join(__dirname, "..", "ui", "renderer", "styles", "pages", "account.css"), "utf8").replace(/:not\(\.expanded\)/g, ""))) throw new Error("account.css styles an opened row");
const DRAWN_WITH = { "features/account/daily_view.js": "createPageRecords(", "features/account/pairs_view.js": "createPageRecords(", "features/account/paper_order_history_view.js": "createPageRecords(",
  "features/account/review_trade.js": "createPageRecords(", "features/account/account_state.js": "createExpandableRecords(",
  "features/realtime/components/paper_ledger_component.js": "createExpandableRecords(", "core/components/trade_details_component.js": "createExpandableRecords(" };
for (const [file, maker] of Object.entries(DRAWN_WITH)) {
  const source = fs.readFileSync(path.join(__dirname, "..", "ui", "renderer", "js", file), "utf8");
  if (!source.includes(maker)) throw new Error(`${file} does not draw its records with the shared component`);
  if (/createExpandMotion\(|expandDetailRowHtml\(/.test(source)) throw new Error(`${file} keeps its own expand motion or detail row`);
}

runAccountPageTest("expandable records ui contract", async ({ base, wait, fail, same, text, panel, rows, open, show, act, click }) => {
  await open();
  await show("daily");
  await act("mode", "table");
  const columns = () => [...rows()[1].cells].map((cell) => Math.round(cell.getBoundingClientRect().width));
  const row = rows()[1], closed = columns();
  await click(row);
  await wait(500);
  same("opening a day moves no column", columns(), closed);
  if (rows()[1] !== row || !row.classList.contains("expanded")) fail("the redraw replaced the day's row (innerHTML, not morphInto)");
  await click(rows()[2]);
  await wait(500);
  same("one day open at a time", rows().filter((item) => item.classList.contains("expanded")).map((item) => text(item.cells[0])), ["10-15"]);

  await show("pairs");
  await click(rows()[1]);
  await wait(500);
  await click('tr[data-row-detail] [data-account-do="replay"]', panel());
  if (!rows()[1].classList.contains("expanded") || !panel().querySelector("[data-pair-replay-panel]")) fail("a button in the detail closed the pair");

  // A replay panel is filled by its session: a redraw keeps it (dom_morph.js data-morph-own); another pair's is a new element.
  const { morphInto } = await import(`${base}js/core/dom_morph.js`);
  const { replayPanelHtml } = await import(`${base}js/features/account/pair_replay_view.js`);
  const box = document.createElement("div");
  document.body.appendChild(box);
  const markup = (id, label) => `<p>${label}</p>${replayPanelHtml({ id })}`;
  morphInto(box, markup(7, "a"));
  const replay = box.querySelector("[data-pair-replay-panel]");
  replay.querySelector("[data-replay-tape]").innerHTML = "<span class=drawn>session</span>";
  morphInto(box, markup(7, "b"));
  if (box.querySelector("[data-pair-replay-panel]") !== replay || !replay.querySelector(".drawn")) fail("a redraw wiped the replay panel its session drew");
  morphInto(box, markup(8, "b"));
  if (box.querySelector("[data-pair-replay-panel]") === replay) fail("another pair's replay reused the old panel");
}, { width: 1300, height: 700, motion: true });
