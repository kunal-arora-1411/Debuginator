# BugBuster SDK for Python

Reports your app's errors to [BugBuster](https://github.com/kunal-arora-1411/Debuginator/blob/main/README.md). One call covers FastAPI, Django, Flask,
Celery and plain scripts, with no adapter to install for each.

- **Python 3.10 or newer.** No dependencies.
- Uses the same backend, Agent, dashboard and email alerts as the Node SDK.

## Set it up

Install it:

```bash
pip install bugbuster-sdk
```

Call `init` once at startup, **after** your app sets up its logging:

```python
import bugbuster

bugbuster.init(project="orders-api")
```

| Framework | Where to put it |
|---|---|
| FastAPI, Flask | Where you create `app` |
| Django | The end of `settings.py`, after `LOGGING` |
| Celery | Where you create the Celery app |

Then set these on the server:

| Variable | |
|---|---|
| `BUGBUSTER_API_KEY` | Your organization's API key. **Without it, nothing is reported**, so leave it unset on your own machine and in tests. |
| `BUGBUSTER_BACKEND_URL` | Your BugBuster address, such as `https://bugbuster.example.com` |
| `BUGBUSTER_ENVIRONMENT` | Optional; `production` by default |
| `BUGBUSTER_RELEASE` | Optional; your version or commit |

To check that it works, run this somewhere in your app, and look in the dashboard a few seconds
later. If nothing is there, pass `debug=True` to `init` to see why.

```python
import bugbuster

bugbuster.capture_message("Testing BugBuster")
```

## What gets reported

Python frameworks log the errors your code does not handle, so the SDK listens to the logs, both
Python's own `logging` and [Loguru](https://github.com/Delgan/loguru). It also sees errors that
end a script or a thread.

| In your app | What you see |
|---|---|
| `logger.exception("...")`, or an unhandled error in a framework | The error, with its traceback |
| `logger.error("...")` inside an `except` block | The same |
| `logger.error("...")` anywhere else | Nothing, because it is a log line. `capture_log_messages=True` reports it, grouped by the line that logged it. |
| An error that ends a script or a thread | The error, with its traceback |
| An error logged twice, such as by you and then by the framework | Counted once |
| An error logged, then wrapped with `raise ... from error` and logged again | Counted as two |
| Warnings and below | Nothing |
| An error that you catch and do not log | Nothing, unless you report it yourself |

Every 5 seconds, the SDK sends how many times each error happened, with one example of it: the
first in that time. Its role is `first`, which the dashboard shows as "First seen".

To report one yourself:

```python
try:
    charge(order)
except PaymentError as error:
    bugbuster.capture_exception(error)

bugbuster.capture_message("Stock is running low")
```

## Privacy

Emails, card numbers, API keys, bearer tokens, and passwords in URLs are hidden before anything is
sent. The values of variables, request bodies, headers and ordinary log lines are never sent.

Error messages are sent, and they can contain anything. If yours may hold private data, leave every
message out; error types and tracebacks are still sent:

```python
bugbuster.init(project="clinic-api", include_messages=False)
```

Or decide error by error. Return the event, changed or not, or `None` to send nothing. The message
is usually repeated at the end of `stacktrace`:

```python
def before_send(event):
    if event["type"] == "myapp.PatientError":
        return None
    return event


bugbuster.init(project="clinic-api", before_send=before_send)
```

## Options

| `init` option | Default | |
|---|---|---|
| `project` | required | This service's name in the dashboard |
| `api_key`, `backend_url`, `environment`, `release` | the variables above | |
| `capture_log_messages` | `False` | `True` also reports errors that are logged without an exception |
| `ignore_loggers` | none | Logger names to ignore, such as `["celery.beat"]` |
| `in_app_include` | none | Your own packages, such as `["orders"]`, if you install your app with `pip install`. See below. |
| `in_app_exclude` | none | Packages inside your app that are not your code, such as a copied-in library |
| `include_messages` | `True` | `False` leaves out every error and log message |
| `before_send` | none | Change or drop each error before it is sent |
| `listen` | `True` | `False` reports only what you capture yourself |
| `agent_socket_path` | `/var/run/bugbuster/agent.sock` | Where the BugBuster Agent listens, if there is one |
| `debug` | `False` | Print the SDK's own problems to stderr |

The SDK tells your code from libraries' by where it is: anything under `site-packages` counts as a
library. It groups errors by your own lines, and the dashboard shows the line of yours where each
one happened. If you install your app with `pip install .`, as many Docker images do, your code is
in `site-packages` too, so name its packages in `in_app_include`. Changing either option changes
how some errors are grouped, so they may show up once as new issues.

There are two more functions. `bugbuster.flush()` sends everything now, for serverless functions;
it waits at most 2 seconds, or `flush(timeout=...)`. `bugbuster.shutdown()` does the same and stops,
which happens by itself when your app exits.

## What it costs your app

Errors are counted in memory and sent every 5 seconds by a background thread, so your app never
waits. A repeated error takes about 0.04 ms, and log lines that are not errors cost nothing
measurable. Memory is capped at 8 MB; past that, new errors are counted together as one issue. If
BugBuster is down, errors are dropped and counted.

## Good to know

- **Disabled loggers:** `logging.config.dictConfig` disables the loggers that already exist, unless
  you pass `"disable_existing_loggers": False`. A disabled logger logs nothing, so the SDK sees
  nothing either.
- **asyncio:** if you call `set_exception_handler`, report the error from your handler.
- **multiprocessing workers:** call `init` at the top level of a file, not under
  `if __name__ == "__main__":`. On Windows, on macOS, and on Linux from Python 3.14, workers start
  fresh by default, so they skip what is under it and would report nothing.
- **multiprocessing errors:** an error that ends a `Process` is printed but not logged, so log it
  or report it yourself.
- **Loguru:** `logger.remove()` removes the SDK's listener as well, so call `init` after it.
- **uWSGI:** start it with `--enable-threads`, or the background thread cannot run.
- **Not built yet:** shipping ordinary logs, linking errors to requests (URL, trace id), and
  root-cause links between services.

## Working on the SDK

With [uv](https://docs.astral.sh/uv/) installed, from `sdks/python`:

```bash
uv sync
uv run pytest
uv run ruff check . && uv run ruff format --check . && uv run mypy
```

The tests for forking, Gunicorn and Celery workers do not run on Windows; CI runs them.

| File | Job |
|---|---|
| `client.py` | The public functions, and the client that ties the rest together |
| `listeners/` | Where errors come from: `logging`, Loguru, and errors nothing catches |
| `stack.py` | Reads tracebacks and calculates fingerprints |
| `grouping.py` | Counts repeats of the same error |
| `formatting.py`, `redact.py` | Turn an error into text, with private data taken out |
| `wire.py` | The format that is sent. Must match [`packages/types`](https://github.com/kunal-arora-1411/Debuginator/blob/main/packages/types) |
| `transport.py` | Sends it, over HTTPS or through the Agent |
| `workers.py` | Sends what is left when a multiprocessing or Celery worker ends |

Rules shared with the other SDKs are in [`sdks/contract`](https://github.com/kunal-arora-1411/Debuginator/blob/main/sdks/contract).

## Releasing

1. Change the version in `src/bugbuster/_version.py`, and merge that to `main`.
2. Tag that commit `python-v` plus the version, and push the tag:

   ```bash
   git tag python-v0.1.0
   git push origin python-v0.1.0
   ```

The [publish workflow](https://github.com/kunal-arora-1411/Debuginator/blob/main/.github/workflows/publish-python.yml)
checks that the tag matches the version, runs the tests, builds the package and publishes it to
PyPI as `bugbuster-sdk`.
