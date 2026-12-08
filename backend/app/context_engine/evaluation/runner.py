import json

from app.context_engine.builder import build
from .datasets import examples
from .metrics import score


def evaluate():
    return [score(case, build(case.turn, "小肥鱼", "evaluation")) for case in examples()]


if __name__ == "__main__":
    results = evaluate()
    print(json.dumps(results, ensure_ascii=False, indent=2))
    raise SystemExit(int(any(r["evidence_recall"] != 1 or r["forbidden_count"] or r["duplicates"]
                             or r["speaker_accuracy"] != 1 or not r["budget_ok"] for r in results)))
