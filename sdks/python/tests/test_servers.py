"""Servers that run an app in forked worker processes: Gunicorn and Celery."""

from __future__ import annotations

import os
import socket
import subprocess
import sys
import time
import urllib.error
import urllib.request
from collections.abc import Iterator
from contextlib import contextmanager
from pathlib import Path

import pytest
from receiver import running_receiver

pytestmark = pytest.mark.skipif(not hasattr(os, "fork"), reason="there is no fork on Windows")


@contextmanager
def running(command: list[str], directory: Path, url: str) -> Iterator[None]:
    process = subprocess.Popen(
        command,
        cwd=directory,
        env={**os.environ, "BUGBUSTER_API_KEY": "k", "BUGBUSTER_BACKEND_URL": url},
        stdout=subprocess.DEVNULL,
        stderr=subprocess.DEVNULL,
    )
    try:
        yield
    finally:
        process.terminate()
        process.wait(20)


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


@pytest.mark.parametrize("preload", [[], ["--preload"]], ids=["normal", "preload"])
def test_gunicorn_workers(tmp_path: Path, preload: list[str]):
    (tmp_path / "served.py").write_text(APP)
    with socket.socket() as probe:
        probe.bind(("127.0.0.1", 0))
        port = probe.getsockname()[1]

    with running_receiver() as receiver:
        command = [sys.executable, "-m", "gunicorn", "served:app", "--workers", "2", *preload]
        command += ["--worker-class", "uvicorn.workers.UvicornWorker", "--bind"]
        with running([*command, f"127.0.0.1:{port}"], tmp_path, receiver.url):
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
    assert example["error"]["message"].startswith("worker ")
    assert example["source"]["function"] == "index"


JOBS = """
import bugbuster
from celery import Celery

bugbuster.init(project="jobs", agent_socket_path="/none")
app = Celery("jobs", broker="filesystem://")
app.conf.broker_transport_options = {"data_folder_in": "queue", "data_folder_out": "queue"}
app.conf.worker_max_tasks_per_child = 1  # the worker process ends as soon as the job fails

@app.task
def job():
    raise ValueError("celery broke")
"""


def test_celery_workers(tmp_path: Path):
    (tmp_path / "jobs.py").write_text(JOBS)
    (tmp_path / "queue").mkdir()
    send = [sys.executable, "-c", "import jobs; jobs.job.delay()"]
    subprocess.run(send, cwd=tmp_path, check=True, timeout=60)

    command = [sys.executable, "-m", "celery", "-A", "jobs", "worker", "--pool", "prefork"]
    command += ["--concurrency", "1", "--without-gossip", "--without-mingle"]
    with running_receiver() as receiver, running(command, tmp_path, receiver.url):
        [example, *_] = receiver.wait_for_errors(1)
    assert example["error"]["message"] == "celery broke"
    assert example["source"]["function"] == "job"
