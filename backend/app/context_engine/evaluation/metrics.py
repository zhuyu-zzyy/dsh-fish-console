import json

from app.context_engine.schemas import ContextBundle
from .datasets import Case


def score(case: Case, bundle: ContextBundle) -> dict:
    keys = bundle.trace["included"]
    selected = set(keys)
    speakers = {}
    for msg in bundle.messages:
        if msg["role"] == "user":
            content = json.loads(msg["content"])
            if "message_id" in content:
                speakers[content["message_id"]] = content["speaker_id"]
    return {"case": case.name, "evidence_recall": len(selected & case.expected) / len(case.expected),
            "forbidden_count": len(selected & case.excluded), "duplicates": len(keys) - len(selected),
            "speaker_accuracy": sum(speakers.get(k) == v for k, v in case.speakers.items()) / len(case.speakers),
            "budget_ok": bundle.trace["estimated_tokens"] <= bundle.trace["input_cap"]}
