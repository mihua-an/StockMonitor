// 帳務中心's sorted lists share one order (account_state.js): a missing value goes last in both directions (never sorted as
// 0), a real 0 is a value, equal rows keep the ledger's order; and a sort the user chose is kept under the names it was
// always stored by.
import assert from "node:assert/strict";

const stored = new Map([["sortKey", "win_rate"], ["sortDirection", "asc"]]);
globalThis.localStorage = { getItem: (key) => stored.get(key) ?? null, setItem: (key, value) => stored.set(key, String(value)), removeItem: (key) => stored.delete(key) };
globalThis.window ??= { addEventListener() {}, desktopAPI: {} };
globalThis.document ??= { getElementById: () => null, addEventListener() {}, querySelector: () => null };
const { createKeptSort, sortRows } = await import("../ui/renderer/js/features/account/account_state.js");

const rows = [{ id: "none", v: null }, { id: "zero", v: 0 }, { id: "one", v: 1 }, { id: "minus", v: -1 }, { id: "blank", v: "" }, { id: "one again", v: 1 }];
const order = (direction) => sortRows(rows, { columnId: "v", direction }, (row, id) => row[id]).map((row) => row.id);
assert.deepEqual(order("asc"), ["minus", "zero", "one", "one again", "none", "blank"], "ascending: missing values last");
assert.deepEqual(order("desc"), ["one", "one again", "zero", "minus", "none", "blank"], "descending: missing values still last");
assert.equal(rows[0].id, "none", "the ledger's own list is not reordered");
assert.deepEqual(sortRows([{ d: "2026-11-02" }, { d: "2026-11-10" }], { columnId: "d", direction: "desc" }, (row) => row.d).map((row) => row.d), ["2026-11-10", "2026-11-02"]);

const names = { key: "sortKey", direction: "sortDirection" }, first = { columnId: "total_profit", direction: "desc" };
const sort = createKeptSort(names, ["total_profit", "win_rate"], first);
assert.deepEqual(sort.get(), { columnId: "win_rate", direction: "asc" }, "the stored choice");
sort.toggle("total_profit");
assert.deepEqual([stored.get("sortKey"), stored.get("sortDirection")], ["total_profit", "desc"], "another title: largest first, and kept");
sort.toggle("total_profit");
assert.equal(sort.get().direction, "asc", "the same title: the other way round");
stored.set("sortKey", "a column of an older table");
assert.deepEqual(createKeptSort(names, ["total_profit", "win_rate"], first).get(), first, "a stored column the table does not have is the first choice");

const storedNames = [...stored.keys()], unkept = createKeptSort(null, ["total_profit", "win_rate"], first);
unkept.toggle("win_rate");
unkept.toggle("win_rate");
assert.deepEqual([unkept.get(), [...stored.keys()]], [{ columnId: "win_rate", direction: "asc" }, storedNames], "a sort without names toggles alike and stores nothing");
assert.deepEqual(createKeptSort(null, ["total_profit"], first).get(), first);

console.log("renderer account sort contract passed");
