"""Each SDK, set up the way its own documentation says to."""

from __future__ import annotations

from collections.abc import Callable
from dataclasses import dataclass
from typing import Any

LABELS = {
    "none": "no telemetry (baseline)",
    "bugbuster": "BugBuster",
    "sentry": "Sentry",
    "sentry-lean": "Sentry, without local variables and source lines",
    "otel": "OpenTelemetry",
}
FLUSH_SECONDS = 300


@dataclass
class Sdk:
    report: Callable[[Exception, str], None]
    flush: Callable[[], None]


def start(name: str, collector: str) -> Sdk:
    if name == "none":
        return Sdk(lambda error, route: None, lambda: None)
    if name == "bugbuster":
        return _bugbuster(collector)
    if name.startswith("sentry"):
        return _sentry(name, collector)
    return _otel(collector)


def _bugbuster(collector: str) -> Sdk:
    import bugbuster

    on = bugbuster.init(
        project="storefront",
        api_key="bench",
        backend_url=collector,
        agent_socket_path="/nonexistent",  # never an Agent that happens to run on this machine
    )
    assert on

    def flush() -> None:
        bugbuster.flush(FLUSH_SECONDS)
        bugbuster.shutdown(FLUSH_SECONDS)

    return Sdk(lambda error, route: bugbuster.capture_exception(error), flush)


def sentry_options(name: str, collector: str) -> dict[str, Any]:
    options: dict[str, Any] = {"dsn": collector.replace("http://", "http://public@") + "/1"}
    if name == "sentry-lean":
        options["data_collection"] = {"stack_frame_variables": False, "frame_context_lines": 0}
    return options


def _sentry(name: str, collector: str) -> Sdk:
    import sentry_sdk

    sentry_sdk.init(**sentry_options(name, collector))

    def flush() -> None:
        sentry_sdk.flush(FLUSH_SECONDS)

    return Sdk(lambda error, route: sentry_sdk.capture_exception(error), flush)


def _otel(collector: str) -> Sdk:
    """One span per failed request with the error recorded on it: what OpenTelemetry's web
    framework instrumentation does, and what the Node benchmark does."""
    from opentelemetry import trace
    from opentelemetry.exporter.otlp.proto.http.trace_exporter import OTLPSpanExporter
    from opentelemetry.sdk.resources import Resource
    from opentelemetry.sdk.trace import TracerProvider
    from opentelemetry.sdk.trace.export import BatchSpanProcessor
    from opentelemetry.trace import Status, StatusCode

    provider = TracerProvider(resource=Resource.create({"service.name": "storefront"}))
    provider.add_span_processor(
        BatchSpanProcessor(OTLPSpanExporter(endpoint=f"{collector}/v1/traces"))
    )
    trace.set_tracer_provider(provider)
    tracer = provider.get_tracer("storefront", "1.0.0")

    def report(error: Exception, route: str) -> None:
        span = tracer.start_span(
            f"GET {route}",
            attributes={
                "http.request.method": "GET",
                "http.route": route,
                "http.response.status_code": 502,
            },
        )
        span.record_exception(error)
        span.set_status(Status(StatusCode.ERROR, str(error)))
        span.end()

    def flush() -> None:
        provider.force_flush(FLUSH_SECONDS * 1000)
        provider.shutdown()

    return Sdk(report, flush)
