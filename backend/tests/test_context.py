from dataclasses import replace

import pytest

from app.context_engine.budget import BudgetExceeded
from app.context_engine.builder import build
from app.context_engine.evaluation.datasets import examples
from app.context_engine.evaluation.runner import evaluate
from app.context_engine.policies import Policy


def test_context_cases():
    for result in evaluate():
        assert result["evidence_recall"] == result["speaker_accuracy"] == 1
        assert result["forbidden_count"] == result["duplicates"] == 0
        assert result["budget_ok"]


def test_required_text_never_silently_cut_and_remote_estimate_can_fit():
    turn = examples()[0].turn
    turn = replace(turn, current=replace(turn.current, text="测" * 1500))
    policy = Policy(group_input=1100)
    with pytest.raises(BudgetExceeded):
        build(turn, "小肥鱼", "v1", policy)
    bundle = build(turn, "小肥鱼", "v1", policy, estimate=lambda messages: 800)
    assert "测" * 1500 in bundle.messages[-1]["content"]
    assert bundle.trace["estimated_tokens"] == 800


def test_history_uses_plain_assistant_reply_and_excludes_later_messages():
    turn = examples()[0].turn
    assistant = replace(turn.history[0], role="assistant", text="原先的回答")
    later = replace(turn.history[1], seq=500)
    bundle = build(replace(turn, history=(assistant, later)), "小肥鱼", "v1")
    assert {"role": "assistant", "content": "原先的回答"} in bundle.messages
    assert "message:22" not in bundle.trace["included"]
