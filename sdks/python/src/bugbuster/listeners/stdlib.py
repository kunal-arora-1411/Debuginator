"""Listens to Python's built-in `logging`, which is where FastAPI (through Uvicorn), Django,
Flask and Celery all report an unhandled error, with its traceback.

It wraps `Logger.callHandlers` rather than adding a handler to the root logger: some loggers,
Uvicorn's included, do not pass their records up to the root, so a handler there never sees them.
"""

from __future__ import annotations

import contextlib
import logging

from bugbuster.guard import in_log_handlers, is_capturing
from bugbuster.listeners import LoggedError, OnError, Uninstall, error_being_handled
from bugbuster.stack import make_frame


def install(on_error: OnError) -> Uninstall:
    original = logging.Logger.callHandlers

    def call_handlers(self: logging.Logger, record: logging.LogRecord) -> None:
        if record.levelno < logging.ERROR or is_capturing():
            return original(self, record)
        # Before the handlers, because one may change the record (QueueHandler drops the error).
        with contextlib.suppress(Exception):
            on_error(_read(record))
        with in_log_handlers():
            return original(self, record)

    def uninstall() -> None:
        # If another library has wrapped ours since, taking ours out would take theirs out too.
        if logging.Logger.callHandlers is call_handlers:
            logging.Logger.callHandlers = original  # type: ignore[method-assign]

    logging.Logger.callHandlers = call_handlers  # type: ignore[method-assign]
    return uninstall


def _read(record: logging.LogRecord) -> LoggedError:
    error = record.exc_info[1] if isinstance(record.exc_info, tuple) else None

    def get_message() -> str:
        try:
            return record.getMessage()
        except Exception:  # logger.error("%d", "text") fails to format
            return str(record.msg)

    return LoggedError(
        logger=record.name,
        get_message=get_message,
        error=error or error_being_handled(),
        frame=make_frame(record.funcName, record.pathname, record.lineno),
    )
