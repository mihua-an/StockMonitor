"""Whether a stock's order books were recorded whole over the time it can be traded (09:00 to 13:25)."""
from __future__ import annotations

import numpy as np

OPEN_MS, CONTINUOUS_END_MS = 9 * 3_600_000, (13 * 60 + 25) * 60_000
# Every trade changes the book, so trades that no new book follows are books that were not recorded: a whole stock never
# shows one, a day the App restarted or lost its line does. A stretch with neither trade nor book is only a quiet stock.
LOST_MS, LATEST_FIRST_MS = 1_000, OPEN_MS + 60_000


def whole(books: np.ndarray, prints: np.ndarray) -> bool:
    """`books` and `prints`: their exchange times in ms of the day. False when the first book came late, or a trade
    waited longer than LOST_MS for the next book."""
    books = np.sort(books[(books >= OPEN_MS - 1_800_000) & (books < CONTINUOUS_END_MS)])
    prints = np.sort(prints[(prints >= OPEN_MS) & (prints < CONTINUOUS_END_MS)])
    if not len(books) or books[0] > LATEST_FIRST_MS:
        return False
    if not len(prints):
        return True
    edges = np.concatenate([[OPEN_MS], books[books > OPEN_MS], [CONTINUOUS_END_MS]])
    first = np.searchsorted(prints, edges[:-1], "right")   # the first trade after each book
    until = np.searchsorted(prints, edges[1:], "left")
    wait = np.where(until > first, edges[1:] - prints[np.minimum(first, len(prints) - 1)], 0)
    return bool(wait.max() <= LOST_MS)
