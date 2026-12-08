"""Decode the OpenAI-compatible wire format; only public assistant text and typed tool calls leave this module."""

import re
from dataclasses import dataclass
from time import monotonic

from app.schemas.runtime import ToolCall


class ModelFailure(Exception):
    def __init__(self, code, retryable=False):
        super().__init__(code)
        self.retryable = retryable


@dataclass(frozen=True)
class Completion:
    text: str
    model: str
    provider_id: str | None
    usage: dict | None
    first_text_ms: int | None
    elapsed_ms: int
    calls: tuple[ToolCall, ...] = ()


class Decoder:
    def __init__(self, expected):
        self.expected = expected
        self.started = monotonic()
        self.model = self.provider_id = self.usage = self.finish = self.first = None
        self.chunks = []
        self.calls = {}
        self.size = 0

    def accept(self, frame, streamed):
        if not isinstance(frame, dict) or frame.get("error"):
            raise ModelFailure("gateway_stream_error")
        self.model = frame.get("model") or self.model
        self.provider_id = frame.get("id") or self.provider_id
        usage = frame.get("usage")
        if isinstance(usage, dict):
            self.usage = {
                k: usage[k]
                for k in ("prompt_tokens", "completion_tokens", "total_tokens")
                if type(usage.get(k)) is int and usage[k] >= 0
            }
        for choice in frame.get("choices", []):
            if choice.get("index", 0) != 0:
                raise ModelFailure("gateway_invalid_choice")
            self.finish = choice.get("finish_reason") or self.finish
            delta = choice.get("delta" if streamed else "message") or {}
            piece = delta.get("content")
            if isinstance(piece, str) and piece:
                self.size += len(piece)
                if self.first is None and piece.strip():
                    self.first = round((monotonic() - self.started) * 1000)
                self.chunks.append(piece)
            for index, part in enumerate(delta.get("tool_calls") or []):
                position = part.get("index", index)
                if (
                    type(position) is not int
                    or not 0 <= position < 16
                    or part.get("type", "function") not in ("function", None)
                ):
                    raise ModelFailure("gateway_invalid_tool_call")
                record = self.calls.setdefault(position, ["", "", ""])
                function = part.get("function") or {}
                for i, fragment in enumerate((part.get("id"), function.get("name"), function.get("arguments"))):
                    if fragment is not None:
                        if not isinstance(fragment, str):
                            raise ModelFailure("gateway_invalid_tool_call")
                        record[i] += fragment
                        self.size += len(fragment)
                if len(record[2].encode()) > 16384:
                    raise ModelFailure("tool_arguments_too_large")
            if self.size > 131072:
                raise ModelFailure("gateway_response_too_large")

    def result(self):
        if self.model != self.expected:
            raise ModelFailure("gateway_model_mismatch")
        calls = tuple(ToolCall(*value) for _, value in sorted(self.calls.items()))
        if calls:
            if (
                self.finish != "tool_calls"
                or sorted(self.calls) != list(range(len(calls)))
                or len({call.id for call in calls}) != len(calls)
                or any(
                    not re.fullmatch(r"[A-Za-z0-9_.:-]{1,160}", call.id)
                    or not re.fullmatch(r"[A-Za-z0-9_-]{1,64}", call.name)
                    for call in calls
                )
            ):
                raise ModelFailure("gateway_invalid_tool_call")
        elif self.finish != "stop" or self.first is None:
            raise ModelFailure("gateway_incomplete_answer")
        return Completion(
            "".join(self.chunks).strip(),
            self.model,
            self.provider_id,
            self.usage,
            self.first,
            round((monotonic() - self.started) * 1000),
            calls,
        )
