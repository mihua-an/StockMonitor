"""Historical data / data-center / kbars routes of the Shioaji daemon.

``HistoryRouteDependencies`` carries the running service, the data-center service and the historical route-work
pool's ``route_key`` / ``await_route_work`` of the daemon's DaemonContext, handed in by the composition root
(``backend/shioaji/server.py``). The pool is also torn down by the daemon's stop, so it is never duplicated here.
"""

from __future__ import annotations

import asyncio
from dataclasses import dataclass
from typing import Any, Callable

from fastapi import APIRouter

from service.market.shioaji.history_download import KbarRequestInvalid
from service.platform.http.errors import ServiceUnavailableError, ValidationError
from backend.shioaji.models import (
    KbarDaysRequest,
    KbarOlderRequest,
)


@dataclass(frozen=True)
class HistoryRouteDependencies:
    app_provider: Callable[[], Any]
    data_center_service_provider: Callable[[], Any]
    route_key: Callable[..., str]
    await_route_work: Callable[..., Any]


def create_history_router(deps: HistoryRouteDependencies) -> APIRouter:
    app_provider = deps.app_provider
    data_center_service_provider = deps.data_center_service_provider
    router = APIRouter()

    @router.get('/v1/data-center/dates')
    async def data_center_dates():
        try:
            service = data_center_service_provider()
            return await asyncio.to_thread(service.dates)
        except RuntimeError as exc:
            # data_center_service_provider() raises a plain RuntimeError for the
            # "market recorder/runtime metadata not ready" startup race; anything
            # else is unexpected and should reach the logged catch-all instead.
            raise ServiceUnavailableError(str(exc), classification="DATA_CENTER_UNAVAILABLE")

    @router.get('/v1/data-center/date')
    async def data_center_date(date: str):
        try:
            service = data_center_service_provider()
            return await asyncio.to_thread(service.date_categories, date)
        except RuntimeError as exc:
            raise ServiceUnavailableError(str(exc), classification="DATA_CENTER_UNAVAILABLE")

    # 收盤整理: where the newest trading day's close is (資料中心's top card). Read from the records alone: it needs no
    # catalog, so it answers while the data-center service is still starting.
    @router.get('/v1/data-center/closing')
    async def data_center_closing():
        from service.market.lifecycle.closing_progress import closing_progress
        return await asyncio.to_thread(closing_progress)

    def kbar_manager():
        """The daemon's K-bar download manager, or 503 while the runtime starts (one lookup for every K-bar route)."""
        app = app_provider()
        manager = getattr(app, "kbar_download_manager", None) if app is not None else None
        if manager is None:
            raise ServiceUnavailableError("daemon runtime not ready", classification="DAEMON_RUNTIME_NOT_READY")
        return manager

    def checked(call: Callable[[], Any]) -> Any:
        """A K-bar request's answer; a product code or date the manager refuses (KbarRequestInvalid, worded by the
        manager itself) is the caller's 400. Any other failure is not the caller's: it stays a 500 with no text."""
        try:
            return call()
        except KbarRequestInvalid as exc:
            raise ValidationError(exc.message) from None

    @router.post('/v1/history/kbars/older')
    def history_kbars_request_older(req: KbarOlderRequest):
        manager = kbar_manager()
        return checked(lambda: manager.request_older(req.code, req.before))

    @router.post('/v1/history/kbars/days')
    def history_kbars_days(req: KbarDaysRequest):
        """Whole 1-minute days for the ledger's trade-day store (service/account/trade_day_bars.py)."""
        manager = kbar_manager()
        return checked(lambda: manager.day_bars(req.code, req.dates))

    @router.get('/v1/history/kbars/older')
    def history_kbars_older_status(code: str):
        manager = kbar_manager()
        return checked(lambda: manager.older_status(code))

    return router


__all__ = [
    "HistoryRouteDependencies",
    "create_history_router",
]
