from __future__ import annotations

import json
import threading
import time
from collections.abc import Callable, Iterator
from typing import Any

import pytest
from schema import check_item

import bugbuster
from bugbuster import client as client_module
from bugbuster.transport import Directives, TransportError


class FakeTransport:
    """Collects what would have been sent."""

    def __init__(self) -> None:
        self.payloads: list[bytes] = []
        self.failing = False
        self.directives: Directives | None = None

    def send(self, payload: bytes, exiting: threading.Event) -> Directives | None:
        if self.failing:
            raise TransportError("down")
        self.payloads.append(payload)
        return self.directives

    def close(self, timeout: float) -> None:
        pass

    def after_fork(self) -> None:
        pass

    def _items(self, kind: str) -> list[dict[str, Any]]:
        items = [json.loads(line) for payload in self.payloads for line in payload.splitlines()]
        for item in items:
            check_item(item)
        return [item["payload"] for item in items if item["type"] == kind]

    @property
    def counts(self) -> list[dict[str, Any]]:
        return self._items("fold")

    @property
    def examples(self) -> list[dict[str, Any]]:
        return self._items("exemplar")

    @property
    def logs(self) -> list[dict[str, Any]]:
        return self._items("log")

    @property
    def drops(self) -> list[dict[str, Any]]:
        return self._items("meta")

    def wait_for_example(self, seconds: float = 5) -> dict[str, Any]:
        """For errors reported by another thread."""
        deadline = time.monotonic() + seconds
        while time.monotonic() < deadline:
            bugbuster.flush()
            if self.examples:
                return self.examples[-1]
            time.sleep(0.05)
        raise AssertionError("no error was reported")


@pytest.fixture
def transport() -> FakeTransport:
    return FakeTransport()


@pytest.fixture
def start(
    transport: FakeTransport, monkeypatch: pytest.MonkeyPatch
) -> Iterator[Callable[..., FakeTransport]]:
    """Calls `bugbuster.init` with a fake transport, and undoes it after the test."""
    monkeypatch.setattr(client_module, "HttpTransport", lambda url, api_key: transport)

    def start(**options: Any) -> FakeTransport:
        options = {
            "project": "test-api",
            "api_key": "key",
            "backend_url": "https://bugbuster.example.com",
            "agent_socket_path": "/no/agent/here",
            **options,
        }
        assert bugbuster.init(**options) is True
        return transport

    yield start
    bugbuster.shutdown()
