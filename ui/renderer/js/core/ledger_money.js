// How a ledger figure reads: money, prices, quantities, rates and holding times as text, on every page that shows one
// (帳務中心, 手機卡片, 模擬帳務, the 下單 ticket, 歷史回放's trades). Pure -- the market is an argument, never page state. Every
// figure goes through numberOrNull, so a missing value (null, "", undefined, text) shows as MISSING, never as a fabricated 0.
import { numberOrNull } from "./numbers.js";
import { fractionFormatter } from "./utility.js";

/** What stands where there is no figure (decisions.md 筆數與缺值的寫法). */
export const MISSING = "--";
const digitsText = (amount, least, most = least) => fractionFormatter(least, most).format(amount);

/** An amount without its sign, whose colour says which way it went: whole dollars in 台股, two decimals in 美股. */
export function moneyText(value, market = "台股") {
  const amount = numberOrNull(value);
  return amount === null ? MISSING : digitsText(Math.abs(amount), market === "美股" ? 2 : 0);
}

/** A 台股 amount that can fall below zero with nothing else to say so (額度, 餘額, what an order comes to): with its minus. */
export function balanceText(value) {
  const amount = numberOrNull(value);
  // Rounded first: -0.4 is 0, not "-0".
  return amount === null ? MISSING : digitsText(Math.round(amount) || 0, 0);
}

/** A price as it was struck (decisions.md 價格與金額的位數): 台股 two decimals, 美股 two to four. */
export function priceText(value, market = "台股") {
  const amount = numberOrNull(value);
  return amount === null ? MISSING : digitsText(amount, 2, market === "美股" ? 4 : 2);
}

/** Shares or lots; a short's are below zero. */
export function qtyText(value) {
  const amount = numberOrNull(value);
  return amount === null ? MISSING : digitsText(amount, 0, 4);
}

/** A 0..1 fraction as a percentage, without its sign. */
export function percentText(value, digits = 1) {
  const amount = numberOrNull(value);
  return amount === null ? MISSING : `${digitsText(Math.abs(amount) * 100, digits)}%`;
}

export function ratioText(value) {
  const amount = numberOrNull(value);
  return amount === null ? MISSING : digitsText(Math.abs(amount), 2);
}

/** Minutes held: "45 分", "3 時 33 分"; with a fraction (the ledger has the seconds) "21 分 43 秒". */
export function minutesText(value) {
  const minutes = numberOrNull(value);
  if (minutes === null) return MISSING;
  const seconds = Number.isInteger(minutes) ? 0 : Math.round(minutes * 60) % 60;
  const whole = Math.floor((Math.round(minutes * 60) - seconds) / 60);
  const parts = [whole >= 60 && `${Math.floor(whole / 60)} 時`, (whole % 60 || !seconds || whole >= 60) && `${whole % 60} 分`, seconds && `${seconds} 秒`];
  return parts.filter(Boolean).join(" ");
}
