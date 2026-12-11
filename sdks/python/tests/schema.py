"""The JSON Schema that every SDK must follow. See sdks/contract/README.md."""

from __future__ import annotations

import json
from pathlib import Path
from typing import Any

from jsonschema import Draft7Validator

CONTRACT = Path(__file__).parents[2] / "contract"

_validator = Draft7Validator(
    json.loads((CONTRACT / "envelope-item.schema.json").read_text("utf-8"))
)


def check_item(item: dict[str, Any]) -> None:
    """Raises if BugBuster would not understand this item."""
    _validator.validate(item)
