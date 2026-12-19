"""A stand-in for the BugBuster Agent: a real Unix socket on this machine.

It speaks protocol 2 (packages/types/src/agent-protocol.ts) unless told to be an older Agent, which
never answers and reads each connection to its end.
"""

from __future__ import annotations

import json
import socket
import threading
import time
from collections.abc import Callable, Iterator
from contextlib import contextmanager
from pathlib import Path
from typing import Any


class Agent:
    def __init__(self, path: str, *, current: bool) -> None:
        self.path = path
        self.current = current
        self.directives: dict[str, Any] | None = None  # sent with the hello, like the real one
        self.connections: list[list[dict[str, Any]]] = []  # the lines of each connection
        self.ended = 0  # connections the SDK has ended, which the Agent then closes
        self._talking: list[socket.socket] = []
        self._lock = threading.Lock()

    def lines(self) -> list[dict[str, Any]]:
        with self._lock:
            return [line for connection in self.connections for line in connection]

    def items(self, kind: str) -> list[dict[str, Any]]:
        return [line["payload"] for line in self.lines() if line["type"] == kind]

    def wait_for(self, condition: Callable[[], bool], seconds: float = 10) -> None:
        deadline = time.monotonic() + seconds
        while not condition():
            assert time.monotonic() < deadline, f"timed out; the Agent has {self.connections}"
            time.sleep(0.02)

    def push(self, directives: dict[str, Any]) -> None:
        """New instructions from the backend, passed down to every SDK that said hello."""
        self.directives = directives
        for connection in self._talking:
            connection.sendall(_line("directives", directives))

    def drop_connections(self) -> None:
        """As when the Agent restarts."""
        for connection in self._talking:
            connection.shutdown(socket.SHUT_RDWR)
        self._talking.clear()

    def serve(self, connection: socket.socket) -> None:
        lines: list[dict[str, Any]] = []
        with self._lock:
            self.connections.append(lines)
        unread = b""
        with connection:
            while chunk := connection.recv(65536):
                *complete, unread = (unread + chunk).split(b"\n")
                for raw in complete:
                    line = json.loads(raw)
                    with self._lock:
                        lines.append(line)
                    if line["type"] == "hello" and self.current:
                        self._talking.append(connection)
                        answer = _line("hello", {"protocol": 2})
                        if self.directives is not None:
                            answer += _line("directives", self.directives)
                        connection.sendall(answer)
            with self._lock:
                self.ended += 1  # before closing: the SDK waits for that


def _line(kind: str, payload: dict[str, Any]) -> bytes:
    return json.dumps({"type": kind, "payload": payload}).encode() + b"\n"


def directives(
    *, error: float = 1.0, log: float = 1.0, suppress: tuple[str, ...] = ()
) -> dict[str, Any]:
    return {
        "sample": {"error": error, "log": log, "span": 1},
        "suppressFingerprints": list(suppress),
        "configVersion": 1,
    }


@contextmanager
def running_agent(folder: Path, *, current: bool = True) -> Iterator[Agent]:
    agent = Agent(str(folder / "agent.sock"), current=current)
    with socket.socket(socket.AF_UNIX, socket.SOCK_STREAM) as server:
        server.bind(agent.path)
        server.listen()

        def accept() -> None:
            while True:
                try:
                    connection, _ = server.accept()
                except OSError:
                    return  # stopped
                threading.Thread(target=agent.serve, args=(connection,), daemon=True).start()

        threading.Thread(target=accept, daemon=True).start()
        try:
            yield agent
        finally:
            server.shutdown(socket.SHUT_RDWR)
