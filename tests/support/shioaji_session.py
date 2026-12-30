"""What a test drives the Shioaji provider's session with: a wall clock that stands still, a monotonic clock it moves
itself, and the queue to Market Runtime."""
from __future__ import annotations

from datetime import datetime


def frozen(at: datetime):
    class FrozenNow(datetime):
        @classmethod
        def now(cls, tz=None):
            return at
    return FrozenNow


class Sink:
    """The provider's queue to Market Runtime: `queued` says whether the queue takes an event, `verdict` what Market
    Runtime answers it -- (True, None), (False, reason), or None for no answer yet (kept in `waiting`)."""

    def __init__(self):
        self.events, self.queued, self.verdict, self.waiting = [], True, (True, None), []

    def publish(self, event):
        return True                     # the market events (quotes): not what these tests look at

    def publish_with_verdict(self, event, on_verdict):
        if not self.queued:
            return False
        self.events.append(event)
        if self.verdict is None:
            self.waiting.append(on_verdict)
        else:
            on_verdict(*self.verdict)   # the sender may answer before publish returns
        return True


class Clock:
    def __init__(self):
        self.t = 1000.0

    def monotonic(self):
        return self.t
