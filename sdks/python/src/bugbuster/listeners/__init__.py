"""Listeners: where errors come from.

Each has `install(on_error)`, which starts calling `on_error` with a `LoggedError` for every error
the app logs, and returns a function that stops it.
"""

from __future__ import annotations

import sys
from collections.abc import Callable
from dataclasses import dataclass

from bugbuster.stack import Frame


@dataclass(frozen=True, slots=True)
class LoggedError:
    logger: str
    # A function, because formatting is only needed for the first of many repeats.
    get_message: Callable[[], str]
    error: BaseException | None
    frame: Frame  # the line that logged it


OnError = Callable[[LoggedError], None]
Uninstall = Callable[[], None]


def error_being_handled() -> Exception | None:
    """The exception whose `except` block is running now, if any.

    Finds the real error when an app logs only text: `except E as e: logger.error(f"failed: {e}")`.
    Skips the likes of CancelledError and KeyboardInterrupt, which are not failures.
    """
    error = sys.exc_info()[1]
    return error if isinstance(error, Exception) else None
