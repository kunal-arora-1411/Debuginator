"""Log lines, which are sent only if the app asks with `capture_logs`."""

from __future__ import annotations

import logging
import time
from collections.abc import Callable

import pytest

import bugbuster
from bugbuster import client as client_module
from bugbuster.transport import Directives

log = logging.getLogger("app.orders")


@pytest.fixture(autouse=True)
def _every_level_is_logged():
    log.setLevel(logging.DEBUG)
    yield
    log.setLevel(logging.NOTSET)


def log_at_every_level() -> None:
    log.debug("one")
    log.info("two")
    log.warning("three")
    log.error("four")
    log.critical("five")


@pytest.mark.parametrize(
    ("capture_logs", "expected"),
    [
        (False, []),
        ("ERROR", ["four", "five"]),
        ("warning", ["three", "four", "five"]),
        (True, ["two", "three", "four", "five"]),
        ("DEBUG", ["one", "two", "three", "four", "five"]),
    ],
)
def test_levels(start, capture_logs, expected):
    sent = start(capture_logs=capture_logs)
    log_at_every_level()
    bugbuster.flush()
    assert [line["message"] for line in sent.logs] == expected
    assert sent.counts == []  # none of them is an error with a traceback


def test_level_names(start):
    sent = start(capture_logs="DEBUG")
    log_at_every_level()
    bugbuster.flush()
    assert [line["level"] for line in sent.logs] == ["debug", "info", "warn", "error", "error"]


def test_says_so_when_the_level_is_wrong(capsys):
    options = {"project": "p", "api_key": "key", "backend_url": "https://x.example"}
    assert bugbuster.init(**options, capture_logs="LOUD") is False
    assert "capture_logs must be" in capsys.readouterr().err


def test_a_line(start):
    sent = start(capture_logs=True, release="v2", environment="staging")
    log.info("order %s placed", 42, extra={"order": 42, "user": {"password": "hunter2"}})
    bugbuster.flush()

    [line] = sent.logs
    assert line["message"] == "order 42 placed"
    assert line["fields"] == {
        "logger": "app.orders",
        "order": 42,
        "user": {"password": "[redacted]"},
    }
    assert line["service"] == {"name": "test-api", "version": "v2", "environment": "staging"}


def test_an_error_is_both_an_issue_and_a_line(start):
    sent = start(capture_logs=True)
    try:
        raise ValueError("it broke")
    except ValueError:
        log.exception("order failed")
    bugbuster.flush()

    assert [example["error"]["type"] for example in sent.examples] == ["ValueError"]
    [line] = sent.logs
    assert line["message"] == "order failed"
    assert line["fields"]["error"] == "ValueError: it broke"


def test_every_line_of_a_repeated_error_is_sent(start):
    sent = start(capture_logs=True)
    error = ValueError("it broke")
    for _ in range(3):
        log.error("order failed", exc_info=error)
    bugbuster.flush()
    assert len(sent.logs) == 3
    assert [count["count"] for count in sent.counts] == [1]


def test_a_warning_with_an_exception_is_only_a_line(start):
    sent = start(capture_logs=True)
    log.warning("trying again", exc_info=ValueError("it broke"))
    bugbuster.flush()
    assert sent.counts == []
    assert sent.logs[0]["fields"]["error"] == "ValueError: it broke"


def test_a_line_about_something_else_in_an_except_block(start):
    """Uvicorn logs each failed request like this."""
    sent = start(capture_logs=True)
    try:
        raise ValueError("it broke")
    except ValueError:
        log.info("GET / 500")
    bugbuster.flush()
    assert sent.logs[0]["fields"] == {"logger": "app.orders"}
    assert sent.counts == []


def test_the_sdks_own_fields_win(start):
    sent = start(capture_logs=True)
    extra = {"logger": "the app's", "error": "the app's"}
    log.warning("trying again", exc_info=ValueError("it broke"), extra=extra)
    bugbuster.flush()
    fields = sent.logs[0]["fields"]
    assert fields["logger"] == "app.orders"
    assert fields["error"] == "ValueError: it broke"


def test_lines_stay_in_order(start):
    """The dashboard sorts lines from the same millisecond by id."""
    sent = start(capture_logs=True)
    for number in range(50):
        log.info("%d", number)
        if number == 25:
            bugbuster.flush()
    bugbuster.flush()
    assert [line["message"] for line in sent.logs] == [str(number) for number in range(50)]
    assert len({line["logId"] for line in sent.logs}) == 50
    in_order = sorted(sent.logs, key=lambda line: (line["timestamp"], line["logId"]))
    assert in_order == sent.logs


class TestPrivacy:
    @pytest.mark.parametrize(
        ("message", "expected"),
        [
            ("mail from a@example.com", "mail from [redacted-email]"),
            ('"GET /find?q=my%20illness&x=1 HTTP/1.1" 200', '"GET /find?[redacted] HTTP/1.1" 200'),
            ("GET https://x.example/a?key=O'Brien", "GET https://x.example/a?[redacted]"),
            ("ready? yes = 1", "ready? yes = 1"),
        ],
    )
    def test_hides_private_text(self, start, message, expected):
        sent = start(capture_logs=True)
        log.info(message, extra={"copy": [message]})
        bugbuster.flush()
        assert sent.logs[0]["message"] == expected
        assert sent.logs[0]["fields"]["copy"] == [expected]

    def test_include_messages_false_sends_no_lines(self, start, capsys):
        sent = start(capture_logs=True, include_messages=False)
        assert "not sending logs" in capsys.readouterr().err
        log.info("private")
        bugbuster.flush()
        assert sent.payloads == []

    def test_ignore_loggers(self, start):
        sent = start(capture_logs=True, ignore_loggers=["app"])
        log.warning("no")
        logging.getLogger("other").warning("yes")
        bugbuster.flush()
        assert [line["message"] for line in sent.logs] == ["yes"]


class TestLimits:
    def test_a_long_message_is_cut(self, start):
        sent = start(capture_logs=True)
        log.info("x" * 1_000_000)
        bugbuster.flush()
        assert len(sent.logs[0]["message"]) == 8 * 1024

    def test_memory_is_capped_and_errors_still_get_through(self, start, monkeypatch):
        monkeypatch.setattr(client_module, "MAX_LOG_BUFFER_BYTES", 1_000)
        sent = start(capture_logs=True)
        for _ in range(10):
            log.info("hello")
        bugbuster.capture_exception(ValueError("it broke"))
        bugbuster.flush()
        assert len(sent.logs) == 3
        assert sent.drops[0]["droppedBufferFull"] == 7
        assert len(sent.examples) == 1

        log.info("there is room again after sending")
        bugbuster.flush()
        assert len(sent.logs) == 4

    def test_errors_go_first(self, start, monkeypatch):
        monkeypatch.setattr(client_module, "MAX_BATCH_BYTES", 2_000)
        sent = start(capture_logs=True)
        for _ in range(20):
            log.info("hello")
        bugbuster.capture_exception(ValueError("it broke"))
        bugbuster.flush()
        assert len(sent.payloads) > 1
        assert b'"exemplar"' in sent.payloads[0]
        assert len(sent.logs) == 20

    def test_lines_lost_to_an_outage_are_counted(self, start):
        sent = start(capture_logs=True)
        sent.failing = True
        log.info("lost")
        log.info("lost")
        bugbuster.flush()
        sent.failing = False
        log.info("sent")
        bugbuster.flush()
        assert sent.drops[0]["droppedQuota"] == 2

    def test_obeys_the_sample_rate(self, start):
        sent = start(capture_logs=True)
        sent.directives = Directives(log_sample_rate=0.0)
        log.info("sent")
        bugbuster.flush()
        log.info("not sent")
        bugbuster.capture_exception(ValueError("errors have their own rate"))
        bugbuster.flush()
        assert len(sent.logs) == 1
        assert len(sent.examples) == 1
        assert sent.drops[-1]["sampledOut"] == 1


def wait_until(condition: Callable[[], object], seconds: float = 5) -> None:
    deadline = time.monotonic() + seconds
    while not condition():
        assert time.monotonic() < deadline, "timed out"
        time.sleep(0.02)


class TestSending:
    """Errors are counted over 5 seconds, but a busy app's lines would fill their buffer in that
    time: they go out every second, or as soon as a batch's worth is waiting."""

    def test_lines_go_out_before_errors(self, start, monkeypatch):
        monkeypatch.setattr(client_module, "LOG_FLUSH_INTERVAL_SECONDS", 0.05)
        monkeypatch.setattr(client_module, "FLUSH_INTERVAL_SECONDS", 60)
        sent = start(capture_logs=True)
        bugbuster.capture_exception(ValueError("waits for its 5 seconds"))
        log.info("goes out within the second")
        wait_until(lambda: sent.logs)
        assert sent.examples == []
        assert sent.drops == []  # reported with the errors

    def test_a_batchs_worth_goes_out_at_once(self, start, monkeypatch):
        monkeypatch.setattr(client_module, "LOG_FLUSH_INTERVAL_SECONDS", 60)
        monkeypatch.setattr(client_module, "FLUSH_INTERVAL_SECONDS", 60)
        monkeypatch.setattr(client_module, "LOG_SEND_NOW_BYTES", 5_000)
        sent = start(capture_logs=True)
        for _ in range(10):
            log.info("x" * 1_000)
        wait_until(lambda: sent.logs)

    def test_without_capture_logs_only_errors_are_sent(self, start, monkeypatch):
        monkeypatch.setattr(client_module, "LOG_FLUSH_INTERVAL_SECONDS", 0.01)
        monkeypatch.setattr(client_module, "FLUSH_INTERVAL_SECONDS", 0.2)
        sent = start()
        bugbuster.capture_exception(ValueError("it broke"))
        wait_until(lambda: sent.examples)
        assert len(sent.payloads) == 1  # nothing in between


class TestTrouble:
    def test_a_line_that_cannot_be_sent_loses_nothing_else(self, start):
        sent = start(capture_logs=True)
        bugbuster.capture_exception(ValueError("it broke"))
        log.info("before")
        strange = logging.makeLogRecord({"name": "app", "msg": "strange", "levelno": 20})
        strange.created = 1e18
        log.handle(strange)
        log.info("after")
        bugbuster.flush()
        assert [line["message"] for line in sent.logs] == ["before", "after"]
        assert len(sent.examples) == 1

    def test_a_message_that_logs_while_it_is_formatted(self, start):
        class Chatty:
            def __str__(self) -> str:
                log.info("formatting")
                return "chatty"

        sent = start(capture_logs=True)
        log.info("%s", Chatty())
        bugbuster.flush()
        messages = [line["message"] for line in sent.logs]
        assert messages.count("chatty") == 1

    def test_the_sdks_own_lines_are_not_sent(self, start, monkeypatch):
        sent = start(capture_logs=True)
        send = sent.send

        def noisy_send(*args):
            log.info("sending")
            return send(*args)

        monkeypatch.setattr(sent, "send", noisy_send)
        log.info("hello")
        bugbuster.flush()
        bugbuster.flush()
        assert [line["message"] for line in sent.logs] == ["hello"]


class TestLoguru:
    def test_a_line(self, start):
        from loguru import logger

        sent = start(capture_logs=True)
        logger.debug("no")
        logger.bind(order=42).success("order {} placed", 42)
        bugbuster.flush()

        [line] = sent.logs
        assert line["message"] == "order 42 placed"
        assert line["level"] == "info"
        assert line["fields"] == {"logger": __name__, "order": 42}

    def test_logging_forwarded_to_loguru_is_sent_once(self, start):
        from loguru import logger

        class Forward(logging.Handler):
            def emit(self, record: logging.LogRecord) -> None:
                logger.log(record.levelname, record.getMessage())

        sent = start(capture_logs=True)
        handler = Forward()
        log.addHandler(handler)
        try:
            log.info("hello")
        finally:
            log.removeHandler(handler)
        bugbuster.flush()
        assert len(sent.logs) == 1
