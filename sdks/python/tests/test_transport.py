from __future__ import annotations

import socket
import sys
import threading
import time
from collections.abc import Iterator
from pathlib import Path

import pytest
from receiver import Receiver, running_receiver

from bugbuster import transport
from bugbuster.transport import (
    AgentTransport,
    Directives,
    HttpTransport,
    TransportError,
    parse_directives,
)


@pytest.fixture
def receiver() -> Iterator[Receiver]:
    with running_receiver() as receiver:
        yield receiver


@pytest.fixture(autouse=True)
def _retry_quickly(monkeypatch):
    monkeypatch.setattr(transport, "RETRY_BASE_SECONDS", 0.01)


def http(receiver: Receiver) -> HttpTransport:
    return HttpTransport(receiver.url + "/ingest", "bb_key")


def test_posts_the_batch(receiver):
    assert http(receiver).send(b"{}\n", threading.Event()) == Directives()
    [(path, headers, body)] = receiver.requests
    assert path == "/ingest"
    assert headers["Authorization"] == "Bearer bb_key"
    assert headers["Content-Type"] == "application/x-ndjson"
    assert body == b"{}\n"


def test_retries_when_the_server_fails(receiver):
    receiver.answers = [(503, {}), (500, {})]
    http(receiver).send(b"{}\n", threading.Event())
    assert len(receiver.requests) == 3


def test_gives_up_after_three_retries(receiver):
    receiver.answers = [(500, {})] * 10
    with pytest.raises(TransportError):
        http(receiver).send(b"{}\n", threading.Event())
    assert len(receiver.requests) == 4


@pytest.mark.parametrize("status", [400, 401, 403, 413])
def test_does_not_retry_when_refused(receiver, status):
    receiver.answers = [(status, {})]
    with pytest.raises(TransportError, match=str(status)):
        http(receiver).send(b"{}\n", threading.Event())
    assert len(receiver.requests) == 1


def test_does_not_follow_redirects_with_the_api_key(receiver):
    receiver.answers = [(302, {"Location": receiver.url + "/elsewhere"})]
    with pytest.raises(TransportError):
        http(receiver).send(b"{}\n", threading.Event())
    assert [path for path, _, _ in receiver.requests] == ["/ingest"]


def test_does_not_retry_while_exiting(receiver):
    receiver.answers = [(500, {})] * 10
    exiting = threading.Event()
    exiting.set()
    with pytest.raises(TransportError):
        http(receiver).send(b"{}\n", exiting)
    assert len(receiver.requests) == 1


def test_exiting_cuts_a_retry_wait_short(monkeypatch):
    monkeypatch.setattr(transport, "RETRY_BASE_SECONDS", 60)
    monkeypatch.setattr(transport, "RETRY_MAX_SECONDS", 60)
    monkeypatch.setattr(transport.random, "uniform", lambda low, high: high)
    exiting = threading.Event()
    threading.Timer(0.2, exiting.set).start()
    started = time.monotonic()
    with pytest.raises(TransportError):
        HttpTransport("http://127.0.0.1:1/ingest", "key").send(b"", exiting)
    assert time.monotonic() - started < 10


def test_reads_the_backends_directives():
    headers = {
        "X-BB-Sample-Directive": '{"error":0.5,"log":0.1,"span":1}',
        "X-BB-Suppress-Fingerprints": '["fp_1"]',
        "X-BB-Retry-After": "30",
    }
    assert parse_directives(headers) == Directives(0.5, 0.1, ("fp_1",), 30.0)


@pytest.mark.parametrize("value", ["", "{", "null", "-1", '"text"', "[1, null]", "true"])
def test_ignores_malformed_directives(value):
    headers = dict.fromkeys(
        ("X-BB-Sample-Directive", "X-BB-Suppress-Fingerprints", "X-BB-Retry-After"), value
    )
    assert parse_directives(headers) == Directives()


@pytest.mark.skipif(sys.platform == "win32", reason="Unix sockets")
class TestAgent:
    def test_writes_to_the_socket(self, tmp_path: Path):
        path = str(tmp_path / "agent.sock")
        assert not AgentTransport.is_available(path)
        received = []
        with socket.socket(socket.AF_UNIX, socket.SOCK_STREAM) as server:
            server.bind(path)
            server.listen()

            def accept() -> None:
                connection, _ = server.accept()
                with connection:
                    while chunk := connection.recv(65536):
                        received.append(chunk)

            thread = threading.Thread(target=accept)
            thread.start()
            assert AgentTransport.is_available(path)
            AgentTransport(path).send(b"x" * 1_000_000, threading.Event())
            thread.join()
        assert b"".join(received) == b"x" * 1_000_000

    def test_a_stopped_agent(self, tmp_path: Path):
        with pytest.raises(TransportError):
            AgentTransport(str(tmp_path / "none.sock")).send(b"", threading.Event())
