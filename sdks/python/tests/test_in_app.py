"""Telling the app's own code from libraries', for `in_app_include` and `in_app_exclude`."""

from __future__ import annotations

import sys
from collections.abc import Callable, Iterator
from importlib.machinery import ModuleSpec
from pathlib import Path

import pytest

import bugbuster
from bugbuster.listeners import stdlib as stdlib_listener
from bugbuster.stack import Frame, is_in_app

LIBRARY = """
def query():
    raise ValueError("the database is down")
"""

APP = """
import bugbuster
from {library} import query

def handle():
    try:
        query()
    except ValueError as error:
        bugbuster.capture_exception(error)
"""


@pytest.fixture
def installed(tmp_path: Path) -> Iterator[Callable[[str, str], Path]]:
    """Installs modules in a site-packages folder, as `pip install` would."""
    folder = tmp_path / "site-packages"
    names: list[str] = []

    def install(name: str, code: str) -> Path:
        path = folder.joinpath(*name.split(".")).with_suffix(".py")
        path.parent.mkdir(parents=True, exist_ok=True)
        for package in list(path.parents)[: name.count(".")]:
            (package / "__init__.py").touch()
        path.write_text(code)
        names.append(name.split(".")[0])
        return path

    sys.path.insert(0, str(folder))
    yield install
    sys.path.remove(str(folder))
    for name in sys.modules.copy():
        if any(name == top or name.startswith(top + ".") for top in names):
            del sys.modules[name]


def report_from_installed_app(installed, start, app_name: str = "orders.api", **options):
    installed("dblib", LIBRARY)
    path = installed(app_name, APP.format(library="dblib"))
    sent = start(**options)
    __import__(app_name, fromlist=["handle"]).handle()
    bugbuster.flush()
    return sent, path


def test_an_installed_app_points_into_the_library_without_the_option(installed, start):
    sent, _ = report_from_installed_app(installed, start)
    assert sent.examples[0]["source"]["function"] == "query"


def test_in_app_include(installed, start):
    sent, path = report_from_installed_app(installed, start, in_app_include=["orders"])
    source = sent.examples[0]["source"]
    assert (source["function"], source["file"]) == ("handle", str(path))


def test_the_option_changes_the_grouping_only_when_given(installed, start):
    without, _ = report_from_installed_app(installed, start)
    bugbuster.shutdown()
    again, _ = report_from_installed_app(installed, start, in_app_include=["unrelated"])
    bugbuster.shutdown()
    included, _ = report_from_installed_app(installed, start, in_app_include=["orders"])
    fingerprint = without.counts[0]["fingerprint"]
    assert again.counts[0]["fingerprint"] == fingerprint
    assert included.counts[-1]["fingerprint"] != fingerprint


def test_a_name_matches_whole_modules_only(installed, start):
    sent, _ = report_from_installed_app(installed, start, in_app_include=["order"])
    assert sent.examples[0]["source"]["function"] == "query"


def test_in_app_exclude(installed, start, tmp_path):
    sent, _ = report_from_installed_app(
        installed, start, in_app_include=["orders"], in_app_exclude=["orders.api"]
    )
    assert sent.examples[0]["source"]["function"] == "query"


def test_the_more_specific_name_wins():
    bugbuster.init(project="p", in_app_include=["orders.core"], in_app_exclude=["orders"])
    assert is_in_app("/site-packages/orders/core/x.py", "orders.core.x")
    assert not is_in_app("/app/orders/api.py", "orders.api")
    bugbuster.init(project="p", in_app_include=["orders"], in_app_exclude=["orders"])
    assert is_in_app("/site-packages/orders/api.py", "orders.api")
    bugbuster.init(project="p")
    assert not is_in_app("/site-packages/orders/api.py", "orders.api")


def test_loguru(installed, start):
    installed(
        "billing.charges",
        """
from loguru import logger

def charge():
    try:
        raise ValueError("declined")
    except ValueError:
        logger.exception("charge failed")
""",
    )
    sent = start(in_app_include=["billing"])
    __import__("billing.charges", fromlist=["charge"]).charge()
    bugbuster.flush()
    assert sent.examples[0]["source"]["function"] == "charge"


def test_a_logged_message(installed, start, monkeypatch):
    """A `logging` line knows only its file, not its module."""
    installed(
        "billing.charges",
        """
import logging

def charge():
    logging.getLogger(__name__).error("charge failed")
""",
    )
    start(capture_log_messages=True, in_app_include=["billing"])
    seen: list[Frame] = []
    original = stdlib_listener.make_frame

    def recording(function: str, file: str, line: int) -> Frame:
        frame = original(function, file, line)
        seen.append(frame)
        return frame

    monkeypatch.setattr(stdlib_listener, "make_frame", recording)
    __import__("billing.charges", fromlist=["charge"]).charge()
    assert [(frame.function, frame.in_app) for frame in seen] == [("charge", True)]


@pytest.mark.parametrize("names", ["orders", ("orders", "billing.v2")])
def test_accepts_one_name_or_several(start, names):
    start(in_app_include=names)
    assert is_in_app("/site-packages/orders/api.py", "orders.api")


@pytest.mark.parametrize("name", ["", "orders/api", "orders.", "my-app", "orders.*"])
def test_says_so_when_a_name_is_wrong(name, capsys):
    options = {"project": "p", "api_key": "key", "backend_url": "https://x.example"}
    assert bugbuster.init(**options, in_app_include=[name]) is False
    assert "takes module names" in capsys.readouterr().err


def test_a_module_started_with_python_m(start, tmp_path):
    """`python -m orders.worker` runs the module as `__main__`: only its spec still names it."""
    path = tmp_path / "site-packages" / "orders" / "worker.py"
    module_globals = {"__name__": "__main__", "__spec__": ModuleSpec("orders.worker", None)}
    exec(compile("def work():\n    raise ValueError('boom')\n", str(path), "exec"), module_globals)

    sent = start(in_app_include=["orders"])
    try:
        module_globals["work"]()
    except ValueError as error:
        bugbuster.capture_exception(error)
    bugbuster.flush()

    source = sent.examples[0]["source"]
    assert (source["function"], source["file"]) == ("work", str(path))
