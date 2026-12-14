"""Listens to Loguru, which does not use Python's built-in `logging`. Does nothing if the app
does not have Loguru installed.

Loguru's `logger.remove()` removes every listener, so call `bugbuster.init()` after it.
"""

from __future__ import annotations

import contextlib
from typing import Any

from bugbuster.guard import is_capturing, is_in_log_handlers
from bugbuster.listeners import LoggedError, OnError, Uninstall, error_being_handled
from bugbuster.stack import make_frame


def install(on_error: OnError) -> Uninstall | None:
    try:
        from loguru import logger
    except ImportError:
        return None

    def sink(message: Any) -> None:
        # In a `logging` handler: the app forwards `logging` to Loguru, and we have seen this one.
        if not is_capturing() and not is_in_log_handlers():
            # Otherwise Loguru would print our own mistakes to stderr.
            with contextlib.suppress(Exception):
                on_error(_read(message.record))

    sink_id = logger.add(
        sink,
        level="ERROR",
        # We read the record itself. An empty format also skips Loguru's own traceback formatting,
        # which prints the values of local variables.
        format=lambda _record: "",
    )

    def uninstall() -> None:
        with contextlib.suppress(ValueError):  # the app has already removed it
            logger.remove(sink_id)

    return uninstall


def _read(record: Any) -> LoggedError:
    message = str(record["message"])
    exception = record["exception"]
    return LoggedError(
        logger=record["name"] or "loguru",
        get_message=lambda: message,
        error=(exception.value if exception else None) or error_being_handled(),
        frame=make_frame(record["function"], record["file"].path, record["line"], record["name"]),
    )
