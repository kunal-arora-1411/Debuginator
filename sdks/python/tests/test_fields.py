"""The extra data on a log line."""

from __future__ import annotations

import json
import uuid
from datetime import datetime, timezone
from decimal import Decimal
from enum import Enum
from pathlib import PurePosixPath

import pytest

from bugbuster.fields import MAX_FIELDS_CHARS, copy_fields, copy_fields_sized, is_sensitive


class Color(Enum):
    RED = "red"


class Request:
    def __repr__(self) -> str:
        return "the user's password is hunter2"


@pytest.mark.parametrize(
    ("value", "expected"),
    [
        ("text", "text"),
        (7, 7),
        (1.5, 1.5),
        (True, True),
        (None, None),
        (float("nan"), "nan"),
        (2**60, "1152921504606846976"),
        (Color.RED, "red"),
        (Decimal("9.99"), "9.99"),
        (uuid.UUID(int=1), "00000000-0000-0000-0000-000000000001"),
        (datetime(2026, 1, 2, tzinfo=timezone.utc), "2026-01-02 00:00:00+00:00"),
        (PurePosixPath("/tmp/x"), "/tmp/x"),
        ((1, "two"), [1, "two"]),
        ({"a": {"b": 1}}, {"a": {"b": 1}}),
        ({1: "one"}, {"1": "one"}),
        (Request(), "<Request>"),
        (b"bytes", "<bytes>"),
    ],
)
def test_copies_as_json(value, expected):
    copied = copy_fields({"key": value})
    assert copied == {"key": expected}
    json.dumps(copied, allow_nan=False)


def test_copies_so_later_changes_are_not_sent():
    tags = ["first"]
    copied = copy_fields({"tags": tags})
    tags.append("second")
    assert copied == {"tags": ["first"]}


def test_survives_data_that_contains_itself():
    loop: dict[str, object] = {}
    loop["self"] = loop
    json.dumps(copy_fields(loop))


def test_survives_data_that_fails_when_read():
    class Hostile:
        @property
        def __class__(self):
            raise RuntimeError("no request is being handled")  # as Flask's `request` does

    assert copy_fields({"a": Hostile(), "b": 2}) == {"a": "[unreadable]", "b": 2}


@pytest.mark.parametrize(
    "fields",
    [
        {"text": "x" * 1_000_000},
        {"list": ["x" * 1000] * 1000},
        {f"key{number}": "x" * 1000 for number in range(1000)},
        {"x" * 100_000: "long key"},
    ],
    ids=["text", "list", "keys", "key"],
)
def test_size_is_limited(fields):
    assert len(json.dumps(copy_fields(fields))) < MAX_FIELDS_CHARS * 1.5


@pytest.mark.parametrize(
    "key",
    [
        *("password", "db_password", "dbpassword", "userPass", "API_KEY", "apiKey", "dbAPIKey"),
        *("Authorization", "access_token", "client-secret", "privateKey", "ssn", "Set-Cookie"),
    ],
)
def test_hides_secrets(key):
    assert is_sensitive(key)
    assert copy_fields({"user": {key: "hunter2"}}) == {"user": {key: "[redacted]"}}


@pytest.mark.parametrize(
    "key", ["className", "passengers", "bypassCache", "maxTokens", "keyboard", "order_id", "", "€"]
)
def test_leaves_other_keys_alone(key):
    assert not is_sensitive(key)


def test_counts_the_size_while_copying():
    fields = {"note": "x" * 500, "order": {"id": 42, "tags": ["a", "b"]}}
    copied, chars = copy_fields_sized(fields)
    assert copied == fields
    assert len(json.dumps(copied)) * 0.8 < chars < len(json.dumps(copied)) * 1.5
