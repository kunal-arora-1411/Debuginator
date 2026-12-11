"""Real processes: exiting, forking, and running under Gunicorn."""

from __future__ import annotations

import os
import socket
import subprocess
import sys
import time
import urllib.error
import urllib.request
from pathlib import Path

import pytest
from receiver import running_receiver

needs_fork = pytest.mark.skipif(not hasattr(os, "fork"), reason="there is no fork on Windows")


def run_script(code: str, url: str) -> tuple[subprocess.CompletedProcess[str], float]:
    environment = {**os.environ, "BUGBUSTER_API_KEY": "key", "BUGBUSTER_BACKEND_URL": url}
    started = time.monotonic()
    result = subprocess.run(
        [sys.executable, "-W", "ignore", "-c", code],
        env=environment,
        capture_output=True,
        text=True,
        timeout=60,
    )
    return result, time.monotonic() - started


SCRIPT = """
import logging, bugbuster
bugbuster.init(project="script", agent_socket_path="/none")
logging.getLogger("script").error("goodbye")
"""


def test_a_script_that_exits_at_once_still_reports():
    with running_receiver() as receiver:
        result, _ = run_script(SCRIPT, receiver.url)
        assert result.returncode == 0, result.stderr
        [example] = receiver.payloads("exemplar")
        assert example["error"]["message"] == "goodbye"


def test_an_unreachable_backend_does_not_hold_up_exit():
    with socket.socket() as silent:  # accepts connections and never answers
        silent.bind(("127.0.0.1", 0))
        silent.listen()
        result, seconds = run_script(SCRIPT, f"http://127.0.0.1:{silent.getsockname()[1]}")
    assert result.returncode == 0, result.stderr
    assert seconds < 10
    assert "Traceback" not in result.stderr


@needs_fork
def test_a_forked_child_reports_its_own_errors_and_not_its_parents():
    code = """
import logging, os, bugbuster
bugbuster.init(project="forker", agent_socket_path="/none")
log = logging.getLogger("forker")
log.error("from the parent")   # starts the parent's background thread
pid = os.fork()
if pid == 0:
    log.error("from the child")
else:
    os.waitpid(pid, 0)
"""
    with running_receiver() as receiver:
        result, _ = run_script(code, receiver.url)
        assert result.returncode == 0, result.stderr
        messages = sorted(e["error"]["message"] for e in receiver.payloads("exemplar"))
    assert messages == ["from the child", "from the parent"]


@needs_fork
def test_forking_while_another_thread_is_reporting():
    """The moment that leaves a lock held for good in the child."""
    code = """
import logging, os, threading, bugbuster
bugbuster.init(project="forker", agent_socket_path="/none")
log = logging.getLogger("forker")
log.addHandler(logging.NullHandler()); log.propagate = False
stop = threading.Event()
def busy():
    while not stop.is_set():
        log.error("busy")
for _ in range(4):
    threading.Thread(target=busy, daemon=True).start()
for _ in range(50):
    pid = os.fork()
    if pid == 0:
        log.error("child")
        os._exit(0)
    os.waitpid(pid, 0)
stop.set()
"""
    with running_receiver() as receiver:
        result, _ = run_script(code, receiver.url)
    assert result.returncode == 0, result.stderr


APP = """
import os
import bugbuster
from fastapi import FastAPI

bugbuster.init(project="served", agent_socket_path="/none")
app = FastAPI()

@app.get("/")
def index():
    raise ValueError(f"worker {os.getpid()}")
"""


@needs_fork
@pytest.mark.parametrize("preload", [[], ["--preload"]], ids=["normal", "preload"])
def test_gunicorn_workers(tmp_path: Path, preload: list[str]):
    (tmp_path / "served.py").write_text(APP)
    with socket.socket() as probe:
        probe.bind(("127.0.0.1", 0))
        port = probe.getsockname()[1]

    with running_receiver() as receiver:
        command = [sys.executable, "-m", "gunicorn", "served:app", "--workers", "2", *preload]
        command += ["--worker-class", "uvicorn.workers.UvicornWorker", "--bind"]
        process = subprocess.Popen(
            [*command, f"127.0.0.1:{port}"],
            cwd=tmp_path,
            env={**os.environ, "BUGBUSTER_API_KEY": "k", "BUGBUSTER_BACKEND_URL": receiver.url},
            stdout=subprocess.DEVNULL,
            stderr=subprocess.DEVNULL,
        )
        try:
            deadline = time.monotonic() + 30
            status = None
            while status is None and time.monotonic() < deadline:
                try:
                    urllib.request.urlopen(f"http://127.0.0.1:{port}/")
                except urllib.error.HTTPError as error:
                    status = error.code
                except OSError:
                    time.sleep(0.1)
            assert status == 500
            [example, *_] = receiver.wait_for_errors(1)
        finally:
            process.terminate()
            process.wait(20)
    assert example["error"]["message"].startswith("worker ")
    assert example["source"]["function"] == "index"
