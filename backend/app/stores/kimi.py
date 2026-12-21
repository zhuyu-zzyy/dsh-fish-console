import asyncio
from contextlib import suppress
from hashlib import sha256
import json

import httpx

from app.utils import model_egress as egress
from .model_stream import Completion as Completion, Decoder, ModelFailure


async def guarded(operation, control):
    task = asyncio.create_task(operation)
    try:
        while not task.done():
            if control:
                control.check()
            await asyncio.wait([task], timeout=0.1)
        if control:
            control.check()
        return task.result()
    finally:
        if not task.done():
            task.cancel()
            with suppress(asyncio.CancelledError):
                await task


class Kimi:
    def __init__(self, base_url, key, model, transport=None):
        base = base_url.rstrip("/") + "/"
        self.options = dict(
            base_url=base,
            headers={"Authorization": "Bearer " + key} if key else {},
            transport=transport,
            timeout=httpx.Timeout(35, connect=10),
            follow_redirects=False,
        )
        self.client = httpx.Client(**self.options)
        self.model = model
        self.profile_key = sha256(json.dumps([base, model, key, "chat-v1"]).encode()).hexdigest()
        self.can_estimate = True

    def close(self):
        self.client.close()

    def estimate(self, messages, control=None):
        egress.require("estimate", messages)
        if not self.can_estimate:
            return None

        async def request():
            async with httpx.AsyncClient(**self.options) as client:
                response = await client.post(
                    "tokenizers/estimate-token-count", json={"model": self.model, "messages": messages}, timeout=5
                )
                if response.status_code in (404, 405, 501):
                    self.can_estimate = False
                if response.is_success:
                    value = response.json()["data"]["total_tokens"]
                    if type(value) is int and value > 0:
                        return value

        try:
            return asyncio.run(guarded(request(), control))
        except (httpx.HTTPError, ValueError, KeyError, TypeError):
            return None

    def infer(self, messages, tools, output_limit, control, *, streaming=True, required_tool=None):
        egress.require("generate", messages, tools=tools)
        payload = {
            "model": self.model,
            "messages": messages,
            "stream": streaming,
            "reasoning_effort": "low",
            "max_tokens": output_limit,
        }
        if streaming:
            payload["stream_options"] = {"include_usage": True}
        if tools:
            choice = {"type": "function", "function": {"name": required_tool}} if required_tool else "auto"
            payload.update(tools=tools, tool_choice=choice)
        try:
            return asyncio.run(
                asyncio.wait_for(guarded(self._request(payload), control), timeout=None if control else 110)
            )
        except (httpx.ConnectError, httpx.ConnectTimeout, httpx.PoolTimeout) as error:
            raise ModelFailure("gateway_connection_failed", True) from error
        except (httpx.HTTPError, TimeoutError) as error:
            raise ModelFailure("gateway_outcome_unknown") from error
        except (ValueError, KeyError, TypeError, AttributeError) as error:
            raise ModelFailure("gateway_invalid_stream") from error

    def appraise(self, messages, schema, output_limit, timeout, control=None):
        egress.require("appraise", messages)
        payload = {"model": self.model, "messages": messages, "stream": False, "reasoning_effort": "low",
                   "max_tokens": output_limit, "response_format": {"type": "json_schema",
                   "json_schema": {"name": "emotion_advice", "strict": True, "schema": schema}}}
        try:
            return asyncio.run(asyncio.wait_for(guarded(self._request(payload), control), timeout=timeout))
        except (httpx.HTTPError, TimeoutError, ValueError, KeyError, TypeError, AttributeError) as error:
            raise ModelFailure("emotion_gateway_unavailable") from error

    async def _request(self, payload):
        decoder = Decoder(self.model)
        async with httpx.AsyncClient(**self.options) as client:
            async with client.stream("POST", "chat/completions", json=payload) as response:
                if not response.is_success:
                    code = response.status_code
                    raise ModelFailure(f"gateway_http_{code}", code == 429)
                if payload["stream"]:
                    ended = False
                    async for line in response.aiter_lines():
                        if not line.startswith("data:"):
                            continue
                        data = line[5:].strip()
                        if data == "[DONE]":
                            ended = True
                            break
                        decoder.accept(json.loads(data), True)
                    if not ended:
                        raise ModelFailure("gateway_interrupted")
                else:
                    decoder.accept(json.loads(await response.aread()), False)
        return decoder.result()

    def complete(self, messages):
        result = self.infer(messages, [], 4096, None)
        if result.calls:
            raise ModelFailure("unexpected_tool_call")
        return result
