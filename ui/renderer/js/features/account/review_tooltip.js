// The words beside the mouse over 當沖's charts: the data-tip of the mark under it. A chart of dots
// (data-chart-nearest) reads the nearest dot, so a small mark needs no exact aim.
const REACH = 18;

function nearestDot(chart, event) {
  let best = null, least = REACH;
  for (const dot of chart.querySelectorAll("circle[data-tip]:not(.is-faded)")) {
    const box = dot.getBoundingClientRect(), away = Math.hypot(box.x + box.width / 2 - event.clientX, box.y + box.height / 2 - event.clientY);
    if (away < least) { least = away; best = dot; }
  }
  return best;
}

function markUnder(event) {
  const chart = event.target.closest("[data-chart-nearest]");
  return (chart && nearestDot(chart, event)) || event.target.closest("[data-tip]");
}

export function bindReviewTooltip(panel) {
  const box = document.createElement("div");
  box.className = "account-tip";
  box.setAttribute("role", "status");
  box.setAttribute("data-morph-keep", "");
  box.hidden = true;
  let lit = null;
  const show = (event) => {
    const mark = markUnder(event);
    if (mark !== lit) {
      lit?.classList.remove("is-hovered");
      mark?.classList.add("is-hovered");
      lit = mark;
      box.replaceChildren(...(mark?.dataset.tip.split("|") || []).map((line) => Object.assign(document.createElement("span"), { textContent: line })));
    }
    box.hidden = !mark;
    if (!mark) return;
    if (!box.isConnected) panel.append(box);
    const wide = box.offsetWidth, left = event.clientX + 16 + wide > window.innerWidth ? event.clientX - 16 - wide : event.clientX + 16;
    box.style.transform = `translate(${Math.max(4, left)}px, ${Math.min(event.clientY + 14, window.innerHeight - box.offsetHeight - 4)}px)`;
  };
  panel.addEventListener("pointermove", show);
  const hide = () => { lit?.classList.remove("is-hovered"); lit = null; box.hidden = true; };
  panel.addEventListener("pointerleave", hide);
  // A click beside a dot is a click on it, as the words said.
  panel.addEventListener("click", (event) => {
    hide();
    if (event.target.closest("[data-account-do]")) return;
    const chart = event.target.closest("[data-chart-nearest]");
    if (chart) nearestDot(chart, event)?.dispatchEvent(new MouseEvent("click", { bubbles: true }));
  });
}
