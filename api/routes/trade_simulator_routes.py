"""交易模擬 (docs/system-architecture/12_trade_simulator.md): the recorded days the page draws, a day's files, and the
practice rounds. Read-only except the rounds, a record of their own; nothing here touches a ledger or the live market."""
from __future__ import annotations

from dataclasses import dataclass
from typing import Any

from fastapi import APIRouter
from fastapi.responses import FileResponse

from api.routes.dependencies import PracticeRecord, SimulatorDays
from service.platform.http.errors import NotFoundError, ValidationError
from service.trade_simulator.rounds import InvalidRound


@dataclass(frozen=True)
class TradeSimulatorRouteDependencies:
    days: SimulatorDays
    rounds: PracticeRecord


def create_trade_simulator_router(deps: TradeSimulatorRouteDependencies) -> APIRouter:
    router = APIRouter()

    @router.get("/api/trade-simulator/days")
    def list_days():
        return deps.days.days()

    @router.get("/api/trade-simulator/session")
    def day_session(day: str):
        found = deps.days.session(day)
        if found is None:
            raise NotFoundError("這一天不能回放")
        return found

    @router.get("/api/trade-simulator/files/{day}/{name}")
    def day_file(day: str, name: str):
        """One of the day's zstd files as it is stored; the browser unpacks it."""
        path = deps.days.file(day, name)
        if path is None:
            raise NotFoundError("這一天不能回放")
        return FileResponse(path, media_type="application/json" if name.startswith("day.") else "application/octet-stream",
                            headers={"Content-Encoding": "zstd", "Cache-Control": "no-store"})

    @router.get("/api/trade-simulator/rounds")
    def rounds():
        return {"ok": True, "rounds": deps.rounds.read()}

    @router.post("/api/trade-simulator/rounds")
    def add_round(payload: dict[str, Any]):
        try:
            return {"ok": True, "rounds": deps.rounds.add(payload)}
        except InvalidRound as exc:
            raise ValidationError(str(exc)) from exc

    return router
