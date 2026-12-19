"""Sending through the BugBuster Agent: protocol 2, and the fallback to protocol 1."""

from __future__ import annotations

import contextlib
import logging
import os
import socket
import sys
import threading
import time
from pathlib import Path

import pytest
from agent import directives, running_agent

import bugbuster
from bugbuster import client as client_module
from bugbuster import transport as transport_module
from bugbuster.transport import AgentTransport, Directives, TransportError, read_control_line

pytestmark = pytest.mark.skipif(sys.platform == "win32", reason="Unix sockets")

NOT_EXITING = threading.Event()


def batch(number: int) -> bytes:
    return f'{{"type":"test","payload":{{"number":{number}}}}}\n'.encode()


@pytest.fixture(autouse=True)
def _quick_hello(monkeypatch):
    monkeypatch.setattr(transport_module, "HELLO_TIMEOUT_SECONDS", 0.3)


def test_says_hello_and_keeps_one_connection(tmp_path: Path):
    with running_agent(tmp_path) as agent:
        sender = AgentTransport(agent.path)
        for number in range(3):
            sender.send(batch(number), NOT_EXITING)
        agent.wait_for(lambda: len(agent.items("test")) == 3)

    [connection] = agent.connections
    assert connection[0] == {"type": "hello", "payload": {"protocol": 2}}
    assert [line["payload"]["number"] for line in connection[1:]] == [0, 1, 2]


def test_returns_the_agents_instructions_once(tmp_path: Path):
    with running_agent(tmp_path) as agent:
        agent.directives = directives(error=0.5, suppress=("fp_1",))
        sender = AgentTransport(agent.path)
        expected = Directives(error_sample_rate=0.5, suppressed_fingerprints=("fp_1",))
        assert sender.send(batch(0), NOT_EXITING) == expected
        assert sender.send(batch(1), NOT_EXITING) is None

        agent.push(directives(error=0.25, log=0.5))
        agent.wait_for(lambda: len(agent.items("test")) == 2)
        received = None
        for number in range(2, 50):  # the push may take a moment to arrive
            received = sender.send(batch(number), NOT_EXITING)
            if received is not None:
                break
        assert received == Directives(error_sample_rate=0.25, log_sample_rate=0.5)


def test_an_older_agent_gets_a_connection_per_batch(tmp_path: Path):
    with running_agent(tmp_path, current=False) as agent:
        sender = AgentTransport(agent.path)
        for number in range(3):
            assert sender.send(batch(number), NOT_EXITING) is None
        agent.wait_for(lambda: len(agent.items("test")) == 3)

    # It says hello only once, and the older Agent ignores it.
    assert [len(connection) for connection in agent.connections] == [1, 1, 1, 1]
    assert agent.connections[0][0]["type"] == "hello"
    assert [line["payload"]["number"] for line in agent.lines()[1:]] == [0, 1, 2]


def test_reconnects_when_the_agent_restarts(tmp_path: Path):
    with running_agent(tmp_path) as agent:
        sender = AgentTransport(agent.path)
        sender.send(batch(0), NOT_EXITING)
        agent.wait_for(lambda: len(agent.items("test")) == 1)
        agent.drop_connections()
        agent.wait_for(lambda: True)
        sender.send(batch(1), NOT_EXITING)
        agent.wait_for(lambda: len(agent.items("test")) == 2)
    assert len(agent.connections) == 2
    assert [connection[0]["type"] for connection in agent.connections] == ["hello", "hello"]


def test_reconnects_when_the_agent_resets_the_connection(tmp_path: Path):
    path = str(tmp_path / "agent.sock")
    with socket.socket(socket.AF_UNIX, socket.SOCK_STREAM) as server:
        server.bind(path)
        server.listen()
        reset = threading.Event()
        second: list[bytes] = []

        def crash_then_serve() -> None:
            first, _ = server.accept()
            first.recv(100)  # the hello
            first.sendall(transport_module.HELLO)
            time.sleep(0.2)  # the first batch arrives, and is never read
            first.close()  # with data unread, which resets the SDK's side
            reset.set()
            connection, _ = server.accept()
            with connection:
                connection.recv(100)
                connection.sendall(transport_module.HELLO)
                while chunk := connection.recv(65536):
                    second.append(chunk)

        thread = threading.Thread(target=crash_then_serve, daemon=True)
        thread.start()
        sender = AgentTransport(path)
        sender.send(batch(0), NOT_EXITING)
        assert reset.wait(5)
        sender.send(batch(1), NOT_EXITING)  # before, this failed with the reset
        sender.close(2)
        thread.join(5)
    assert b"".join(second) == batch(1)


def test_close_keeps_to_its_time_limit(tmp_path: Path):
    """Waiting for a batch that is still being sent comes out of the same time limit."""
    path = str(tmp_path / "agent.sock")
    with socket.socket(socket.AF_UNIX, socket.SOCK_STREAM) as server:
        server.bind(path)
        server.listen()

        def never_closes() -> None:
            connection, _ = server.accept()
            connection.recv(100)
            connection.sendall(transport_module.HELLO)
            time.sleep(3)  # reads nothing more, and never closes its side
            connection.close()

        thread = threading.Thread(target=never_closes, daemon=True)
        thread.start()
        sender = AgentTransport(path)
        sender.send(batch(0), NOT_EXITING)
        held = threading.Event()

        def sending() -> None:  # a batch that takes 0.4 seconds to send
            with sender._lock:
                held.set()
                time.sleep(0.4)

        threading.Thread(target=sending, daemon=True).start()
        assert held.wait(5)
        started = time.monotonic()
        sender.close(0.6)
        assert time.monotonic() - started < 0.85  # was 0.4 + 0.6
        thread.join(5)


def test_a_stopped_agent(tmp_path: Path):
    with pytest.raises(TransportError):
        AgentTransport(str(tmp_path / "none.sock")).send(batch(0), NOT_EXITING)


def test_a_large_batch(tmp_path: Path):
    big = b"".join(batch(number) for number in range(50_000))
    with running_agent(tmp_path) as agent:
        AgentTransport(agent.path).send(big, NOT_EXITING)
        agent.wait_for(lambda: len(agent.items("test")) == 50_000)


def test_close_waits_until_the_agent_has_read_everything(tmp_path: Path):
    with running_agent(tmp_path) as agent:
        sender = AgentTransport(agent.path)
        sender.send(b"".join(batch(number) for number in range(20_000)), NOT_EXITING)
        sender.close(10)
        assert len(agent.items("test")) == 20_000


@pytest.mark.skipif(not hasattr(os, "fork"), reason="there is no fork")
@pytest.mark.filterwarnings("ignore:This process .* is multi-threaded")  # the stand-in Agent's
def test_a_forked_child_opens_its_own_connection(tmp_path: Path):
    with running_agent(tmp_path) as agent:
        sender = AgentTransport(agent.path)
        sender.send(batch(0), NOT_EXITING)
        pid = os.fork()
        if pid == 0:
            sender.after_fork()
            sender.send(batch(1), NOT_EXITING)
            sender.close(5)
            os._exit(0)
        os.waitpid(pid, 0)
        sender.send(batch(2), NOT_EXITING)  # the parent's connection is still good
        agent.wait_for(lambda: len(agent.items("test")) == 3)
    numbers = [[line["payload"].get("number") for line in c[1:]] for c in agent.connections]
    assert sorted(numbers) == [[0, 2], [1]]


@pytest.mark.parametrize(
    "line",
    [
        *(b"", b"{", b"[]", b'"text"', b"\xff", b'{"type":"directives"}'),
        b'{"type":"directives","payload":[]}',
        b'{"type":"directives","payload":{"sample":1,"suppressFingerprints":[]}}',
    ],
)
def test_ignores_malformed_lines(line):
    assert read_control_line(line)[1] is None


def test_a_line_that_never_ends(tmp_path: Path):
    path = str(tmp_path / "agent.sock")
    with socket.socket(socket.AF_UNIX, socket.SOCK_STREAM) as server:
        server.bind(path)
        server.listen()

        def flood() -> None:
            connection, _ = server.accept()
            with connection, contextlib.suppress(BrokenPipeError):  # the SDK hangs up
                connection.recv(100)
                connection.sendall(b"x" * (2 * 1024 * 1024))

        thread = threading.Thread(target=flood)
        thread.start()
        with pytest.raises(TransportError):
            AgentTransport(path).send(batch(0), NOT_EXITING)
        thread.join()


class TestTheApp:
    """The whole SDK behind an Agent, as #47 asks."""

    @pytest.fixture
    def agent(self, tmp_path: Path):
        with running_agent(tmp_path) as agent:
            yield agent

    def start(self, agent, **options) -> None:
        assert bugbuster.init(
            project="behind-agent", api_key="key", agent_socket_path=agent.path, **options
        )

    def fail(self) -> None:
        try:
            raise ValueError("it broke")
        except ValueError as error:
            bugbuster.capture_exception(error)

    def test_reports_through_the_agent(self, agent):
        self.start(agent)
        self.fail()
        bugbuster.shutdown()
        [example] = agent.items("exemplar")
        assert example["error"]["message"] == "it broke"

    def test_stops_sending_examples_of_a_suppressed_error(self, agent):
        self.start(agent)
        self.fail()
        bugbuster.flush()
        agent.wait_for(lambda: len(agent.items("fold")) == 1)
        agent.push(directives(suppress=(agent.items("fold")[0]["fingerprint"],)))
        bugbuster.capture_message("to receive the instructions")
        bugbuster.flush()

        self.fail()
        bugbuster.shutdown()
        counts = [fold for fold in agent.items("fold") if fold["count"]]
        assert counts[-1]["fingerprint"] == counts[0]["fingerprint"]
        assert counts[-1]["exemplars"] == []

    def test_applies_the_sample_rate(self, agent):
        agent.directives = directives(error=0.0)
        self.start(agent)
        bugbuster.capture_message("the first batch brings the instructions")
        bugbuster.flush()
        self.fail()
        bugbuster.shutdown()
        [example] = agent.items("exemplar")
        assert example["error"]["message"] == "the first batch brings the instructions"

    def test_applies_the_log_sample_rate(self, agent):
        agent.directives = directives(log=0.0)
        self.start(agent, capture_logs=True)
        log = logging.getLogger("behind-agent")
        log.warning("the first batch brings the instructions")
        bugbuster.flush()
        log.warning("not sent")
        self.fail()
        bugbuster.shutdown()
        assert [line["message"] for line in agent.items("log")] == [
            "the first batch brings the instructions"
        ]
        assert len(agent.items("exemplar")) == 1  # errors have their own rate

    def test_a_stopped_server_waits_for_the_agent_to_read_the_rest(self, agent):
        self.start(agent)
        self.fail()
        client_module._at_server_stop()  # what the Uvicorn stop hook calls
        # Already read and closed by the Agent, without waiting for the process to end.
        assert agent.ended == 1
        [example] = agent.items("exemplar")
        assert example["error"]["message"] == "it broke"

        self.fail()  # the process may go on, and then so does reporting
        bugbuster.shutdown()
        assert agent.ended == 2
