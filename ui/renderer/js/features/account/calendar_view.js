// 帳務中心's month calendar: each trading day with its realized profit, coloured by how much it was (首頁, 每日明細).
import { profit, signedMoney } from "./account_format.js";
import { act, dim, headHtml, heatOf, linkHtml } from "./page_markup.js";

const WEEKDAYS = ["一", "二", "三", "四", "五", "六", "日"];
const weekdayOf = (date) => (date.getUTCDay() + 6) % 7;

/** The month to show: the chosen one while the ledger has it, else the latest. */
export function shownMonth(months, chosen, today) {
  return months.some((month) => month.month === chosen) ? chosen : months.at(-1)?.month || today.slice(0, 7);
}

/** ◀ 2026 年 12 月 ▶ and the month's profit; the arrows go to the months next to it that traded. */
export function monthHeadHtml(months, month) {
  const at = months.findIndex((item) => item.month === month);
  const step = (label, target) => (target ? linkHtml(label, "month", target.month) : `<button class="account-link" type="button" disabled>${label}</button>`);
  const [year, number] = month.split("-");
  return headHtml(`${step("◀", months[at - 1])}　${year} 年 ${number} 月　${step("▶", at < 0 ? null : months[at + 1])}`, `<span>${profit(months[at]?.profit ?? null)}</span>`);
}

/**
 * The month's days, Monday to Friday; a weekend column only when that month traded on one (美股's nights end on a
 * Saturday in Taipei). A day's click is `name` with its date; `chosen` is marked.
 */
export function calendarHtml(days, month, name, chosen) {
  const byDate = new Map(days.filter((day) => day.date.startsWith(month)).map((day) => [day.date, day]));
  const most = Math.max(1, ...[...byDate.values()].map((day) => Math.abs(day.profit || 0)));
  const columns = Math.max(5, ...[...byDate.keys()].map((date) => weekdayOf(new Date(date)) + 1));
  const first = new Date(`${month}-01T00:00:00Z`);
  const cells = weekdayOf(first) < columns ? Array.from({ length: weekdayOf(first) }, () => "<i></i>") : [];
  for (const date = new Date(first); date.getUTCMonth() === first.getUTCMonth(); date.setUTCDate(date.getUTCDate() + 1)) {
    if (weekdayOf(date) >= columns) continue;
    const key = date.toISOString().slice(0, 10), day = byDate.get(key), heat = heatOf(day?.profit, most);
    const state = [heat.className, key === chosen ? "is-on" : ""].filter(Boolean).join(" ");
    const text = !day ? "" : day.profit === null ? dim(`${day.trade_count}+`) : signedMoney(day.profit);
    cells.push(`<button type="button" ${act(name, key)}${day ? "" : " disabled"}${state ? ` class="${state}"` : ""}${heat.style}>${date.getUTCDate()}<b>${text}</b></button>`);
  }
  return `<div class="account-calendar" style="--account-calendar-columns:${columns}">${WEEKDAYS.slice(0, columns).map((label) => `<span>${label}</span>`).join("")}${cells.join("")}</div>`;
}
