"""Run synthetic conversations through the live HTTP backend and inspect its durable records."""
import argparse
import re
import secrets
import time

import httpx

from app.core.config import Settings


def main():
    cli = argparse.ArgumentParser()
    cli.add_argument("--port", type=int, default=18764)
    args = cli.parse_args()
    settings = Settings.load()
    tag = secrets.token_hex(3)
    private_hint = "雾蓝纸船" + tag
    base = f"http://127.0.0.1:{args.port}"
    with httpx.Client(base_url=base, timeout=12, trust_env=False) as api:
        reader = {"Authorization": "Bearer " + settings.admin_token}
        writer = {"Authorization": "Bearer " + settings.ingest_token}

        def read(path):
            r = api.get("/v1/admin/" + path, headers=reader)
            r.raise_for_status()
            return r.json()

        def submit(kind, mid, sender, name, text, **extra):
            payload = dict(kind=kind, bot_id="fish", conversation_key=f"联调-{kind}-{tag}", message_id=mid,
                           sender_id=sender, display_name=name, text=text, **extra)
            def send():
                r = api.post("/v1/simulator/messages", json=payload, headers=writer)
                r.raise_for_status()
                return r.json()
            receipt = send()
            again = send()
            assert again["duplicate"] and again["run_id"] == receipt["run_id"]
            return receipt

        def answer(receipt):
            end = time.monotonic() + 170
            while time.monotonic() < end:
                run = read(f"runs/{receipt['run_id']}")
                if run["status"] == "failed":
                    raise RuntimeError(f"run {run['id']}: {run['error']}")
                if run["status"] == "simulated_delivered":
                    break
                time.sleep(.35)
            else:
                raise TimeoutError(f"run {receipt['run_id']}")
            events = [e["status"] for e in run["transitions"]]
            assert events[0] == "queued" and events[-2:] == ["pending_delivery", "simulated_delivered"]
            assert run["model"] == "kimi-k3" and run["usage"]["total_tokens"] > 0
            rows = read(f"conversations/{receipt['conversation_id']}/messages")
            replies = [m for m in rows if m["role"] == "assistant" and m["run_id"] == run["id"]]
            assert len(replies) == 1
            m = replies[0]
            assert not m["text"].lstrip().startswith(("{", "```")), "unexpected message envelope in visible reply"
            print(f"room={receipt['conversation_id']} run={run['id']} model={run['model']} "
                  f"tokens={run['usage']['total_tokens']} elapsed_ms={run['elapsed_ms']} "
                  f"status={run['status']} reply={m['text']}", flush=True)
            return m, run

        dm1 = submit("direct", "d1", "lin", "林禾", f"我给我的画取名“{private_hint}”。陪我说一句就好。")
        answer(dm1)
        dm2 = submit("direct", "d2", "lin", "林禾", "我刚才给画取的完整名字是什么？")
        msg, _ = answer(dm2)
        assert private_hint in msg["text"], "private conversation lost its prior turn"

        a = submit("group", "g1", "lin", "林禾", "我带了青枣。")
        assert read(f"runs/{a['run_id']}")["status"] == "skipped"
        b = submit("group", "g2", "lan", "阿岚", "我带了雪梨。小肥鱼，把我们俩带的水果列一下，格式用“人名：水果”。",
                   mentions=["fish"], reply_to="g1")
        msg, run = answer(b)
        pairs = re.sub(r"[\s*：:，,。\-]", "", msg["text"])
        assert "林禾青枣" in pairs and "阿岚雪梨" in pairs, "speaker attribution mismatch"
        assert private_hint not in msg["text"]
        included = run["context_trace"]["included"]
        assert f"message:{a['message_id']}" in included and f"message:{dm1['message_id']}" not in included
        c = submit("group", "g3", "lin", "林禾", "那阿岚带的是哪一种？只说水果名。", reply_to=msg["external_id"])
        followup, run = answer(c)
        assert "雪梨" in followup["text"] and run["reason"] == "reply_to_companion"
        for room_id in (dm1["conversation_id"], a["conversation_id"]):
            rooms = read(f"conversations?after={room_id - 1}&limit=1")
            assert rooms and rooms[0]["id"] == room_id
        print(f"Verified private room {dm1['conversation_id']}, group room {a['conversation_id']} and all five inbound events.")


if __name__ == "__main__":
    main()
