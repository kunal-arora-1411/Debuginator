"""Reading tracebacks, and turning them into the fingerprint errors are grouped by."""

from __future__ import annotations

import hashlib
import os
import re
import sysconfig
from collections import deque
from collections.abc import Sequence
from dataclasses import dataclass
from functools import lru_cache
from traceback import walk_tb
from types import FrameType

# Frames kept per error, closest to the error first. A RecursionError has a thousand.
MAX_FRAMES = 50
# Frames hashed into a fingerprint. Must match DEFAULT_FINGERPRINT_DEPTH in the Node SDK.
FINGERPRINT_DEPTH = 10

_SDK_DIR = os.path.normcase(os.path.dirname(os.path.abspath(__file__))) + os.sep
_STDLIB_DIRS = tuple(
    os.path.normcase(path) + os.sep
    for path in {sysconfig.get_path("stdlib"), sysconfig.get_path("platstdlib")}
    if path
)
_INSTALLED_PACKAGES_RE = re.compile(r"[/\\](?:site|dist)-packages[/\\]")
_DIRECTORY_RE = re.compile(r"^.*[/\\]")


@dataclass(frozen=True, slots=True)
class Frame:
    function: str
    file: str
    line: int
    in_app: bool


@lru_cache(maxsize=4096)
def is_in_app(file: str) -> bool:
    """False for the standard library, installed packages and this SDK: code the app's own
    developers did not write."""
    if file.startswith("<frozen"):
        return False
    if _INSTALLED_PACKAGES_RE.search(file):
        return False
    normalized = os.path.normcase(file)
    return not normalized.startswith((*_STDLIB_DIRS, _SDK_DIR))


def make_frame(function: str | None, file: str | None, line: int | None) -> Frame:
    # The wire format requires non-empty names and a non-negative line.
    path = file or "<unknown>"
    return Frame(function or "<unknown>", path, max(line or 0, 0), is_in_app(path))


def frames_of_error(error: BaseException) -> list[Frame]:
    """The error's frames, closest to the `raise` first (a traceback lists them the other way).

    Copies names and numbers out instead of keeping the traceback: a traceback keeps alive every
    local variable in every frame, such as request bodies and database sessions.
    """
    frames: deque[Frame] = deque(maxlen=MAX_FRAMES)  # when full, appendleft drops the outermost
    for frame, line in walk_tb(error.__traceback__):
        frames.appendleft(make_frame(frame.f_code.co_name, frame.f_code.co_filename, line))
    return list(frames)


def caller_frame(frame: FrameType | None) -> Frame | None:
    """The first frame outside this SDK, starting from `frame` and going up."""
    while frame is not None:
        if not os.path.normcase(frame.f_code.co_filename).startswith(_SDK_DIR):
            return make_frame(frame.f_code.co_name, frame.f_code.co_filename, frame.f_lineno)
        frame = frame.f_back
    return None


def source_of(frames: Sequence[Frame]) -> Frame:
    """Where to say the error happened: the app's own code if it is on the stack.

    Python errors usually surface deep inside a library ("openai/_base_client.py"), which tells
    a developer nothing about which of their calls failed.
    """
    for frame in frames:
        if frame.in_app:
            return frame
    return frames[0] if frames else make_frame(None, None, None)


def compute_fingerprint(error_type: str, frames: Sequence[Frame], service: str) -> str:
    """The same calculation as `computeFingerprint` in packages/sdk-node/src/worker/fingerprint.ts.

    sdks/contract/fingerprints.json checks that both SDKs agree.
    """
    in_app = [frame for frame in frames if frame.in_app]
    hashed = (in_app or list(frames))[:FINGERPRINT_DEPTH]
    stack = "|".join(
        f"{frame.function}@{_DIRECTORY_RE.sub('', frame.file)}:{frame.line}" for frame in hashed
    )
    function = hashed[0].function if hashed else "<unknown>"
    material = f"{service}::{error_type}::{stack}::{function}"
    digest = hashlib.sha256(material.encode("utf-8", "surrogatepass")).hexdigest()
    return f"fp_{digest[:16]}"
