"""Copies the extra data on a log line, as in `logger.info("paid", extra={"order": 42})`, into
plain JSON of a limited size, with passwords and the like hidden.

It copies, because the app may change the data before it is sent, and because keeping it could keep
a whole request in memory. Follows the Node SDK's packages/sdk-node/src/worker/sanitize-fields.ts.
"""

from __future__ import annotations

import math
import re
from collections.abc import Mapping
from datetime import date, time, timedelta
from decimal import Decimal
from enum import Enum
from functools import lru_cache
from itertools import islice, pairwise
from pathlib import PurePath
from typing import Any
from uuid import UUID

# For one log line, in total. The backend replaces anything past 16 KB of UTF-8.
MAX_FIELDS_CHARS = 8 * 1024
MAX_STRING_CHARS = 1024
MAX_DEPTH = 4
MAX_ITEMS = 50
# Past this, JavaScript cannot hold a whole number exactly.
MAX_SAFE_INTEGER = 2**53 - 1

_TEXT_TYPES = (date, time, timedelta, Decimal, UUID, PurePath)  # a datetime is a date

# Whole words of a key, so that "className" does not match "ssn", or "maxTokens" match "token".
_SENSITIVE_WORDS = frozenset(
    [
        *("pass", "password", "passwd", "passphrase", "secret", "secrets", "token", "apikey"),
        *("authorization", "cookie", "cookies", "credential", "credentials", "privatekey", "ssn"),
    ]
)
_SENSITIVE_PAIRS = frozenset({("api", "key"), ("private", "key")})
# Clear enough to match inside a longer word, such as "dbpassword".
_SENSITIVE_RE = re.compile(
    "password|passwd|passphrase|credential|authorization|apikey", re.IGNORECASE
)
_WORD_RE = re.compile(r"[A-Z]+(?![a-z])|[A-Z]?[a-z0-9]+")  # "dbAPIKey" is db, API, Key


def copy_fields(fields: Mapping[str, Any]) -> dict[str, Any]:
    return copy_fields_sized(fields)[0]


def copy_fields_sized(fields: Mapping[str, Any]) -> tuple[dict[str, Any], int]:
    """The copy, and about how many characters it takes, counted while copying."""
    copier = _Copier()
    copied = copier.copy(fields, 0)
    return (copied if isinstance(copied, dict) else {}), MAX_FIELDS_CHARS - copier.room


class _Copier:
    def __init__(self) -> None:
        self.room = MAX_FIELDS_CHARS

    def copy(self, value: Any, depth: int) -> Any:
        try:
            copied = self._copy(value, depth)
        except Exception:  # some objects fail when they are so much as looked at
            copied = "[unreadable]"
        self.room -= len(copied) if isinstance(copied, str) else 8
        return copied

    def _copy(self, value: Any, depth: int) -> Any:
        if value is None or isinstance(value, bool):
            return value
        if isinstance(value, Enum):
            return self._copy(value.value, depth)
        if isinstance(value, str):
            return value[: max(0, min(MAX_STRING_CHARS, self.room))]
        if isinstance(value, int):
            return value if abs(value) <= MAX_SAFE_INTEGER else str(value)
        if isinstance(value, float):
            return value if math.isfinite(value) else str(value)
        if isinstance(value, _TEXT_TYPES):
            return str(value)
        if isinstance(value, Mapping):
            return self._copy_mapping(value, depth) if depth < MAX_DEPTH else "[dict]"
        if isinstance(value, (list, tuple, set, frozenset)):
            if depth >= MAX_DEPTH:
                return "[list]"
            items = islice(value, MAX_ITEMS)
            return [self.copy(item, depth + 1) for item in items if self.room > 0]
        # Anything else could be slow to print, such as a database row that loads itself, or
        # private, such as a request.
        return f"<{type(value).__name__}>"

    def _copy_mapping(self, value: Mapping[Any, Any], depth: int) -> dict[str, Any]:
        copied: dict[str, Any] = {}
        for key, item in islice(value.items(), MAX_ITEMS):
            if self.room <= 0:
                break
            name = str(self.copy(key, depth))
            copied[name] = "[redacted]" if is_sensitive(name) else self.copy(item, depth + 1)
        return copied


@lru_cache(maxsize=1024)
def is_sensitive(key: str) -> bool:
    """Whether a key's name says that its value is a secret."""
    if _SENSITIVE_RE.search(key):
        return True
    words = [word.lower() for word in _WORD_RE.findall(key)]
    return not (_SENSITIVE_WORDS.isdisjoint(words) and _SENSITIVE_PAIRS.isdisjoint(pairwise(words)))
