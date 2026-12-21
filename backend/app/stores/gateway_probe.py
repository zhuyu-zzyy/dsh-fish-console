"""Fixed public capability challenges. No conversation, role or memory is read by this adapter."""

import json
import secrets
from datetime import UTC, datetime

import httpx
from app.utils import model_egress as egress


def probe(client: httpx.Client, model: str) -> dict:
    checked = {}
    evidence = {}

    def check(name, body, validate, url="chat/completions"):
        try:
            # The probe constructs every challenge locally and accepts no user content.
            with egress.authorized("capability_probe", body["messages"], lambda: None, tools=body.get("tools", [])):
                egress.require("probe", body["messages"], tools=body.get("tools", []))
                response = client.post(url, json={"model": model, **body}, timeout=35)
            status = response.status_code
            if response.is_success:
                supported = bool(validate(response))
            elif status in (400, 404, 405, 422, 501):
                supported = False
            else:
                supported = None
            checked[name] = supported
            evidence[name] = {"http": status, "confirmed": supported}
            return response
        except (httpx.HTTPError, ValueError, TypeError, KeyError, IndexError):
            checked[name] = None
            evidence[name] = {"confirmed": None, "error": "inconclusive"}
            return None

    def streamed(response):
        frames = [line[5:].strip() for line in response.text.splitlines() if line.startswith("data:")]
        if not frames or frames[-1] != "[DONE]":
            return False
        chunks = [json.loads(line) for line in frames[:-1]]
        return (
            any(c.get("model") == model for c in chunks)
            and any(k.get("delta", {}).get("content") for c in chunks for k in c.get("choices", []))
            and any(k.get("finish_reason") == "stop" for c in chunks for k in c.get("choices", []))
        )

    public = [{"role": "user", "content": "Reply with OK."}]
    check(
        "streaming", {"messages": public, "stream": True, "max_tokens": 512, "reasoning_effort": "low"}, streamed
    )
    marker = "F" + secrets.token_hex(5)
    schema = {
        "type": "object",
        "properties": {"marker": {"type": "string", "enum": [marker]}},
        "required": ["marker"],
        "additionalProperties": False,
    }
    check(
        "structured_output",
        {
            "messages": [
                {
                    "role": "user",
                    "content": "Return a JSON object with the marker required by the response schema.",
                }
            ],
            "response_format": {
                "type": "json_schema",
                "json_schema": {"name": "probe", "strict": True, "schema": schema},
            },
            "max_tokens": 512,
            "reasoning_effort": "low",
        },
        lambda r: json.loads(r.json()["choices"][0]["message"]["content"]) == {"marker": marker},
    )

    fn = {
        "type": "function",
        "function": {
            "name": "public_probe",
            "description": "Read a synthetic test marker.",
            "parameters": {"type": "object", "properties": {}, "additionalProperties": False},
        },
    }
    messages = [
        {"role": "user", "content": "Call public_probe now. Once you have its result reply only with its marker."}
    ]
    first = check(
        "native_tool_call",
        {"messages": messages, "tools": [fn], "tool_choice": "auto", "max_tokens": 768, "reasoning_effort": "low"},
        lambda r: (
            r.json()["choices"][0]["finish_reason"] == "tool_calls"
            and r.json()["choices"][0]["message"]["tool_calls"][0]["function"]["name"] == "public_probe"
        ),
    )
    if checked["native_tool_call"]:
        msg = first.json()["choices"][0]["message"]
        calls = msg["tool_calls"]
        assistant = {"role": "assistant", "content": msg.get("content") or "", "tool_calls": calls}
        marker = "R" + secrets.token_hex(6)
        feedback = {"role": "tool", "tool_call_id": calls[0]["id"], "content": json.dumps({"marker": marker})}
        check(
            "tool_feedback",
            {
                "messages": [*messages, assistant, feedback],
                "tools": [fn],
                "max_tokens": 768,
                "reasoning_effort": "low",
            },
            lambda r: marker in r.json()["choices"][0]["message"]["content"],
        )
    else:
        checked["tool_feedback"] = None
    check(
        "named_tool_choice",
        {
            "messages": public,
            "tools": [fn],
            "tool_choice": {"type": "function", "function": {"name": "public_probe"}},
            "reasoning_effort": "low",
            "max_tokens": 768,
        },
        lambda r: (
            r.json()["choices"][0]["finish_reason"] == "tool_calls"
            and r.json()["choices"][0]["message"]["tool_calls"][0]["function"]["name"] == "public_probe"
        ),
    )
    check(
        "token_estimate",
        {"messages": public},
        lambda r: type(r.json()["data"]["total_tokens"]) is int and r.json()["data"]["total_tokens"] > 0,
        "tokenizers/estimate-token-count",
    )
    return {"model": model, "checked_at": datetime.now(UTC).isoformat(), "features": checked, "evidence": evidence}
