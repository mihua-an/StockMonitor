// The 買賣報價 of a stock an order panel is open on (模擬帳務's 下單 and 刪改, the 模擬下單 popover): followed for as long
// as the panel is open, whatever product the page selects meanwhile. The page's own 買賣報價 follows the selection, and
// so did the panels': selecting another stock left them showing the last book of theirs as if it were the present one.

/**
 * `follow(code, listener)` hands `listener` the stock's order book view now and on every change of it, at most once a
 * frame, and answers its stop. `viewSpec(code)`: the stock's view, without a trading date until the session authority
 * names one (`dateListeners` are told when it does). `build(code)`: the view as the 買賣報價 component reads it.
 * `keepBooks(codes)`: the stocks whose book is wanted beside the selected product's -- a stock on no product page has
 * one only while it is.
 */
export function createStockBooks({ gateway, viewSpec, dateListeners, build, keepBooks, frame = (fn) => requestAnimationFrame(fn), cancelFrame = (id) => cancelAnimationFrame(id) }) {
  const followed = new Set();
  const keep = () => keepBooks([...followed].map((entry) => entry.code));

  return {
    follow(stock, listener) {
      const entry = { code: String(stock || "").trim().toUpperCase() };
      let release = null, pending = 0, revision = 0;
      const deliver = () => { pending = 0; listener({ ...build(entry.code), presentationRevision: ++revision }); };
      const bind = () => {
        release?.();
        const spec = viewSpec(entry.code);
        release = spec.trading_date ? gateway.subscribe(spec, () => { pending ||= frame(deliver); }, { replayCached: false }) : null;
        deliver();
      };
      followed.add(entry);
      keep();
      dateListeners.add(bind);
      bind();
      return () => {
        if (!followed.delete(entry)) return;
        dateListeners.delete(bind);
        release?.();
        if (pending) cancelFrame(pending);
        keep();
      };
    },
  };
}
