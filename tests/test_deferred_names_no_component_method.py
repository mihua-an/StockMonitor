"""A deferred component (api/components.py Deferred) hands every call to the component it stands for: the stand-in's own
names never shadow one of the component's. Its ``status`` did: /api/product-catalog/bootstrap answered the build's state
in place of the catalog's status, so the catalog revision never reached Electron main and no window was told the
catalog had changed -- product names and futures months stayed as they were read at the start."""
from __future__ import annotations

import asyncio
from pathlib import Path
from types import SimpleNamespace

import pytest

from api.components import Components, Deferred
from tests.support.product_catalog import catalog_of


def _component_classes():
    from service.account.actual_account_service import ActualAccountService
    from service.account.paper_orders import PaperOrderDesk
    from service.account.paper_wallet_service import PaperWalletService
    from service.market.history.history_replay_service import HistoryReplayService
    from service.market.projection.product_catalog_service import ProductCatalogService
    from service.market.reference.security_master_service import SecurityMasterService
    from service.market.reference.watch_page_service import WatchPageService

    return [ActualAccountService, PaperOrderDesk, PaperWalletService, HistoryReplayService, ProductCatalogService,
            SecurityMasterService, WatchPageService]


def test_the_stand_in_shares_no_public_name_with_a_component() -> None:
    own = {name for name in vars(Deferred) if not name.startswith("_")} - {"RETRY_MAX_S"}
    for component in _component_classes():
        shared = own & {name for name in dir(component) if not name.startswith("_")}
        assert not shared, f"{component.__name__}.{sorted(shared)} would answer for the stand-in"


def test_the_bootstrap_answers_the_catalogs_own_status(tmp_path: Path) -> None:
    pytest.importorskip("pyarrow")
    from api.routes import product_routes

    service, *_ = catalog_of(tmp_path)
    deferred = Components("test_api").lazy("product_catalog", lambda: service)

    async def run_blocking_read(read):
        return read()

    router = product_routes.create_product_catalog_router(SimpleNamespace(
        product_catalog=deferred, run_blocking_read=run_blocking_read))
    bootstrap = next(route.endpoint for route in router.routes if route.path == "/api/product-catalog/bootstrap")
    answer = asyncio.run(bootstrap())
    assert answer["status"]["revision"] == service.revision()
    assert answer["status"]["count"] == answer["count"] == 2
