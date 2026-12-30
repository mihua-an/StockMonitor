"""What a Futu product code (``US.AAPL``, ``CC.BTCUSD``) says about its product."""
from __future__ import annotations


def market_of(code: str) -> str:
    """The market a code names; one without a prefix is a US code."""
    return code.split(".", 1)[0].upper() if "." in code else "US"
