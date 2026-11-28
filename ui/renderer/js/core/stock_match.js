// The one rule every product filter and search box in the App uses (使用者 11-28, docs/decisions.md).
//
// A typed text matches a product when its code starts with the text -- "30" finds 3008, not 2330 -- or its name
// holds the text anywhere. A Futu code is MARKET.SYMBOL (US.AAPL): its symbol is a code of its own, so "AAPL"
// finds it as well as "US.A". Case does not matter; an empty text matches everything.

const normalized = (value) => String(value ?? "").trim().toUpperCase();

/** Whether `row` ({code, name}) matches the typed `text`. */
export function matchesStock(row, text) {
  const needle = normalized(text);
  if (!needle) return true;
  const code = normalized(row?.code);
  if (code.startsWith(needle) || code.split(".").pop().startsWith(needle)) return true;
  return normalized(row?.name).includes(needle);
}
