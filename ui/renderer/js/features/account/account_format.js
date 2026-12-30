// 帳務: which ledger and market the page shows, and how its figures read there (core/ledger_money.js with the page's market).
import { MISSING, moneyText, percentText, priceText } from "../../core/ledger_money.js";
import { signedValueClass } from "../../core/market_color_policy.js";
import { taipeiDateKey } from "../../market_data/taipei_time.js";
import { account } from "./account_state.js";

export { MISSING, minutesText, percentText, qtyText, ratioText } from "../../core/ledger_money.js";

export function isPaperWalletMode() {
  return account.mode === "paper";
}

// The markets the ledger shown trades (service/account/capital.py CapitalScope): the paper ledger is 台股 only.
export function ledgerMarkets() {
  return isPaperWalletMode() ? ["台股"] : ["台股", "美股"];
}

export function accountStorageKey(kind) {
  if (kind === "market") return isPaperWalletMode() ? "paperWalletMarket" : "actualAccountMarket";
  if (kind === "view") return isPaperWalletMode() ? "paperWalletView" : "actualAccountView";
  return kind;
}

export function accountApiPath(path) {
  const suffix = String(path || "");
  return `${isPaperWalletMode() ? "/api/paper-wallet" : "/api/actual-account"}${suffix}`;
}

// The account page's progress / result / error line under its header. It never blocks the page (a failed background
// sync is not a modal alert): an error stays until it is closed or replaced, any other message (progress, result) clears
// itself after NOTICE_CLEAR_MS. An error is also recorded.
const NOTICE_CLEAR_MS = 8000;
let noticeTimer = 0;

export function setMessage(text, isError = false) {
  if (isError) console.error(isPaperWalletMode() ? "[PAPER WALLET]" : "[ACTUAL ACCOUNT]", text);
  const notice = typeof document === "undefined" ? null : document.getElementById("actualAccountNotice");
  if (!notice) return;
  clearTimeout(noticeTimer);
  const close = notice.querySelector("[data-account-notice-close]");
  if (close) close.onclick = () => { clearTimeout(noticeTimer); notice.hidden = true; };
  notice.querySelector("[data-account-notice-text]").textContent = String(text || "");
  notice.classList.toggle("account-notice-error", Boolean(isError));
  notice.hidden = !text;
  if (text && !isError) noticeTimer = setTimeout(() => { notice.hidden = true; }, NOTICE_CLEAR_MS);
}

export const money = (value) => moneyText(value, account.market);
export const price = (value) => priceText(value, account.market);

/** A figure in its direction's colour (賺紅賠綠). */
export function profit(value) {
  return value === null || value === undefined ? MISSING : `<span class="${signedValueClass(value)}">${money(value)}</span>`;
}

/** An amount in a filled cell, where its text has no colour of its own: with its sign. */
export const signedMoney = (value, text = money) => `${value > 0 ? "+" : value < 0 ? "−" : ""}${text(Math.abs(value))}`;

/** A 0..1 return in its direction's colour. */
export function returnRate(value) {
  return value === null || value === undefined ? MISSING : `<span class="${signedValueClass(value)}">${percentText(value, 2)}</span>`;
}

/** Today on the ledger's market (the ledger's business date once its dashboard is read). */
export function ledgerToday() {
  return String(account.dashboard?.capital?.[account.market]?.today || taipeiDateKey(Date.now()));
}

/** A date without its year while it is this year's: "10-02", else "2025-10-02". */
export function dayText(day) {
  const text = String(day || "");
  return text.slice(0, 4) === ledgerToday().slice(0, 4) ? text.slice(5) : text;
}
