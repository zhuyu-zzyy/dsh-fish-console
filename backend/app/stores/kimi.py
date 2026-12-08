import json
from dataclasses import dataclass
from time import monotonic

import httpx


class ModelFailure(Exception):
    def __init__(self, code: str, retryable: bool = False):
        super().__init__(code)
        self.retryable = retryable


@dataclass(frozen=True)
class Completion:
    text: str
    model: str
    provider_id: str | None
    usage: dict | None
    first_text_ms: int
    elapsed_ms: int


class Kimi:
    def __init__(self, base_url: str, key: str, model: str, transport=None):
        headers = {"Authorization": "Bearer " + key} if key else {}
        self.client = httpx.Client(base_url=base_url.rstrip("/") + "/", headers=headers, transport=transport,
                                   timeout=httpx.Timeout(35, connect=10), follow_redirects=False)
        self.model = model
        self.can_estimate = True

    def close(self):
        self.client.close()

    def estimate(self, messages: list[dict]) -> int | None:
        if not self.can_estimate:
            return None
        try:
            response = self.client.post("tokenizers/estimate-token-count", json={"model": self.model, "messages": messages}, timeout=5)
            if response.status_code in (404, 405, 501):
                self.can_estimate = False
            if response.is_success:
                value = response.json()["data"]["total_tokens"]
                if type(value) is int and value > 0:
                    return value
        except (httpx.HTTPError, ValueError, KeyError, TypeError):
            pass
        return None

    def complete(self, messages: list[dict]) -> Completion:
        request = {"model": self.model, "messages": messages, "stream": True, "reasoning_effort": "low",
                   "max_tokens": 4096, "stream_options": {"include_usage": True}}
        started = monotonic()
        chunks, usage, first, model, provider_id, finish, ended = [], None, None, None, None, None, False
        try:
            with self.client.stream("POST", "chat/completions", json=request) as response:
                if not response.is_success:
                    code = response.status_code
                    raise ModelFailure(f"gateway_http_{code}", code in (408, 429) or code >= 500)
                for line in response.iter_lines():
                    if monotonic() - started >= 110:
                        raise ModelFailure("gateway_deadline", True)
                    if not line.startswith("data:"):
                        continue
                    payload = line[5:].strip()
                    if payload == "[DONE]":
                        ended = True
                        break
                    event = json.loads(payload)
                    if event.get("error"):
                        raise ModelFailure("gateway_stream_error", True)
                    model = event.get("model") or model
                    provider_id = event.get("id") or provider_id
                    counts = event.get("usage")
                    if isinstance(counts, dict):
                        usage = {k: counts[k] for k in ("prompt_tokens", "completion_tokens", "total_tokens")
                                 if type(counts.get(k)) is int}
                    for choice in event.get("choices", []):
                        finish = choice.get("finish_reason") or finish
                        piece = choice.get("delta", {}).get("content")
                        if isinstance(piece, str) and piece:
                            if first is None and piece.strip():
                                first = round((monotonic() - started) * 1000)
                            chunks.append(piece)
        except httpx.HTTPError as error:
            raise ModelFailure("gateway_transport_error", True) from error
        except (ValueError, TypeError, AttributeError) as error:
            raise ModelFailure("gateway_invalid_stream") from error
        if not ended:
            raise ModelFailure("gateway_interrupted", True)
        if model != self.model:
            raise ModelFailure("gateway_model_mismatch")
        if finish != "stop" or first is None:
            raise ModelFailure("gateway_incomplete_answer")
        return Completion("".join(chunks).strip(), model, provider_id, usage, first,
                          round((monotonic() - started) * 1000))
