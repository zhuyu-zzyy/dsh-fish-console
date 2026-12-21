"""An outbound operation may use only the exact messages approved by its caller, on this execution context."""
from contextlib import contextmanager
from contextvars import ContextVar
from hashlib import sha256
import json

_current = ContextVar("fish_model_egress", default=None)
OPERATIONS = {"agent_reply":"generate", "agent_count":"estimate", "emotion_advice":"appraise",
              "synthetic_dialogue":"generate", "synthetic_advice":"appraise",
              "screen_preview":"generate", "synthetic_vision":"generate", "capability_probe":"probe"}


def fingerprint(messages, tools):
    return sha256(json.dumps([messages, list(tools)], ensure_ascii=False, separators=(",", ":"), sort_keys=True).encode()).digest()


@contextmanager
def authorized(purpose, messages, check, *, tools=()):
    check()
    token = _current.set((OPERATIONS[purpose], fingerprint(messages, tools)))
    try:
        yield
    finally:
        _current.reset(token)


def require(operation, messages, *, tools=()):
    if _current.get() != (operation, fingerprint(messages, tools)):
        raise PermissionError("model_egress_not_authorized")
