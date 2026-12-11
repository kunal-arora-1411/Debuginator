"""Turning a captured error into the text that is sent, with private data taken out."""

from __future__ import annotations

from collections.abc import Callable
from traceback import TracebackException
from typing import Any

from bugbuster.grouping import Example
from bugbuster.redact import redact
from bugbuster.wire import EventText, Service

MAX_MESSAGE_CHARS = 8 * 1024
MAX_STACKTRACE_CHARS = 32 * 1024
HIDDEN = "[message hidden]"

Event = dict[str, Any]
BeforeSend = Callable[[Event], "Event | None"]


def format_example(
    example: Example, service: Service, include_messages: bool, before_send: BeforeSend | None
) -> EventText | None:
    """The example's text, or None if the app's `before_send` says not to send it."""
    event: Event = {
        "type": example.error_type,
        "message": redact(example.message) if include_messages else HIDDEN,
        "stacktrace": redact(_stacktrace(example, include_messages)),
        "logger": example.logger,
        "service": service.name,
        "environment": service.environment,
    }
    if before_send is not None:
        try:
            changed = before_send(dict(event))
        except Exception:
            return None  # its job may be to hide private data, so if it fails, send nothing
        if changed is None:
            return None
        event = changed
    return EventText(
        error_type=str(event.get("type") or example.error_type),
        message=str(event.get("message") or "")[:MAX_MESSAGE_CHARS],
        stacktrace=str(event.get("stacktrace") or "")[-MAX_STACKTRACE_CHARS:],
    )


def _stacktrace(example: Example, include_messages: bool) -> str:
    if example.traceback is None:
        source = example.source
        return f'  File "{source.file}", line {source.line}, in {source.function}\n'
    if include_messages:
        text = "".join(example.traceback.format())
    else:
        text = _format_without_messages(example.traceback)
    # The end of a traceback is the part closest to the error.
    text = text[-MAX_STACKTRACE_CHARS:]
    if example.logger is None:
        return text
    log_message = example.log_message if include_messages else HIDDEN
    return f"Logged by {example.logger}: {log_message}\n\n{text}"


def _format_without_messages(traceback: TracebackException) -> str:
    """What `TracebackException.format` gives, less the messages: files, lines and error types."""
    parts: list[str] = []
    link: TracebackException | None = traceback
    while link is not None:
        # `exc_type_str` is Python 3.13+, where reading `exc_type` warns.
        name = getattr(link, "exc_type_str", None) or getattr(link.exc_type, "__name__", "Error")
        stack = "".join(link.stack.format())
        parts.append(f"Traceback (most recent call last):\n{stack}{name}: {HIDDEN}\n")
        link = link.__cause__ or (None if link.__suppress_context__ else link.__context__)
    parts.reverse()  # the original cause first, as Python prints it
    return "\n".join(parts)
