"""Minimal in-process ASGI client for tests (no httpx dependency): lifespan + JSON requests."""
from __future__ import annotations

import asyncio
import json
from typing import Any
from urllib.parse import quote, urlencode, urlsplit


class Response:
    def __init__(self, status: int, body: bytes, headers: dict[str, str] | None = None) -> None:
        self.status_code = status
        self.content = body   # as sent: a content-encoding is not undone
        self.headers = headers or {}

    @property
    def text(self) -> str:
        return self.content.decode("utf-8", "replace")

    def json(self) -> Any:
        return json.loads(self.content.decode("utf-8")) if self.content else None


class AsgiClient:
    def __init__(self, app) -> None:
        self.app = app

    async def request(self, method: str, url: str, *, headers: dict[str, str] | None = None, params: dict[str, str] | None = None,
                      json_body: Any = None) -> Response:
        parts = urlsplit(url)
        # The wire form of a query is ASCII: names typed into a test's URL are percent-encoded as a browser does.
        query = "&".join(part for part in (quote(parts.query, safe="=&%+/:,;~|!*'()@$?-._"), urlencode(params or {})) if part)
        body = json.dumps(json_body).encode("utf-8") if json_body is not None else b""
        raw_headers = [(k.lower().encode("latin-1"), v.encode("latin-1")) for k, v in (headers or {}).items()]
        if json_body is not None:
            raw_headers.append((b"content-type", b"application/json"))
        raw_headers.append((b"content-length", str(len(body)).encode()))
        scope = {"type": "http", "asgi": {"version": "3.0"}, "http_version": "1.1", "method": method.upper(), "scheme": "http",
                 "path": parts.path, "raw_path": parts.path.encode(), "query_string": query.encode("ascii"), "headers": raw_headers,
                 "client": ("127.0.0.1", 50000), "server": ("127.0.0.1", 80), "root_path": ""}
        messages: list[dict[str, Any]] = []
        # ASGI HTTP lifecycle: one http.request carrying the whole body, then http.disconnect for every later receive()
        # (the client has nothing more to send once the response is done).
        incoming = [{"type": "http.request", "body": body, "more_body": False}]

        async def receive():
            return incoming.pop(0) if incoming else {"type": "http.disconnect"}

        async def send(message):
            messages.append(message)

        await self.app(scope, receive, send)
        start = next((m for m in messages if m["type"] == "http.response.start"), {"status": 500})
        payload = b"".join(m.get("body", b"") for m in messages if m["type"] == "http.response.body")
        answered = {name.decode("latin-1").lower(): value.decode("latin-1") for name, value in start.get("headers", [])}
        return Response(start["status"], payload, answered)

    def get(self, url, **kw):
        return self._loop.run_until_complete(self.request("GET", url, headers=kw.get("headers"), params=kw.get("params")))

    def post(self, url, **kw):
        return self._loop.run_until_complete(self.request("POST", url, headers=kw.get("headers"), json_body=kw.get("json")))

    def put(self, url, **kw):
        return self._loop.run_until_complete(self.request("PUT", url, headers=kw.get("headers"), json_body=kw.get("json")))

    def __enter__(self):
        self._loop = asyncio.new_event_loop()
        self._lifespan = self.app.router.lifespan_context(self.app)
        self._loop.run_until_complete(self._lifespan.__aenter__())
        return self

    def __exit__(self, *exc):
        try:
            self._loop.run_until_complete(self._lifespan.__aexit__(None, None, None))
        finally:
            self._loop.close()
        return False
