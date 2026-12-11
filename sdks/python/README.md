# BugBuster SDK for Python

Reports your app's errors to [BugBuster](../../README.md). One call covers FastAPI, Django, Flask,
Celery and plain scripts, with no adapter to install for each.

```python
import bugbuster

bugbuster.init(project="orders-api")  # reads BUGBUSTER_API_KEY and BUGBUSTER_BACKEND_URL
```

It needs Python 3.10 or newer, and has no dependencies.

It reports exceptions. A `logger.error` with no exception is a log line, so it is ignored unless you
pass `capture_log_messages=True`. Every 5 seconds it sends how many times each error happened, with
one example of it: the first in that time, which the dashboard labels "First seen".

## Working on the SDK

With [uv](https://docs.astral.sh/uv/) installed, from `sdks/python`:

```bash
uv sync
uv run pytest
uv run ruff check . && uv run ruff format --check . && uv run mypy
```

The tests for forking do not run on Windows.

| File | Job |
|---|---|
| `client.py` | The public functions, and the client that ties the rest together |
| `listeners/` | Where errors come from: `logging`, Loguru, and errors nothing catches |
| `stack.py` | Reads tracebacks and calculates fingerprints |
| `grouping.py` | Counts repeats of the same error |
| `formatting.py`, `redact.py` | Turn an error into text, with private data taken out |
| `wire.py` | The format that is sent. Must match [`packages/types`](../../packages/types) |
| `transport.py` | Sends it, over HTTPS or through the Agent |
| `workers.py` | Sends what is left when a multiprocessing or Celery worker ends |

Rules shared with the other SDKs are in [`sdks/contract`](../contract).
