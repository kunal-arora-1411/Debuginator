"""The rules shared with the other SDKs. See sdks/contract/README.md."""

from __future__ import annotations

import json
import uuid
from pathlib import Path
from traceback import TracebackException

import pytest

from bugbuster import wire
from bugbuster.grouping import DropCounts, Example, Group
from bugbuster.redact import redact
from bugbuster.stack import Frame, compute_fingerprint

CONTRACT = Path(__file__).parents[2] / "contract"
SAMPLE = CONTRACT / "python.ndjson"

FINGERPRINTS = json.loads((CONTRACT / "fingerprints.json").read_text("utf-8"))
REDACTIONS = json.loads((CONTRACT / "redaction.json").read_text("utf-8"))


@pytest.mark.parametrize("case", FINGERPRINTS, ids=lambda case: case["name"])
def test_fingerprints(case):
    frames = [Frame(f["function"], f["file"], f["line"], f["inApp"]) for f in case["frames"]]
    actual = compute_fingerprint(case["errorType"], frames, case["service"])
    assert actual == case["fingerprint"]


@pytest.mark.parametrize("case", REDACTIONS, ids=lambda case: case["input"])
def test_redaction(case):
    assert redact(case["input"]) == case["redacted"]


def build_sample() -> bytes:
    """One of everything the SDK sends, the same every time."""
    service = wire.Service("orders-api", "abc123", "production")
    plain_service = wire.Service("orders-api", None, "staging")
    frame = Frame("charge", "/app/billing.py", 42, True)
    error = ValueError("it broke")
    summary = TracebackException(type(error), error, None)

    exception = Example(1765447200.5, "ValueError", "it broke", frame, summary)
    message = Example(1765447201.0, "Message", "stock is low", frame, None)
    text = wire.EventText("ValueError", "it broke", "Traceback ...\nValueError: it broke\n")
    records = [
        wire.build_record(
            Group("fp_0123456789abcdef", exception, is_new=True, count=3),
            text,
            service,
            sent_at=1765447205.0,
            with_example=True,
        ),
        wire.build_record(
            Group("fp_fedcba9876543210", message, is_new=False),
            wire.EventText("Message", "stock is low", ""),
            plain_service,
            sent_at=1765447205.0,
            with_example=True,
        ),
        wire.build_record(
            Group("fp_0123456789abcdef", exception, is_new=False),
            text,
            service,
            sent_at=1765447205.0,
            with_example=False,
        ),
    ]
    drops = wire.encode(wire.drops_item(DropCounts(1, 2, 3, 4)))
    return b"".join(record.data for record in records) + drops


def steady_ids(monkeypatch: pytest.MonkeyPatch) -> None:
    numbers = iter(range(1, 1000))
    monkeypatch.setattr(uuid, "uuid4", lambda: uuid.UUID(int=next(numbers)))


def test_sample_is_up_to_date(monkeypatch):
    steady_ids(monkeypatch)
    assert build_sample() == SAMPLE.read_bytes(), "see sdks/contract/README.md to regenerate it"


if __name__ == "__main__":
    with pytest.MonkeyPatch.context() as monkeypatch:
        steady_ids(monkeypatch)
        SAMPLE.write_bytes(build_sample())
