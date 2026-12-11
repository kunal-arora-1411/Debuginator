"""Worker processes that end without running `atexit`: those of multiprocessing and Celery."""

from __future__ import annotations

import sys
from collections.abc import Callable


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
