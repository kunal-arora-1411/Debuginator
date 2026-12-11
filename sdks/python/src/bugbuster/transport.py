"""Sending data to BugBuster: over HTTPS, or through the BugBuster Agent on the same machine."""

from __future__ import annotations

import http.client
import json
import os
import random
import socket
import threading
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


class AgentTransport:
    """Hands the batch to the Agent's Unix socket; the Agent does the retrying."""

    def __init__(self, socket_path: str) -> None:
        self._socket_path = socket_path

    @staticmethod
    def is_available(socket_path: str) -> bool:
        return hasattr(socket, "AF_UNIX") and os.path.exists(socket_path)

    def send(self, payload: bytes, exiting: threading.Event) -> None:
        try:
            # By name, because the constant does not exist on Windows.
            family: int = getattr(socket, "AF_UNIX")  # noqa: B009
            with socket.socket(family, socket.SOCK_STREAM) as connection:
                connection.settimeout(EXIT_TIMEOUT_SECONDS)
                connection.connect(self._socket_path)
                connection.sendall(payload)
        except OSError as error:
            raise TransportError(f"the BugBuster Agent is unreachable: {error}") from error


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
