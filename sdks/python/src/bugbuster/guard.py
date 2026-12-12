"""Per-thread flags that stop the SDK from reporting itself.

Without them: our code logs, the logging listener captures it, our code logs again, forever.
"""

from __future__ import annotations

import threading
from collections.abc import Iterator
from contextlib import contextmanager


class _Flags(threading.local):
    capturing = False
    in_log_handlers = False


_flags = _Flags()


def is_capturing() -> bool:
    """True while this thread is inside the SDK, so anything it logs must be ignored."""
    return _flags.capturing


@contextmanager
def capturing() -> Iterator[None]:
    previous = _flags.capturing
    _flags.capturing = True
    try:
        yield
    finally:
        _flags.capturing = previous


def is_in_log_handlers() -> bool:
    """True while `logging` is running its handlers for a record we have already seen.

    One of those handlers may forward the record to Loguru; our Loguru sink uses this to avoid
    counting it twice.
    """
    return _flags.in_log_handlers


@contextmanager
def in_log_handlers() -> Iterator[None]:
    previous = _flags.in_log_handlers
    _flags.in_log_handlers = True
    try:
        yield
    finally:
        _flags.in_log_handlers = previous
