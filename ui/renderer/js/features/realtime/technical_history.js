// 技術分析's earlier days of the product on screen: the pages history_api has answered so far, and the candles of a
// timeframe built from them. A page is asked for when the chart comes near its oldest bar; a day this machine does not
// hold is simply not there. A minute timeframe reaches back as far as its own retention (`horizons`) and no further.
import { historyDayBars, markDayStart, periodBars, timeframeResolution } from "./technical_series.js";

// The largest pages history_api answers (technical_history.py MINUTE_MAX_DAYS, DAY_MAX_BARS): what a download wrote is
// read back with them.
const MINUTE_READ_DAYS = 20;
const DAY_READ_BARS = 1000;
const byDate = (a, b) => a.trading_date.localeCompare(b.trading_date);
/** `held` and the rows just read, oldest first, one per date: the store's row replaces a held one. */
const join = (held, read) => [...new Map([...held, ...read].map((row) => [row.trading_date, row])).values()].sort(byDate);
const emptyLane = () => ({ before: "", done: false, failed: false, loading: false });

export class TechnicalHistory {
  /** `load({ code, resolution, before })` answers one page. */
  constructor(load) {
    this.load = load;
    this.reset("", "");
  }

  /** The product and session the chart shows: pages of any other are forgotten, and an answer still on its way dropped. */
  reset(code, date) {
    this.code = code; this.date = date;
    this.generation = (this.generation || 0) + 1;
    this.version = (this.version || 0) + 1;
    this.lanes = { minute: emptyLane(), day: emptyLane() };
    this.days = [];         // minute pages, oldest day first, each with the timeframes it holds (`frames`)
    this.daily = [];        // daily bars, oldest first
    this.horizons = {};     // minute timeframe -> the oldest date its retention keeps
    this.built = new Map(); // timeframe -> candles of the pages held
  }

  /** A day the live view showed to its end, kept until a page brings the stored one. */
  hold({ trading_date, frames, daily }) {
    this.days = join(this.days, [{ trading_date, frames }]);
    if (daily) this.daily = join(this.daily, [daily]);
    this.#changed();
  }

  #changed() {
    this.built.clear();
    this.version += 1;
  }

  /** Asks for the next older page of what `timeframe` reads, once at a time. True when a page added something. */
  async loadOlder(timeframe) {
    const resolution = timeframeResolution(timeframe);
    const lane = this.lanes[resolution];
    if (!this.load || !this.code || !this.date || lane.loading || lane.done || lane.failed) return false;
    const generation = this.generation;
    lane.loading = true;
    let page;
    try {
      page = await this.load({ code: this.code, resolution, before: lane.before || this.date });
    } catch (error) {
      lane.failed = true; lane.loading = false;
      console.warn(`[technical analysis: reading the ${resolution} history of ${this.code}] failed`, error);
      return false;
    }
    // A download read back meanwhile replaced the lane: this page was read before it, and is asked for again.
    if (generation !== this.generation || lane !== this.lanes[resolution]) return false;
    lane.loading = false;
    lane.before = page?.next_before || "";
    lane.done = !lane.before;
    if (page?.horizons) this.horizons = page.horizons;
    const added = resolution === "minute" ? (page?.days || []) : (page?.bars || []);
    if (!added.length) return false;
    if (resolution === "minute") this.days = join(this.days, added);
    else this.daily = join(this.daily, added);
    this.#changed();
    return true;
  }

  /** Whether every local page of what `timeframe` reads has been read. */
  localExhausted(timeframe) { return this.lanes[timeframeResolution(timeframe)].done; }

  /** The oldest date `timeframe` shows: the session date when no earlier one is held. */
  oldestDate(timeframe) {
    if (timeframeResolution(timeframe) === "day") return this.daily[0]?.trading_date || this.date;
    return this.#showable(timeframe)[0]?.trading_date || this.date;
  }

  /** Whether a minute timeframe has come to the end of its own retention at `date`: daily bars have none. */
  reachedHorizon(timeframe, date) {
    const horizon = timeframeResolution(timeframe) === "minute" ? this.horizons[timeframe] : "";
    return Boolean(horizon) && date <= horizon;
  }

  // The held days a minute timeframe can show: inside its retention, holding that timeframe's bars.
  #showable(timeframe) {
    const horizon = this.horizons[timeframe] || "";
    return this.days.filter((day) => day.trading_date >= horizon && Array.isArray(day.frames?.[String(timeframe)]));
  }

  /**
   * Reads back what a download just wrote: minute days from `startDate` on ("" when it brought daily bars only), and the
   * daily bars. A minute lane not read to its end takes only the dates it has passed; the older ones come with its own
   * next pages.
   */
  async mergeDownload(startDate) {
    const { generation, lanes: { minute } } = this;
    const from = !startDate ? "" : minute.done || startDate > minute.before ? startDate : minute.before;
    const readsMinutes = Boolean(startDate) && (minute.done || Boolean(minute.before));
    const [days, page] = await Promise.all([readsMinutes ? this.#minuteDaysFrom(from) : [],
      this.load({ code: this.code, resolution: "day", before: this.date, limit: DAY_READ_BARS })]);
    if (generation !== this.generation) return false;
    this.lanes = { minute: { ...this.lanes.minute, loading: false, failed: false },
      day: { ...emptyLane(), before: page?.next_before || "", done: !page?.next_before } };
    const held = this.days.length + this.daily.length;
    this.days = join(this.days, days);
    this.daily = join(this.daily, page?.bars || []);
    this.#changed();
    return this.days.length + this.daily.length > held;
  }

  async #minuteDaysFrom(startDate) {
    const days = [];
    for (let before = this.date; before && before > startDate;) {
      const page = await this.load({ code: this.code, resolution: "minute", before, limit: MINUTE_READ_DAYS });
      if (page?.horizons) this.horizons = page.horizons;
      days.push(...(page?.days || []).filter((day) => day.trading_date >= startDate));
      before = page?.next_before || "";
    }
    return days;
  }

  /** The history candles of a minute timeframe: one array per version of the pages. */
  intradayBars(timeframe) {
    let bars = this.built.get(timeframe);
    if (!bars) {
      bars = this.#showable(timeframe).flatMap((day) => {
        const [first, ...rest] = historyDayBars(day, timeframe);
        return first ? [markDayStart(first, day.trading_date), ...rest] : [];
      });
      this.built.set(timeframe, bars);
    }
    return bars;
  }

  /** The whole series of a timeframe: the history candles and today's after them. */
  series(timeframe, today) {
    if (timeframeResolution(timeframe) === "day") return periodBars([...this.daily, ...today], timeframe);
    const earlier = this.intradayBars(timeframe);
    if (!earlier.length) return today;
    const [first, ...rest] = today;
    return first ? [...earlier, markDayStart(first, this.date), ...rest] : earlier;
  }
}
