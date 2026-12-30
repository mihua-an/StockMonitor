// A session's hours in minutes of the day, as the round's read gives them out of config/trading_sessions.json
// (service/trade_simulator/reads.py `session`): { open, close, last_continuous, publication, late_allowance_ms }.
// `publication` is the minute of the closing match or index that may come after the last one (13:33), null without one.
// The engine keeps no hour of its own.
const DAY_MINUTES = 1440;

/** The minute bar a print or quote at `ms` belongs to: the closing publication closes the last minute (Calendar::bar_minute). */
export const barMinute = ({ close, publication }, ms) => { const minute = Math.floor(ms / 60000); return minute === publication ? close : minute; };

/** A US stock's hours in the replay's minutes, `first` to `last`. `sessions`: a New York date's (`hours.us`); a Taipei
 * minute plus `shift` is a New York one of the evening's date, 1440 and later of the next. */
export const usHours = (sessions, shift, first, last) => ({ open: first, close: last, last_continuous: last, publication: null, sessions, shift });

/** Where the session `minute` is in began, and where the date it is counted under began in it: 夜盤 runs on over New York's
 * midnight, and from then on it is the next date's product (projection.rs `evaluation`, `previous_day_segment`). */
export function sessionAt({ open, sessions, shift }, minute) {
  if (!sessions) return { start: open, date: open };
  const midnight = minute + shift >= DAY_MINUTES ? DAY_MINUTES - shift : -shift;
  const held = sessions.findLast((session) => session.open <= minute - midnight), date = midnight + held.open;
  if (!held.continues) return { start: date, date };
  return { start: midnight - DAY_MINUTES + sessions.find((session) => session.session === held.session && !session.continues).open, date };
}

/** Whether `minute` is on the later of the two US dates the replay falls on. */
export const isNextDate = ({ sessions, shift }, minute) => Boolean(sessions) && minute + shift >= DAY_MINUTES;

/** The first minute after every match that could still come (paper.rs `expiry_minute`). */
export const endMinute = ({ close, publication }) => (publication ?? close) + 1;
