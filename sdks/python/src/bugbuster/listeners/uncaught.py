"""Listens for errors that end a script or a thread. Python prints those without logging them.

An error in an asyncio task needs nothing here, because asyncio logs it.
"""

from __future__ import annotations

import sys
import threading
from collections.abc import Callable
from types import TracebackType

from bugbuster.listeners import Uninstall


def install(on_error: Callable[[Exception], None]) -> Uninstall:
    original = sys.excepthook
    original_in_thread = threading.excepthook

    def report(error: BaseException | None) -> None:
        if isinstance(error, Exception):  # not KeyboardInterrupt, which is not a failure
            on_error(error)

    def hook(
        error_type: type[BaseException], error: BaseException, traceback: TracebackType | None
    ) -> None:
        report(error)
        original(error_type, error, traceback)

    def hook_in_thread(args: threading.ExceptHookArgs) -> None:
        report(args.exc_value)
        original_in_thread(args)

    def uninstall() -> None:
        # If another library has wrapped ours since, taking ours out would take theirs out too.
        if sys.excepthook is hook:
            sys.excepthook = original
        if threading.excepthook is hook_in_thread:
            threading.excepthook = original_in_thread

    sys.excepthook = hook
    threading.excepthook = hook_in_thread
    return uninstall
