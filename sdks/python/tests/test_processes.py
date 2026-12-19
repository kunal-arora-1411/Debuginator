"""Real processes: exiting, crashing and forking."""

from __future__ import annotations

import multiprocessing
import os
import socket
import subprocess
import sys
import tempfile
import time
from pathlib import Path

import pytest
from receiver import running_receiver

needs_fork = pytest.mark.skipif(not hasattr(os, "fork"), reason="there is no fork on Windows")


def run_script(code: str, url: str) -> tuple[subprocess.CompletedProcess[str], float]:
    environment = {**os.environ, "BUGBUSTER_API_KEY": "key", "BUGBUSTER_BACKEND_URL": url}
    with tempfile.TemporaryDirectory() as directory:
        script = Path(directory, "script.py")
        script.write_text(code)
        started = time.monotonic()
        result = subprocess.run(
            [sys.executable, "-W", "ignore", str(script)],
            env=environment,
            capture_output=True,
            text=True,
            timeout=60,
        )
        return result, time.monotonic() - started


SCRIPT = """
import logging, bugbuster
bugbuster.init(project="script", agent_socket_path="/none", capture_log_messages=True)
logging.getLogger("script").error("goodbye")
"""


def test_a_script_that_exits_at_once_still_reports():
    with running_receiver() as receiver:
        result, _ = run_script(SCRIPT, receiver.url)
        assert result.returncode == 0, result.stderr
        [example] = receiver.payloads("exemplar")
        assert example["error"]["message"] == "goodbye"


def test_errors_that_nothing_catches():
    code = """
import threading, bugbuster
bugbuster.init(project="script", agent_socket_path="/none")
def work():
    raise ValueError("a thread ended")
thread = threading.Thread(target=work)
thread.start()
thread.join()
raise ValueError("the script ended")
"""
    with running_receiver() as receiver:
        result, _ = run_script(code, receiver.url)
        messages = sorted(e["error"]["message"] for e in receiver.payloads("exemplar"))
    assert messages == ["a thread ended", "the script ended"]
    # Python still reports them its own way as well.
    assert result.returncode == 1
    assert all(message in result.stderr for message in messages)


@pytest.mark.parametrize("method", multiprocessing.get_all_start_methods())
def test_a_multiprocessing_worker_that_exits_at_once_still_reports(method: str):
    code = f"""
import logging, multiprocessing, bugbuster
bugbuster.init(project="workers", agent_socket_path="/none", capture_log_messages=True)
def work():
    logging.getLogger("worker").error("from the worker")
if __name__ == "__main__":
    worker = multiprocessing.get_context("{method}").Process(target=work)
    worker.start()
    worker.join()
"""
    with running_receiver() as receiver:
        result, _ = run_script(code, receiver.url)
        assert result.returncode == 0, result.stderr
        [example] = receiver.payloads("exemplar")
    assert example["error"]["message"] == "from the worker"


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
bugbuster.init(project="forker", agent_socket_path="/none", capture_log_messages=True)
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
def test_a_forked_child_sends_its_own_log_lines_and_not_its_parents():
    code = """
import logging, os, bugbuster
bugbuster.init(project="forker", agent_socket_path="/none", capture_logs="WARNING")
log = logging.getLogger("forker")
log.warning("from the parent")
pid = os.fork()
if pid == 0:
    log.warning("from the child")
else:
    os.waitpid(pid, 0)
"""
    with running_receiver() as receiver:
        result, _ = run_script(code, receiver.url)
        assert result.returncode == 0, result.stderr
        messages = sorted(line["message"] for line in receiver.payloads("log"))
    assert messages == ["from the child", "from the parent"]


@needs_fork
def test_forking_while_another_thread_is_reporting():
    """The moment that leaves a lock held for good in the child."""
    code = """
import logging, os, threading, bugbuster
bugbuster.init(project="forker", agent_socket_path="/none", capture_log_messages=True)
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
