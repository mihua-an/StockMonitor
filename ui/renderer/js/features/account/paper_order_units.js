// What a 模擬下單 order is counted and coloured in, wherever one is shown or placed.
import { numberOrNull } from "../../core/numbers.js";

/** Shares in one 張 (a board lot). */
export const PAPER_LOT_SHARES = 1000;

/** 買進 in the up colour, 賣出 in the down colour. */
export function paperSideClass(side) {
  return side === "買進" ? "price-up" : "price-down";
}

/** An order's shares counted in its own unit: 張 for a board-lot order, 股 for 零股 ("odd"); null when missing. */
export function paperOrderUnitCount(lot, shares) {
  const amount = numberOrNull(shares);
  return amount === null || lot === "odd" ? amount : amount / PAPER_LOT_SHARES;
}
