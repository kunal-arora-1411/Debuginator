"""Errors the app logs."""

from __future__ import annotations

import asyncio
import logging
import logging.handlers
import queue

import bugbuster


def fail() -> None:
    raise ValueError("it broke")


class TestLogging:
    def test_logger_exception(self, start):
        sent = start()
        try:
            fail()
        except ValueError:
            logging.getLogger("app.chat").exception("Chat %s failed", 42)
        bugbuster.flush()

        [example] = sent.examples
        assert example["error"]["type"] == "ValueError"
        assert example["error"]["stacktrace"].startswith("Logged by app.chat: Chat 42 failed\n")

    def test_text_logged_in_an_except_block_reports_the_real_error(self, start):
        sent = start()
        try:
            fail()
        except ValueError as error:
            logging.getLogger("app").error(f"failed: {error}")
        bugbuster.flush()

        assert sent.examples[0]["error"]["type"] == "ValueError"
        assert sent.examples[0]["source"]["function"] == "fail"

    def test_text_is_grouped_by_the_line_that_logs_it(self, start):
        sent = start()
        for number in range(3):
            logging.getLogger("app").error("order %s failed", number)
        bugbuster.flush()

        assert [count["count"] for count in sent.counts] == [3]
        assert sent.examples[0]["error"]["message"] == "order 0 failed"

    def test_warnings_are_ignored(self, start):
        sent = start()
        logging.getLogger("app").warning("careful")
        bugbuster.flush()
        assert sent.payloads == []

    def test_an_error_logged_twice_counts_once(self, start):
        sent = start()
        try:
            fail()
        except ValueError:
            logging.getLogger("app").exception("the app logs it")
            logging.getLogger("framework").exception("the framework logs it too")
        bugbuster.flush()
        assert [count["count"] for count in sent.counts] == [1]

    def test_loggers_that_do_not_propagate(self, start):
        sent = start()
        logger = logging.getLogger("isolated")
        logger.propagate = False
        logger.error("still seen")
        bugbuster.flush()
        assert len(sent.examples) == 1

    def test_a_queue_handler_does_not_hide_the_error(self, start):
        sent = start()
        logger = logging.getLogger("queued")
        logger.addHandler(logging.handlers.QueueHandler(queue.Queue()))
        try:
            fail()
        except ValueError:
            logger.exception("queued")
        bugbuster.flush()
        assert sent.examples[0]["error"]["type"] == "ValueError"

    def test_an_error_in_a_forgotten_asyncio_task(self, start):
        sent = start()

        async def forgetful() -> None:
            async def task() -> None:
                fail()

            _task = asyncio.create_task(task())  # noqa: RUF006
            await asyncio.sleep(0)

        asyncio.run(forgetful())
        import gc

        gc.collect()  # asyncio logs it when the task is thrown away
        bugbuster.flush()
        assert sent.examples[0]["error"]["type"] == "ValueError"

    def test_a_message_that_does_not_format(self, start, monkeypatch):
        monkeypatch.setattr(logging, "raiseExceptions", False)
        sent = start()
        logging.getLogger("app").error("%d items", "three")
        bugbuster.flush()
        assert sent.examples[0]["error"]["message"] == "%d items"

    def test_ignore_loggers(self, start):
        sent = start(ignore_loggers=["noisy"])
        logging.getLogger("noisy").error("no")
        logging.getLogger("noisy.child").error("no")
        logging.getLogger("noisyneighbour").error("yes")
        bugbuster.flush()
        assert [e["error"]["message"] for e in sent.examples] == ["yes"]

    def test_the_apps_own_handlers_still_run(self, start, caplog):
        start()
        logging.getLogger("app").error("hello")
        assert "hello" in caplog.text

    def test_listen_false(self, start):
        sent = start(listen=False)
        logging.getLogger("app").error("no")
        bugbuster.flush()
        assert sent.payloads == []

    def test_shutdown_stops_listening(self, start):
        before = logging.Logger.callHandlers
        start()
        assert logging.Logger.callHandlers is not before
        bugbuster.shutdown()
        assert logging.Logger.callHandlers is before


class TestLoguru:
    def test_logger_exception(self, start):
        from loguru import logger

        sent = start()
        try:
            fail()
        except ValueError:
            logger.exception("Login failed")
        bugbuster.flush()

        [example] = sent.examples
        assert example["error"]["type"] == "ValueError"
        assert "Login failed" in example["error"]["stacktrace"].split("\n")[0]

    def test_text_logged_in_an_except_block_reports_the_real_error(self, start):
        from loguru import logger

        sent = start()
        try:
            fail()
        except ValueError as error:
            logger.error(f"failed: {error}")
        bugbuster.flush()
        assert sent.examples[0]["error"]["type"] == "ValueError"

    def test_warnings_are_ignored(self, start):
        from loguru import logger

        sent = start()
        logger.warning("careful")
        bugbuster.flush()
        assert sent.payloads == []

    def test_logging_forwarded_to_loguru_counts_once(self, start):
        from loguru import logger

        class Forward(logging.Handler):
            def emit(self, record: logging.LogRecord) -> None:
                logger.opt(exception=record.exc_info).log(record.levelname, record.getMessage())

        sent = start()
        stdlib_logger = logging.getLogger("forwarded")
        stdlib_logger.addHandler(Forward())
        stdlib_logger.error("text only")
        bugbuster.flush()
        assert [count["count"] for count in sent.counts] == [1]

    def test_survives_the_app_removing_every_sink(self, start):
        from loguru import logger

        start()
        logger.remove()
        bugbuster.shutdown()
