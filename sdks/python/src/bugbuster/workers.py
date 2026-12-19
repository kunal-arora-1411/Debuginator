"""Processes that end without running `atexit`: multiprocessing and Celery workers, and Uvicorn."""

from __future__ import annotations

import functools
import sys
from collections.abc import Callable
from typing import Any

_WRAPPED = "__bugbuster_wrapped__"


def call_at_worker_exit(callback: Callable[[], None]) -> None:
    """Calls a module-level function when this process ends, if it is one of those workers.

    Looks for the two libraries instead of importing them: an app without them has no workers.
    """
    multiprocessing = sys.modules.get("multiprocessing.util")
    if multiprocessing is not None:
        # A finalizer added now would be lost: a worker begins by clearing the ones it inherited.
        # It then runs these, so add the finalizer from here.
        multiprocessing.register_after_fork(
            callback, lambda callback: multiprocessing.Finalize(None, callback, exitpriority=0)
        )

    celery = sys.modules.get("celery.signals")
    if celery is not None:
        celery.worker_process_shutdown.connect(
            lambda **_: callback(), weak=False, dispatch_uid="bugbuster"
        )


def call_at_server_stop(callback: Callable[[], None]) -> None:
    """Calls a function when Uvicorn, alone or inside Gunicorn, has finished its last request.

    It cannot wait for the process to end: Uvicorn passes the signal that stopped it on to whoever
    would have had it, and for SIGTERM that is usually the system, which kills the process there.

    Must be called once Uvicorn is imported, which it is by the time a request is handled.
    """
    uvicorn = sys.modules.get("uvicorn.server")
    if uvicorn is None or hasattr(uvicorn.Server.shutdown, _WRAPPED):
        return
    import asyncio  # slow to import, and Uvicorn already has

    original = uvicorn.Server.shutdown

    @functools.wraps(original)
    async def shutdown(*args: Any, **kwargs: Any) -> None:
        await original(*args, **kwargs)
        await asyncio.to_thread(callback)

    setattr(shutdown, _WRAPPED, True)
    uvicorn.Server.shutdown = shutdown
