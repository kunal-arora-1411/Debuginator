"""Listeners: where errors and log lines come from.

Each has an `install` function, which starts calling back for every one of them, and returns a
function that stops it.
"""

from __future__ import annotations

import sys
from collections.abc import Callable
from dataclasses import dataclass
from typing import Any

from bugbuster.stack import Frame


@dataclass(frozen=True, slots=True)
class Logged:
    """One call to a logger, at any level."""

    timestamp: float
    level: int  # as in `logging`
    logger: str
    # Functions, because an error that repeats needs neither.
    get_message: Callable[[], str]
    get_fields: Callable[[], dict[str, Any]]  # the extra data the app logged with it
    error: BaseException | None  # the exception it was logged with
    frame: Frame  # the line that logged it


OnLogged = Callable[[Logged], None]
Uninstall = Callable[[], None]


def error_being_handled() -> Exception | None:
    """The exception whose `except` block is running now, if any.

    Finds the real error when an app logs only text: `except E as e: logger.error(f"failed: {e}")`.
    Skips the likes of CancelledError and KeyboardInterrupt, which are not failures.
    """
    error = sys.exc_info()[1]
    return error if isinstance(error, Exception) else None
