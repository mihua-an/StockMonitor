// 帳務中心 → 模擬帳務 → 委託紀錄 in a real Chromium (run with Electron), on a fake app_api and a fake paper-orders stream.
// Checked: it asks for the last year; the counts and totals are app_api's, and so are the state, 類型 and stock filters
// (they are in the question); a row opens on its 經過 and fills and stays open through a re-read; a new orders revision
// reads again, an unchanged one does not; leaving the page ends the stream.
const { runAccountPageTest } = require("./support/account_page.cjs");

runAccountPageTest("paper order history ui contract", async ({ custom, reads, wait, fail, same, text, panel, rows, cells, until, open, show, act, type, click }) => {
  const order = (id, day, extra) => ({ order_id: id, trading_date: day, created_at: "09:30:00", code: "2330", name: "台積電", side: "買進", lot: "whole",
    price_type: "limit", price: 1040, tif: "ROD", qty: 3000, filled: 1000, unfilled: 2000, avg_price: 1040, state: "working", state_label: "部分成交",
    reason: "", price_changes: [], final: false, kind: "現股",
    fills: [{ fill_id: `${id}-F1`, qty: 1000, price: 1040, reason: "排隊輪到", time: "09:31:05" }],
    steps: [{ time: "09:30:00.000", text: "委託 3 張 @1040 ROD" }, { time: "09:30:00.150", text: "進入撮合" }], ...extra });
  let orders = [order("PO-1", "2026-10-17"),
    order("PO-3", "2026-10-16", { code: "2603", name: "長榮", price: null, qty: 1000, filled: 0, avg_price: null, state: "expired", state_label: "已失效", reason: "收盤未成交", final: true, fills: [], steps: [{ time: "13:31:00.000", text: "已失效：收盤未成交" }] }),
    order("PO-2", "2026-10-16", { code: "2317", name: "鴻海", side: "賣出", price: 212.5, qty: 2000, filled: 2000, state: "filled", state_label: "全部成交", final: true, kind: "當沖" })];
  // Deliberately not what the rows add up to: the page shows the answer's own counts and totals.
  custom["/orders/history"] = () => ({ ok: true, orders, counts: { all: 91, working: 1, filled: 2, partial: 3, cancelled: 4, expired: 5, rejected: 6 },
    totals: { count: 77, filled_count: 55, qty: 6000, filled_qty: 3000, filled_amount: 1465000 }, revision: 1 });
  let revision = 1, stream = null, streams = 0, ended = 0;
  custom["/orders"] = () => ({ ok: true, orders: [], trading_date: "2026-10-17", matcher: {}, revision });
  custom["/orders/events"] = (_url, { signal }) => {
    streams += 1;
    signal.addEventListener("abort", () => { ended += 1; });
    return new Response(new ReadableStream({ start(controller) { stream = controller; } }), { status: 200, headers: { "Content-Type": "text/event-stream" } });
  };
  const push = (next) => { revision = next; stream.enqueue(new TextEncoder().encode(`event: orders.changed\ndata: {"revision": ${next}}\n\n`)); };
  const asked = () => reads.filter((read) => read.startsWith("/api/paper-wallet/orders/history?"));

  await open("paper");
  await show("orders");
  await until(() => stream && rows().length === 3, "the orders are listed");
  const range = new URLSearchParams(asked()[0].split("?")[1]);
  same("a year of days", (Date.parse(range.get("end")) - Date.parse(range.get("start"))) / 86_400_000, 364);
  same("the rows", rows().map((row) => cells(row).slice(2, 7)), [["2330台積電", "買進", "現股", "1,040.00", "1,000／3,000"], ["2603長榮", "買進", "現股", "市價", "0／1,000"], ["2317鴻海", "賣出", "當沖", "212.50", "2,000／2,000"]]);
  same("a title per cell", panel().querySelectorAll("thead th").length, rows()[0].cells.length);
  same("app_api's totals", [...panel().querySelectorAll(".account-figures b")].map(text), ["77", "55", "6,000", "3,000", "1,465,000"]);
  same("app_api's counts", [...panel().querySelectorAll('[data-account-do="state"]')].map(text), ["全部 91", "委託中 1", "全部成交 2", "部分成交 3", "已取消 4", "已失效 5", "拒絕 6"]);

  await click(rows()[0]);
  const detail = () => panel().querySelector("tr[data-row-detail]");
  if (!text(detail()).includes("進入撮合") || !text(detail()).includes("成交 1,000 股 @ 1,040.00")) fail(`the opened row shows its 經過 and fills: ${text(detail())}`);
  const kept = rows()[0], before = asked().length;
  orders = orders.map((item) => (item.order_id === "PO-1" ? { ...item, steps: [...item.steps, { time: "09:40:00.000", text: "送出刪單" }] } : item));
  push(2);
  await until(() => detail() && text(detail()).includes("送出刪單"), "a new revision reads again, the row still open");
  if (rows()[0] !== kept) fail("the re-read keeps the row");
  same("read once for the revision", asked().length, before + 1);
  push(2);
  await wait(60);
  same("an unchanged revision reads nothing", asked().length, before + 1);

  await act("state", "expired");
  same("the state is app_api's to filter", new URLSearchParams(asked().at(-1).split("?")[1]).get("state"), "expired");
  await act("kind", "零股");
  await type("query", "23");
  const last = new URLSearchParams(asked().at(-1).split("?")[1]);
  same("and so are 類型 and the stock", [last.get("kind"), last.get("query")], ["零股", "23"]);

  await show("pairs");
  await until(() => ended === 1, "leaving the page ends the stream");
  same("one stream", streams, 1);
});
