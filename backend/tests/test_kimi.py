import json

import httpx
import pytest

from app.utils import model_egress as egress
from app.stores.kimi import Kimi, ModelFailure


def gateway(chunks):
    def respond(request):
        assert request.url.path == "/v1/chat/completions"
        assert json.loads(request.content)["model"] == "kimi-k3"
        lines = [c if isinstance(c, str) else json.dumps(c) for c in chunks]
        return httpx.Response(200, text="".join("data: " + line + "\n\n" for line in lines))
    return Kimi("https://gateway.example/v1", "", "kimi-k3", httpx.MockTransport(respond))


def test_stream_only_accumulates_visible_answer():
    chunks = [{"id": "ok", "model": "kimi-k3", "choices": [{"delta": {"reasoning_content": "private"}}]},
              {"choices": [{"delta": {"content": "正文"}, "finish_reason": "stop"}]},
              {"choices": [], "usage": {"total_tokens": 9}}, "[DONE]"]
    client = gateway(chunks)
    try:
        with egress.authorized("synthetic_dialogue", [], lambda: None):
            answer = client.complete([])
        assert answer.text == "正文" and answer.usage == {"total_tokens": 9}
    finally:
        client.close()


@pytest.mark.parametrize("end,expected", [([], "gateway_interrupted"), (["[DONE]"], "gateway_incomplete_answer")])
def test_partial_stream_is_never_delivered(end, expected):
    client = gateway([{"model": "kimi-k3", "choices": [{"delta": {"content": "半句"}}]}, *end])
    try:
        with egress.authorized("synthetic_dialogue", [], lambda: None), pytest.raises(ModelFailure, match=expected):
            client.complete([])
    finally:
        client.close()
