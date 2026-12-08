// An expandable record table: rows that open to a detail row under them (帳務 個股數據／每日明細／配對明細／委託紀錄,
// 模擬帳務's lists, 歷史回放's 交易明細). One owner for what every such table does the same way:
// - which records are open (optionally one at a time), opening and closing with the shared motion (expand_motion.js),
//   and an opening one brought into view (`revealFrom`, the page's scroll controller);
// - a record's row and its detail row, keyed for morphInto (`key` / `d:key`), so a redraw writes only what changed and
//   keeps the open rows, buttons and scroll position as they are;
// - a click on a record's row (not on a button in it) opening or closing it, bound once on the table body;
// - the table's scrollbar lane kept while nothing overflows (EXPANDABLE_TABLE_ATTRS, data-grid.css): opening a record
//   must not narrow the rows, or the reflowed detail can push the scrollbar on and off every frame.
// The page gives the cells, the detail content and what an open or close means to it (`onToggle`).

import { createExpandMotion } from "../expand_motion.js";
import { expandDetailRowHtml, recordExpandBody } from "../data_grid.js";
import { morphInto } from "../dom_morph.js";
import { escapeHtml } from "../utility.js";

/** The attributes of an expandable record table's wrapper (the element data_grid.js splits into a grid). */
export const EXPANDABLE_TABLE_ATTRS = 'data-expandable-records="1"';

/**
 * `root()`: the element holding the tables (or the element itself). `redraw()`: draws the tables again (it calls
 * `render` for each body). `single`: at most one record open. `onToggle(key, opening)`: the page's own reaction, before
 * the redraw. `revealFrom(rowFor)`: the page scroll controller's reveal for a record's row, or null.
 */
export function createExpandableRecords({ root, redraw, single = false, onToggle = null, revealFrom = null }) {
  const open = new Set();
  const scope = () => (typeof root === "function" ? root() : root);
  const rowOf = (key) => scope()?.querySelector(`tr[data-row-key="${CSS.escape(key)}"]`) || null;
  const motion = createExpandMotion({
    find: (key) => recordExpandBody(scope()?.querySelector(`tr[data-detail-key="${CSS.escape(key)}"]`)),
    redraw: () => redraw(),
    reveal: revealFrom ? revealFrom(rowOf) : null,
  });
  const bound = new WeakSet();

  /** Drawn open: open, or still closing. */
  const isOpen = (key) => open.has(key) || motion.closing(key);

  function close(key) {
    open.delete(key);
    onToggle?.(key, false);
  }

  /** Opens or closes `key` and draws again; null while it (or, one at a time, the open one) is still moving. */
  function toggle(key) {
    if (!key || motion.busy(key)) return null;
    const opening = !open.has(key);
    const others = single && opening ? [...open].filter((other) => other !== key) : [];
    if (others.some((other) => motion.busy(other))) return null;
    motion.start(key, opening);
    for (const other of others) { motion.start(other, false); close(other); }
    if (opening) { open.add(key); onToggle?.(key, true); } else close(key);
    redraw();
    return opening;
  }

  return {
    isOpen,
    toggle,
    /** Open these records without the motion (a page's first draw, e.g. the newest day). */
    openNow(keys) { for (const key of keys) open.add(key); },
    /** Close every record without the motion. */
    clear() { open.clear(); },
    has: (key) => open.has(key),
    /** A record's row: `cellsHtml` in a row marked open while it is drawn open. */
    rowHtml(key, cellsHtml, { rowClass = "record-expand-row", className = "", attrs = "" } = {}) {
      const k = escapeHtml(key);
      const classes = [rowClass, isOpen(key) ? "expanded" : "", className].filter(Boolean).join(" ");
      return `<tr class="${classes}" data-morph-key="${k}" data-row-key="${k}"${attrs ? ` ${attrs}` : ""}>${cellsHtml}</tr>`;
    },
    /** The detail row under a record, "" while it is closed. `content` is called only for an open record. */
    detailHtml(key, colspan, content, { className = "", attrs = "" } = {}) {
      if (!isOpen(key)) return "";
      const k = escapeHtml(key);
      return expandDetailRowHtml({ colspan, className, contentHtml: typeof content === "function" ? content() : content,
        attrs: `data-morph-key="d:${k}" data-detail-key="${k}"${attrs ? ` ${attrs}` : ""}` });
    },
    /**
     * Writes a table body (only what changed) and plays the motion of the records opening or closing. `prepare(body)`
     * runs in between, for a detail that lays itself out after it is written (a grid inside it), so the motion
     * measures the block at its final height.
     */
    render(body, html, prepare = null) {
      if (!body) return;
      morphInto(body, html);
      prepare?.(body);
      motion.play();
    },
    /**
     * A click on a record's row (not a button or link in it) opens or closes it; bound once per element. Answers the
     * unbinding, for an owner that is torn down while its element stays.
     */
    bind(element) {
      if (!element || bound.has(element)) return () => {};
      bound.add(element);
      const onClick = (event) => {
        if (event.target.closest("button, a, input, select, label")) return;
        const row = event.target.closest("tr[data-row-key]");
        if (row && element.contains(row)) toggle(row.dataset.rowKey);
      };
      element.addEventListener("click", onClick);
      return () => { element.removeEventListener("click", onClick); bound.delete(element); };
    },
  };
}
