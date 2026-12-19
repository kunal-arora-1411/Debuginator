"""Reading tracebacks, and turning them into the fingerprint errors are grouped by."""

from __future__ import annotations

import hashlib
import os
import re
import sys
import sysconfig
from collections import deque
from collections.abc import Iterable, Sequence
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


# Set by `init`: modules that are, or are not, the app's own code wherever they are installed.
# (module name, in app), most specific first.
_module_rules: tuple[tuple[str, bool], ...] = ()


def set_in_app_modules(include: Iterable[str], exclude: Iterable[str]) -> None:
    global _module_rules
    rules = [(name, True) for name in include] + [(name, False) for name in exclude]
    # The longest name is the most specific; between equals, the sort keeps `include` first.
    _module_rules = tuple(sorted(rules, key=lambda rule: -len(rule[0])))
    _module_rule.cache_clear()
    _module_of_file.cache_clear()


def is_in_app(file: str, module: str | None = None) -> bool:
    """False for the standard library, installed packages and this SDK: code the app's own
    developers did not write. `init`'s in_app_include and in_app_exclude come first."""
    if module is not None and _module_rules:
        rule = _module_rule(module)
        if rule is not None:
            return rule
    return _is_in_app_file(file)


@lru_cache(maxsize=4096)
def _module_rule(module: str) -> bool | None:
    for name, in_app in _module_rules:
        if module == name or module.startswith(name + "."):
            return in_app
    return None


@lru_cache(maxsize=1024)
def _module_of_file(file: str) -> str | None:
    """The name of the module loaded from a file. For a `logging` line, which knows only its file:
    the module is loaded by then, since it is running."""
    for name, module in list(sys.modules.items()):
        try:
            if getattr(module, "__file__", None) == file:
                return module_name(name, getattr(module, "__spec__", None))
        except Exception:  # a lazily loaded module may fail when looked at
            continue
    return None


@lru_cache(maxsize=4096)
def _is_in_app_file(file: str) -> bool:
    if file.startswith("<frozen"):
        return False
    if _INSTALLED_PACKAGES_RE.search(file):
        return False
    normalized = os.path.normcase(file)
    return not normalized.startswith((*_STDLIB_DIRS, _SDK_DIR))


def make_frame(
    function: str | None, file: str | None, line: int | None, module: object = None
) -> Frame:
    """`module` is the module's name, from its globals' `__name__`, if it is known. If not, and
    `init` was given module names, it is looked up from the file."""
    # The wire format requires non-empty names and a non-negative line.
    path = file or "<unknown>"
    name = module if isinstance(module, str) else None
    if name is None and _module_rules and file:
        name = _module_of_file(file)
    in_app = is_in_app(path, name)
    return Frame(function or "<unknown>", path, max(line or 0, 0), in_app)


def _frame_of(frame: FrameType, line: int | None) -> Frame:
    code = frame.f_code
    module = module_name(frame.f_globals.get("__name__"), frame.f_globals.get("__spec__"))
    return make_frame(code.co_name, code.co_filename, line, module)


def module_name(name: str | None, spec: object) -> str | None:
    """A module's real name. One started with `python -m orders.worker` runs as `__main__`, and only
    its spec still says `orders.worker`: without this, in_app_include would not match it."""
    if name == "__main__":
        spec_name = getattr(spec, "name", None)
        if isinstance(spec_name, str) and spec_name:
            return spec_name
    return name if isinstance(name, str) else None


def frames_of_error(error: BaseException) -> list[Frame]:
    """The error's frames, closest to the `raise` first (a traceback lists them the other way).

    Copies names and numbers out instead of keeping the traceback: a traceback keeps alive every
    local variable in every frame, such as request bodies and database sessions.
    """
    frames: deque[Frame] = deque(maxlen=MAX_FRAMES)  # when full, appendleft drops the outermost
    for frame, line in walk_tb(error.__traceback__):
        frames.appendleft(_frame_of(frame, line))
    return list(frames)


def caller_frame(frame: FrameType | None) -> Frame | None:
    """The first frame outside this SDK, starting from `frame` and going up."""
    while frame is not None:
        if not os.path.normcase(frame.f_code.co_filename).startswith(_SDK_DIR):
            return _frame_of(frame, frame.f_lineno)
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
