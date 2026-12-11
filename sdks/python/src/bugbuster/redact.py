"""Hides secrets and personal data in text before it is sent.

The last three patterns are the Node SDK's (packages/sdk-node/src/worker/redact.ts), checked
by sdks/contract/redaction.json. The rest cover what Python error messages tend to leak: API keys
quoted by HTTP clients, and passwords in database URLs.

Every repeat is bounded. An open-ended one takes quadratic time on a long unbroken string such as
base64, and a running regular expression holds the GIL, so it would freeze the whole app.
"""

from __future__ import annotations

import re

_PATTERNS: tuple[tuple[re.Pattern[str], str], ...] = (
    # Before emails: "user:password@host" looks like one.
    (re.compile(r"(://)[^\s/@]{1,256}@"), r"\1[redacted]@"),
    (re.compile(r"\b(?:sk|pk|rk)-[A-Za-z0-9_*-]{8,256}"), "[redacted-key]"),
    (re.compile(r"\bbb_[A-Za-z0-9_-]{16,256}"), "[redacted-key]"),
    (re.compile(r"\b(?:AKIA|ASIA)[A-Z0-9]{16}\b"), "[redacted-key]"),
    (
        re.compile(
            r"\b(\w{0,64}(?:password|passwd|secret|api_?key|access_?token))"
            r"""(["']?\s{0,4}[=:]\s{0,4}["']?)[^\s"',;&)]{1,256}""",
            re.IGNORECASE,
        ),
        r"\1\2[redacted]",
    ),
    # Shared with the Node SDK.
    (
        re.compile(r"[a-zA-Z0-9._%+-]{1,64}@[a-zA-Z0-9.-]{1,255}\.[a-zA-Z]{2,63}"),
        "[redacted-email]",
    ),
    (
        re.compile(
            r"\b(?:Bearer|token)\s{1,16}[A-Za-z0-9\-._~+/]{1,4096}={0,2}", re.IGNORECASE | re.ASCII
        ),
        "[redacted-token]",
    ),
    (re.compile(r"\b(?:\d[ -]{0,3}?){13,16}\b", re.ASCII), "[redacted-number]"),
)


def redact(text: str) -> str:
    for pattern, replacement in _PATTERNS:
        text = pattern.sub(replacement, text)
    return text
