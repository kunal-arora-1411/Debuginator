"""What happens to an error the app reports itself."""

from __future__ import annotations

import gc
import json
import logging
import threading
import time
import weakref

import pytest
from conftest import FakeTransport

import bugbuster
from bugbuster import client as client_module
from bugbuster.transport import Directives


def fail(message: str = "it broke") -> None:
    raise ValueError(message)


def capture(message: str = "it broke") -> None:
    try:
        fail(message)
    except ValueError as error:
        bugbuster.capture_exception(error)


def test_reports_the_error_with_its_traceback(start):
    sent: FakeTransport = start(environment="staging", release="abc123")
    capture()
    bugbuster.flush()

    [count], [example] = sent.counts, sent.examples
    assert count["count"] == 1
    assert count["service"] == "test-api"
    assert count["release"] == "abc123"
    assert count["exemplars"] == [example["eventId"]]
    assert example["error"]["type"] == "ValueError"
    assert example["error"]["message"] == "it broke"
    assert example["error"]["stacktrace"].endswith("ValueError: it broke\n")
    assert "raise ValueError(message)" in example["error"]["stacktrace"]
    assert example["source"]["function"] == "fail"
    assert example["service"]["environment"] == "staging"


def test_repeats_are_counted_not_resent(start):
    sent = start()
    for number in range(50):
        capture(f"order {number} failed")  # a different message is still the same error
    bugbuster.flush()

    assert [count["count"] for count in sent.counts] == [50]
    assert len(sent.examples) == 1


def test_counts_every_error_from_many_threads(start):
    sent = start()
    threads = [threading.Thread(target=lambda: [capture() for _ in range(200)]) for _ in range(8)]
    for thread in threads:
        thread.start()
    for thread in threads:
        thread.join()
    bugbuster.flush()

    assert sum(count["count"] for count in sent.counts) == 1600


def test_different_errors_are_kept_apart(start):
    sent = start()
    capture()
    try:
        _ = {}["missing"]
    except KeyError as error:
        bugbuster.capture_exception(error)
    bugbuster.flush()

    assert {example["error"]["type"] for example in sent.examples} == {"ValueError", "KeyError"}


def test_the_same_error_object_counts_once(start):
    sent = start()
    error = ValueError("once")
    bugbuster.capture_exception(error)
    bugbuster.capture_exception(error)
    bugbuster.flush()

    assert [count["count"] for count in sent.counts] == [1]


def test_an_error_object_raised_again_later_counts_again(start, monkeypatch):
    sent = start()
    reused = ValueError("a module-level error object")
    for now in (1000.0, 1001.0, 5000.0):
        monkeypatch.setattr(client_module.time, "monotonic", lambda now=now: now)
        bugbuster.capture_exception(reused)
    monkeypatch.undo()
    bugbuster.flush()
    assert sum(count["count"] for count in sent.counts) == 2


def test_capture_exception_finds_the_error_being_handled(start):
    sent = start()
    try:
        fail()
    except ValueError:
        bugbuster.capture_exception()
    bugbuster.capture_exception()  # nothing is being handled now
    bugbuster.flush()

    assert [count["count"] for count in sent.counts] == [1]


def test_capture_message_is_grouped_by_the_line_that_calls_it(start):
    sent = start()
    for number in range(3):
        bugbuster.capture_message(f"stock is low: {number}")
    bugbuster.capture_message("something else")
    bugbuster.flush()

    assert sorted(count["count"] for count in sent.counts) == [1, 3]
    assert sent.examples[0]["source"]["file"] == __file__
    assert sent.examples[0]["error"]["message"] == "stock is low: 0"


def test_only_the_first_sighting_is_marked_new(start):
    sent = start()
    capture()
    bugbuster.flush()
    capture()
    bugbuster.flush()

    items = [json.loads(line) for payload in sent.payloads for line in payload.splitlines()]
    assert [item["priority"] for item in items if item["type"] == "fold"] == [9, 3]
    assert [example["exemplarRole"] for example in sent.examples] == ["first", "first"]


def test_does_not_keep_the_apps_local_variables_alive(start):
    start()

    class Request:
        pass

    def handle() -> weakref.ref[Request]:
        request = Request()
        try:
            fail()
        except ValueError:
            bugbuster.capture_exception()
        return weakref.ref(request)

    reference = handle()
    gc.collect()
    assert reference() is None


def test_sends_no_local_variables(start):
    sent = start()
    try:
        patient_name = "Jane Doe"
        assert patient_name
        fail()
    except ValueError:
        bugbuster.capture_exception()
    bugbuster.flush()

    # The line of code that assigns it is not in the traceback, so its value must not be either.
    assert b"Jane Doe" not in b"".join(sent.payloads)


class TestNeverHarmsTheApp:
    def test_an_error_whose_message_cannot_be_read(self, start):
        class Hostile(Exception):
            def __str__(self) -> str:
                raise RuntimeError("no")

        sent = start()
        bugbuster.capture_exception(Hostile())
        bugbuster.flush()
        assert len(sent.examples) == 1

    def test_an_error_whose_str_logs_an_error(self, start):
        class Chatty(Exception):
            def __str__(self) -> str:
                logging.getLogger("chatty").error("formatting myself")
                return "chatty"

        sent = start()
        bugbuster.capture_exception(Chatty())  # must not recurse
        bugbuster.flush()
        assert len(sent.examples) == 1

    def test_a_very_deep_recursion(self, start):
        def recurse() -> None:
            recurse()

        sent = start()
        try:
            recurse()
        except RecursionError as error:
            bugbuster.capture_exception(error)
        bugbuster.flush()
        assert sent.examples[0]["error"]["type"] == "RecursionError"

    def test_unusual_text(self, start):
        sent = start()
        bugbuster.capture_message("line\nbreak \x00 \ud800 ₹ 薬")
        bugbuster.flush()
        assert sent.examples[0]["error"]["message"] == "line\nbreak \x00 \ud800 ₹ 薬"

    def test_a_huge_message(self, start):
        sent = start()
        bugbuster.capture_message("x" * 1_000_000)
        bugbuster.flush()
        assert len(sent.payloads[0]) < 50_000

    def test_memory_is_capped(self, start, monkeypatch):
        monkeypatch.setattr(client_module, "MAX_BUFFER_BYTES", 5_000)
        sent = start()
        capture()
        for error_type in (KeyError, TypeError, OSError):  # none of these fit
            bugbuster.capture_exception(error_type("too many"))
        capture()  # already there, so it is still counted by itself
        bugbuster.flush()

        assert [count["count"] for count in sent.counts] == [2, 3]
        assert sent.counts[1]["fingerprint"] == "__coarsened__"
        assert sent.examples[1]["fingerprint"] == "__coarsened__"
        assert sent.examples[1]["error"]["type"] == "KeyError"

        capture()  # there is room again after sending
        bugbuster.flush()
        assert sent.counts[2]["fingerprint"] == sent.counts[0]["fingerprint"]

    def test_everything_is_a_no_op_before_init(self):
        bugbuster.capture_exception(ValueError())
        bugbuster.capture_message("hello")
        bugbuster.flush()
        bugbuster.shutdown()


class TestInit:
    @pytest.fixture(autouse=True)
    def _no_settings(self, monkeypatch):
        for name in ("API_KEY", "BACKEND_URL", "ENVIRONMENT", "RELEASE"):
            monkeypatch.delenv(f"BUGBUSTER_{name}", raising=False)

    def test_is_off_without_an_api_key(self, capsys):
        before = logging.Logger.callHandlers
        assert bugbuster.init(project="p", backend_url="https://x.example") is False
        assert bugbuster.init(project="p", api_key="  ", backend_url="https://x.example") is False
        assert logging.Logger.callHandlers is before
        assert capsys.readouterr().err == ""

    @pytest.mark.parametrize("url", [None, "bugbuster.example.com", "ftp://x"])
    def test_says_so_when_the_url_is_wrong(self, url, capsys):
        assert bugbuster.init(project="p", api_key="key", backend_url=url) is False
        assert "not reporting errors" in capsys.readouterr().err

    def test_reads_environment_variables(self, start, monkeypatch):
        monkeypatch.setenv("BUGBUSTER_ENVIRONMENT", "staging")
        monkeypatch.setenv("BUGBUSTER_RELEASE", "v2")
        sent = start()
        capture()
        bugbuster.flush()
        assert sent.examples[0]["service"]["environment"] == "staging"
        assert sent.counts[0]["release"] == "v2"

    @pytest.mark.parametrize(
        ("given", "expected"),
        [
            ("https://x.example", "https://x.example/ingest"),
            ("https://x.example/", "https://x.example/ingest"),
            ("https://x.example/ingest", "https://x.example/ingest"),
        ],
    )
    def test_accepts_the_url_with_or_without_ingest(self, given, expected):
        assert client_module._ingest_url(given) == expected


class TestSending:
    def test_errors_lost_to_an_outage_are_counted(self, start):
        sent = start()
        sent.failing = True
        capture()
        capture()
        bugbuster.flush()
        sent.failing = False
        capture()
        bugbuster.flush()
        assert sent.drops[0]["droppedQuota"] == 2

    def test_stops_sending_examples_the_backend_has_enough_of(self, start):
        sent = start()
        capture()
        bugbuster.flush()
        sent.directives = Directives(suppressed_fingerprints=(sent.counts[0]["fingerprint"],))
        bugbuster.capture_message("to receive the directive")
        bugbuster.flush()
        capture()
        bugbuster.flush()
        assert sent.counts[-1]["fingerprint"] == sent.counts[0]["fingerprint"]
        assert sent.counts[-1]["exemplars"] == []

    def test_pauses_when_asked_and_keeps_counting(self, start):
        sent = start()
        sent.directives = Directives(retry_after_seconds=60)
        capture()
        bugbuster.flush()
        capture()
        bugbuster.flush()
        assert len(sent.payloads) == 1

    def test_obeys_the_sample_rate(self, start):
        sent = start()
        sent.directives = Directives(error_sample_rate=0.0)
        capture()
        bugbuster.flush()
        capture()
        bugbuster.flush()
        assert len(sent.counts) == 1

    def test_flush_does_not_wait_for_a_slow_backend(self, start, monkeypatch):
        sent = start()
        backend_answers = threading.Event()
        send = sent.send

        def slow_send(payload: bytes, exiting: threading.Event) -> Directives | None:
            backend_answers.wait(30)
            return send(payload, exiting)

        monkeypatch.setattr(sent, "send", slow_send)
        capture()
        started = time.monotonic()
        for _ in range(5):
            bugbuster.flush(timeout=0.1)
        assert time.monotonic() - started < 5

        # Only one thread is left waiting for the backend, however often flush is called.
        time.sleep(0.5)
        names = [thread.name for thread in threading.enumerate()]
        assert names.count("bugbuster-flush") == 1

        # The error is not lost: it is sent once the backend answers.
        backend_answers.set()
        assert sent.wait_for_example()["error"]["message"] == "it broke"

    def test_sends_by_itself(self, start, monkeypatch):
        monkeypatch.setattr(client_module, "FLUSH_INTERVAL_SECONDS", 0.05)
        sent = start()
        capture()
        for _ in range(100):
            if sent.payloads:
                break
            threading.Event().wait(0.05)
        assert len(sent.examples) == 1

    def test_shutdown_sends_what_is_left(self, start):
        sent = start()
        capture()
        bugbuster.shutdown()
        assert len(sent.examples) == 1
        capture()  # ignored from here on
        assert len(sent.examples) == 1


class TestPrivacy:
    def test_include_messages_false_sends_none(self, start):
        sent = start(include_messages=False, capture_log_messages=True)
        try:
            try:
                fail("patient Jane Doe")
            except ValueError as error:
                raise RuntimeError("about Jane Doe") from error
        except RuntimeError:
            logging.getLogger("app").exception("question from %s", "Jane Doe")
        logging.getLogger("app").error("text only: %s", "Jane" + " Doe")
        bugbuster.flush()

        # These appear only as source code in this file, so check what the app's own values hold.
        for example in sent.examples:
            assert example["error"]["message"] == "[message hidden]"
        traceback = sent.examples[0]["error"]["stacktrace"]
        assert "ValueError: [message hidden]" in traceback
        assert "RuntimeError: [message hidden]" in traceback
        assert "question from" not in traceback.split("\n")[0]
        assert "ValueError: patient Jane Doe" not in traceback
        assert "RuntimeError: about Jane Doe" not in traceback

    def test_before_send_can_change_an_error(self, start):
        sent = start(before_send=lambda event: {**event, "message": "changed"})
        capture()
        bugbuster.flush()
        assert sent.examples[0]["error"]["message"] == "changed"

    def test_before_send_can_drop_an_error(self, start):
        sent = start(before_send=lambda event: None)
        capture()
        bugbuster.flush()
        assert sent.payloads == []

    def test_nothing_is_sent_if_before_send_fails(self, start):
        sent = start(before_send=lambda event: 1 / 0)
        capture()
        bugbuster.flush()
        assert sent.payloads == []

    def test_a_before_send_that_reports_errors_does_not_loop(self, start):
        def before_send(event: dict[str, object]) -> dict[str, object]:
            logging.getLogger("app").error("from before_send")
            bugbuster.capture_message("from before_send too")
            return event

        sent = start(before_send=before_send, capture_log_messages=True)
        capture()
        for _ in range(3):
            bugbuster.flush()
        assert len(sent.counts) == 1
