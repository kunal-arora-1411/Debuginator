from __future__ import annotations

import time

import pytest

from bugbuster.redact import redact


@pytest.mark.parametrize(
    ("text", "secret"),
    [
        ("Incorrect API key provided: sk-proj-abc123DEF456ghi789", "abc123DEF456ghi789"),
        ("could not connect to postgresql://app:hunter2@db.example.com/x", "hunter2"),
        ("could not connect to redis://:p.w-d@cache:6379", "p.w-d"),
        ("login failed for password=hunter2", "hunter2"),
        ('{"api_key": "hunter2"}', "hunter2"),
        ("DB_PASSWORD: hunter2", "hunter2"),
        ("no access for AKIAIOSFODNN7EXAMPLE", "AKIAIOSFODNN7EXAMPLE"),
        ("key bb_0123456789abcdef0123 was revoked", "0123456789abcdef0123"),
    ],
)
def test_hides_secrets(text: str, secret: str):
    assert secret not in redact(text)


@pytest.mark.parametrize(
    "text",
    [
        "https://example.com/users/@jane",
        "max_tokens must be positive",
        'File "/app/password_reset.py", line 12, in reset_password',
        "risk-assessment-failed",
    ],
)
def test_leaves_ordinary_text_alone(text: str):
    assert redact(text) == text


@pytest.mark.parametrize("unit", ["a", "1", "1 ", "a@", "://", "password=", "token ", "a.", "sk-"])
def test_is_quick_on_hostile_text(unit: str):
    text = (unit * 32_768)[:32_768]
    started = time.perf_counter()
    redact(text)
    assert time.perf_counter() - started < 0.5
