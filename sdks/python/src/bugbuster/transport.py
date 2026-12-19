"""Sending data to BugBuster: over HTTPS, or through the BugBuster Agent on the same machine."""

from __future__ import annotations

import contextlib
import http.client
import json
import os
import random
import select
import socket
import threading
import time
import urllib.error
import urllib.request
from collections.abc import Mapping
from dataclasses import dataclass
from typing import IO, Any, Protocol

from bugbuster._version import __version__

TIMEOUT_SECONDS = 10.0
# Used once the app is exiting, so that reporting never delays a deploy.
EXIT_TIMEOUT_SECONDS = 2.0
MAX_RETRIES = 3
RETRY_BASE_SECONDS = 0.5
RETRY_MAX_SECONDS = 8.0


class TransportError(Exception):
    """A batch could not be delivered."""


@dataclass(frozen=True, slots=True)
class Directives:
    """What the backend asks of the SDK, in its response headers (packages/types/src/headers.ts)."""

    error_sample_rate: float = 1.0
    log_sample_rate: float = 1.0
    suppressed_fingerprints: tuple[str, ...] = ()
    retry_after_seconds: float = 0.0


class Transport(Protocol):
    def send(self, payload: bytes, exiting: threading.Event) -> Directives | None:
        """Delivers one batch or raises TransportError. Does not retry once `exiting` is set."""

    def close(self, timeout: float) -> None:
        """Lets go of any connection, waiting at most `timeout` seconds for it to be read."""

    def after_fork(self) -> None:
        """Forgets any connection inherited from the parent process, which goes on using it."""


# Agent protocol 2, from packages/types/src/agent-protocol.ts.
AGENT_PROTOCOL = 2
HELLO = json.dumps({"type": "hello", "payload": {"protocol": AGENT_PROTOCOL}}).encode() + b"\n"
# How long an Agent has to answer the hello before it is taken for an older one.
HELLO_TIMEOUT_SECONDS = 1.0
# The Agent's lines are short. Only a broken Agent sends a longer one.
MAX_LINE_BYTES = 1024 * 1024


class AgentTransport:
    """Hands batches to the Agent's Unix socket; the Agent does the retrying.

    Speaks Agent protocol 2 (packages/types/src/agent-protocol.ts): it says hello, and once the
    Agent answers, every batch goes over that one connection, and the Agent passes the backend's
    sampling rates and suppressed fingerprints back on it. An Agent that does not answer in time is
    an older one: each batch then gets a connection of its own, as before.

    What the Agent sends is read when there is a batch to send, not by a thread of its own: the
    Agent writes only when the instructions change, and a thread would not survive a fork.
    """

    def __init__(self, socket_path: str) -> None:
        self._socket_path = socket_path
        self._lock = threading.Lock()
        self._connection: socket.socket | None = None
        self._unread = b""  # the start of a line from the Agent
        self._directives: Directives | None = None  # received, and not yet returned by send()
        self._older_agent = False

    @staticmethod
    def is_available(socket_path: str) -> bool:
        return hasattr(socket, "AF_UNIX") and os.path.exists(socket_path)

    def send(self, payload: bytes, exiting: threading.Event) -> Directives | None:
        timeout = EXIT_TIMEOUT_SECONDS if exiting.is_set() else TIMEOUT_SECONDS
        with self._lock:
            try:
                connection = None if self._older_agent else self._kept_connection()
                if connection is None:
                    self._send_on_own_connection(payload)
                    return None
                connection.settimeout(timeout)
                connection.sendall(payload)
            except OSError as error:
                # Part of a batch may have been written: the connection cannot be used again.
                self._drop()
                raise TransportError(f"the BugBuster Agent is unreachable: {error}") from error
            directives, self._directives = self._directives, None
            return directives

    def _kept_connection(self) -> socket.socket | None:
        """The connection to a current Agent, opened if need be; None for an older Agent."""
        if self._connection is not None:
            try:
                self._read_what_is_waiting(self._connection)
            except OSError:
                self._drop()  # reset, as when the Agent crashes: nothing of this batch was written
        if self._connection is None:  # none yet, or the Agent has closed it, as on a restart
            self._connection = self._open()
        return self._connection

    def _open(self) -> socket.socket | None:
        connection = _unix_socket()
        try:
            connection.settimeout(EXIT_TIMEOUT_SECONDS)
            connection.connect(self._socket_path)
            connection.sendall(HELLO)
            deadline = time.monotonic() + HELLO_TIMEOUT_SECONDS
            answered = False
            while not answered and (left := deadline - time.monotonic()) > 0:
                connection.settimeout(left)
                try:
                    chunk = connection.recv(65536)
                except TimeoutError:
                    break
                if not chunk:
                    raise ConnectionResetError("the Agent closed the connection")
                answered = self._take(chunk)
        except BaseException:
            connection.close()
            raise
        if not answered:
            # An older Agent, which reads the hello as an item it does not know and ignores it.
            self._older_agent = True
            connection.close()
            return None
        return connection

    def _read_what_is_waiting(self, connection: socket.socket) -> None:
        while select.select([connection], [], [], 0)[0]:
            chunk = connection.recv(65536)
            if not chunk:
                self._drop()
                return
            self._take(chunk)

    def _take(self, chunk: bytes) -> bool:
        """Reads the Agent's complete lines. True if one of them is its hello."""
        *lines, self._unread = (self._unread + chunk).split(b"\n")
        if len(self._unread) > MAX_LINE_BYTES:
            raise ConnectionError("the Agent sent a line that is far too long")
        answered = False
        for line in lines:
            kind, directives = read_control_line(line)
            answered = answered or kind == "hello"
            if directives is not None:
                self._directives = directives
        return answered

    def _send_on_own_connection(self, payload: bytes) -> None:
        with _unix_socket() as connection:
            connection.settimeout(EXIT_TIMEOUT_SECONDS)
            connection.connect(self._socket_path)
            connection.sendall(payload)

    def _drop(self) -> None:
        connection, self._connection, self._unread = self._connection, None, b""
        if connection is not None:
            connection.close()

    def close(self, timeout: float) -> None:
        """Ends the kept connection, and waits until the Agent has read everything on it: it
        closes its side only once it has. Sending carries on regardless; this only waits."""
        deadline = time.monotonic() + timeout  # waiting for a batch still being sent counts too
        if not self._lock.acquire(timeout=max(timeout, 0)):
            return
        try:
            connection, self._connection = self._connection, None
            if connection is None:
                return
            with contextlib.suppress(OSError):
                connection.shutdown(socket.SHUT_WR)
                while (left := deadline - time.monotonic()) > 0:
                    connection.settimeout(left)
                    if not connection.recv(65536):
                        break
            connection.close()
        finally:
            self._lock.release()

    def after_fork(self) -> None:
        # Closing the child's copy leaves the parent's connection open.
        if self._connection is not None:
            self._connection.close()
        self._connection, self._unread, self._directives = None, b"", None
        self._lock = threading.Lock()  # the parent may have held it while forking


def _unix_socket() -> socket.socket:
    # By name, because the constant does not exist on Windows.
    family: int = getattr(socket, "AF_UNIX")  # noqa: B009
    return socket.socket(family, socket.SOCK_STREAM)


def read_control_line(line: bytes) -> tuple[str | None, Directives | None]:
    """A line from the Agent: its type, and the instructions if it carries some. Anything
    malformed is ignored."""
    try:
        item = json.loads(line)
    except ValueError:
        return None, None
    if not isinstance(item, dict):
        return None, None
    kind, payload = item.get("type"), item.get("payload")
    if kind != "directives" or not isinstance(payload, dict):
        return (kind if isinstance(kind, str) else None), None
    rates, suppressed = payload.get("sample"), payload.get("suppressFingerprints")
    if not isinstance(rates, dict) or not isinstance(suppressed, list):
        return kind, None
    # The Agent keeps the backend's pauses to itself, so there is no retry_after here.
    return kind, Directives(
        error_sample_rate=_number(rates.get("error"), default=1.0),
        log_sample_rate=_number(rates.get("log"), default=1.0),
        suppressed_fingerprints=tuple(fp for fp in suppressed if isinstance(fp, str)),
    )


class _NoRedirects(urllib.request.HTTPRedirectHandler):
    """urllib would follow a redirect as a GET with no body, and pass the API key along."""

    def redirect_request(
        self,
        req: urllib.request.Request,
        fp: IO[bytes],
        code: int,
        msg: str,
        headers: http.client.HTTPMessage,
        newurl: str,
    ) -> None:
        return None


class HttpTransport:
    """Posts the batch straight to the backend."""

    def __init__(self, url: str, api_key: str) -> None:
        self._url = url
        self._headers = {
            "Authorization": f"Bearer {api_key}",
            "Content-Type": "application/x-ndjson",
            "User-Agent": f"bugbuster-python/{__version__}",
        }
        self._opener = urllib.request.build_opener(_NoRedirects)

    def close(self, timeout: float) -> None:
        pass  # a connection per request

    def after_fork(self) -> None:
        pass

    def send(self, payload: bytes, exiting: threading.Event) -> Directives:
        attempt = 0
        while True:
            timeout = EXIT_TIMEOUT_SECONDS if exiting.is_set() else TIMEOUT_SECONDS
            try:
                return self._post(payload, timeout)
            except urllib.error.HTTPError as error:
                error.close()
                # 3xx and 4xx will fail the same way next time: a wrong URL or API key.
                if error.code < 500:
                    raise TransportError(f"BugBuster refused the data: HTTP {error.code}") from None
                failure = f"HTTP {error.code}"
            except (OSError, http.client.HTTPException) as error:
                failure = str(error)

            if attempt >= MAX_RETRIES or exiting.is_set():
                raise TransportError(f"BugBuster is unreachable: {failure}")
            # A random wait, so many processes do not all retry at the same moment.
            exiting.wait(random.uniform(0, min(RETRY_MAX_SECONDS, RETRY_BASE_SECONDS * 2**attempt)))
            attempt += 1

    def _post(self, payload: bytes, timeout: float) -> Directives:
        request = urllib.request.Request(self._url, data=payload, headers=self._headers)
        with self._opener.open(request, timeout=timeout) as response:
            return parse_directives(response.headers)


def parse_directives(headers: Mapping[str, str]) -> Directives:
    """Reads the backend's response headers. Anything malformed is ignored."""
    rates = _parse_json(headers.get("X-BB-Sample-Directive"))
    rates = rates if isinstance(rates, dict) else {}
    suppressed = _parse_json(headers.get("X-BB-Suppress-Fingerprints"))
    retry_after = _parse_json(headers.get("X-BB-Retry-After"))
    fingerprints = suppressed if isinstance(suppressed, list) else []
    return Directives(
        error_sample_rate=_number(rates.get("error"), default=1.0),
        log_sample_rate=_number(rates.get("log"), default=1.0),
        suppressed_fingerprints=tuple(fp for fp in fingerprints if isinstance(fp, str)),
        retry_after_seconds=_number(retry_after, default=0.0),
    )


def _parse_json(text: str | None) -> Any:
    try:
        return json.loads(text) if text else None
    except ValueError:
        return None


def _number(value: object, *, default: float) -> float:
    if isinstance(value, (int, float)) and not isinstance(value, bool) and value >= 0:
        return float(value)
    return default
