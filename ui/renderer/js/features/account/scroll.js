import { $ } from "../../core/utility.js";
import { createExpandMotion } from "../../core/expand_motion.js";

/**
 * The account page's scrolling around blocks that open under a row (a day, a pair, an order, a pair's replay): the
 * shared expand motion grows the block, and the block comes into view only when it does not fit, only as far as it
 * needs (core/reveal_scroll.js). What this page adds is the band its content scroll keeps clear at the top -- the
 * page's filter and the table's title row are sticky there -- and the replay panel's motion (one replay is open at a time).
 */
export function createAccountScrollController() {
  /** The band at the top of `scroller` that rows pass under, for a block inside `element`'s table. */
  function insetTop(scroller, element) {
    if (scroller !== $("actualAccountContentScroll")) return 0;
    const filter = element.closest("[data-account-view-panel]")?.querySelector(".account-filter");
    const titles = element.closest(".account-table.is-sticky")?.querySelector("thead");
    return Math.ceil((filter?.offsetHeight || 0) + (titles?.offsetHeight || 0));
  }

  /** `reveal` for createExpandMotion: from the row the block opened under (`rowFor(key)`) through the block. */
  function revealFrom(rowFor) {
    return (key, node) => {
      const row = rowFor(key);
      return row ? { first: row, last: node.closest("tr") || node, insetTop: (scroller) => insetTop(scroller, row) } : null;
    };
  }

  let replaySource = null;
  const replayMotion = createExpandMotion({
    find: () => document.querySelector("[data-pair-replay-panel]"),
    redraw: () => {},
    reveal: revealFrom(() => replaySource),
  });

  /** A pair replay was just drawn under `sourceSelector`'s element: open it with the motion and bring it into view. */
  function openReplay(sourceSelector) {
    replaySource = document.querySelector(sourceSelector);
    if (!replayMotion.start("replay", true)) return;
    replayMotion.play();
  }

  function cancel() {
    const scroll = $("actualAccountContentScroll");
    if (!scroll) return;
    // A scroll at the position it is at ends a smooth scroll still moving toward an outdated target.
    scroll.scrollTo({ top: scroll.scrollTop, behavior: "auto" });
  }

  return { revealFrom, openReplay, cancel };
}
