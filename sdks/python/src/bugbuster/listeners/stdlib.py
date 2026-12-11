"""Listens to Python's built-in `logging`, which is where FastAPI (through Uvicorn), Django,
Flask and Celery all report an unhandled error, with its traceback.

It wraps `Logger.callHandlers` rather than adding a handler to the root logger: some loggers,
Uvicorn's included, do not pass their records up to the root, so a handler there never sees them.
"""

from __future__ import annotations

import contextlib
import logging
from typing import Any

from bugbuster.guard import in_log_handlers, is_capturing
from bugbuster.listeners import Logged, OnLogged, Uninstall
from bugbuster.stack import make_frame

# What every record has. Anything else on one came from the app's `extra`.
_STANDARD_ATTRIBUTES = frozenset(logging.makeLogRecord({}).__dict__) | {
    "message",  # these two are added by formatters
    "asctime",
    "taskName",  # Python 3.12+
    "color_message",  # Uvicorn's copy of the message
}


def install(on_logged: OnLogged, level: int) -> Uninstall:
    """Calls `on_logged` for everything logged at this level or above."""
    original = logging.Logger.callHandlers

    def call_handlers(self: logging.Logger, record: logging.LogRecord) -> None:
        if record.levelno < level or is_capturing():
            return original(self, record)
        # Before the handlers, because one may change the record (QueueHandler drops the error).
        with contextlib.suppress(Exception):
            on_logged(_read(record))
        with in_log_handlers():
            return original(self, record)

    def uninstall() -> None:
        # If another library has wrapped ours since, taking ours out would take theirs out too.
        if logging.Logger.callHandlers is call_handlers:
            logging.Logger.callHandlers = original  # type: ignore[method-assign]

    logging.Logger.callHandlers = call_handlers  # type: ignore[method-assign]
    return uninstall


def _read(record: logging.LogRecord) -> Logged:
    error = record.exc_info[1] if isinstance(record.exc_info, tuple) else None

    def get_message() -> str:
        try:
            return record.getMessage()
        except Exception:  # logger.error("%d", "text") fails to format
            return str(record.msg)

    def get_fields() -> dict[str, Any]:
        attributes = record.__dict__.items()
        return {name: value for name, value in attributes if name not in _STANDARD_ATTRIBUTES}

    return Logged(
        timestamp=record.created,
        level=record.levelno,
        logger=record.name,
        get_message=get_message,
        get_fields=get_fields,
        error=error,
        frame=make_frame(record.funcName, record.pathname, record.lineno),
    )
