"""HTTP request contracts exposed by the Shioaji daemon."""
from __future__ import annotations


from pydantic import BaseModel, Field


class PostSessionMaintenanceRequest(BaseModel):
    market: str = "STK"
    trading_date: str = ""
    session: str = "DAY"
    actual_contract: str = ""
    compact_raw: bool = True
    timeout_seconds: float = 120.0


class KbarOlderRequest(BaseModel):
    code: str
    before: str


class KbarDaysRequest(BaseModel):
    code: str
    dates: list[str] = Field(min_length=1, max_length=30)


