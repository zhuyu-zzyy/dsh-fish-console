"""Verify actual expression messages on consecutive live Kimi calls in an isolated run."""
import json
import sys
from time import monotonic
from hashlib import sha256
from alembic import command
from alembic.config import Config
from app.core.config import ROOT
from app.core.db import connect
from app.crud import runtime
from app.models.chat import Outbox
from app.models.emotion_dialogue import EmotionPin
from app.schemas.chat import InboundMessage
from app.schemas.emotion_dialogue import ConsentEdit
from app.schemas.identity import HomeEdit
from app.schemas.runtime import TaskRequest
from app.service.agent_settings import AgentSettings
from app.service.chat import ChatService
from app.service.emotion_events import EmotionEvents
from app.service.replies import ReplyService
from restore_drill import pg_url
from smoke_agent import empty_cluster
from start_emotion_dev import development_model, DIRECTORY


def compare_budget(chat, worker, bridge, sessions, sent):
    results = []
    for enabled in (False, True):
        room = "fixture-on" if enabled else "fixture-off"
        def send(mid, text, addressed=False):
            return chat.receive(InboundMessage(bot_id="test-fish",kind="group",conversation_key=room,sender_id="tester",
                display_name="合成测试者",message_id=mid,text=text,mentions=["test-fish"] if addressed else []))
        proof=send("proof","今天来试试纸船。")
        assert proof.status=="skipped"
        if enabled:
            key="run-"+str(proof.run_id)
            g=bridge.consent(key)
            bridge.consent(key,ConsentEdit(revision=0,stamp=g["stamp"],derive=True,expression=True))
        r=send("same","小鱼你真棒！请说一句鼓励的话。",True)
        offset=len(sent)
        start=monotonic()
        assert worker.step() and worker.step()
        elapsed=round((monotonic()-start)*1000)
        with sessions() as db:
            p=db.get(EmotionPin,r.run_id)
            results.append({"enabled":enabled,"elapsed_ms":elapsed,"appraisal":p.appraisal if p else None,
                            "wire":sent[offset:],"reply":db.get_one(Outbox,r.run_id).text})
    a,b=[x["wire"][0] for x in results]
    assert a["non_emotion_messages_sha256"]==b["non_emotion_messages_sha256"] and not a["expression"] and b["expression"]
    assert all(len(x["wire"])==1 for x in results)
    payload={"same_base_messages":True,"samples":results,"marginal_prompt_tokens":b["usage"]["prompt_tokens"]-a["usage"]["prompt_tokens"]}
    (ROOT.parent/"docs/evidence/emotion-stage3/paired-cost.json").write_text(json.dumps(payload,ensure_ascii=False,indent=2)+"\n")
    print([(x["wire"][0]["usage"],x["elapsed_ms"]) for x in results],payload["marginal_prompt_tokens"])


def main():
    with empty_cluster() as w:
        engine,s=connect(pg_url(w,"runtime_smoke"))
        m=development_model()
        sent=[]
        send=m._request
        async def inspect(payload):
            # Only the bounded public expression line and wire shape; never log history or role text.
            msgs=payload["messages"]
            hints=[x["content"] for x in msgs if x["role"]=="system" and x["content"].startswith("小鱼的模拟表达")]
            result=await send(payload)
            sent.append({"type":"appraisal" if "response_format" in payload else "generation",
                         "message_roles":[x["role"] for x in msgs], "expression":hints,
                         "non_emotion_messages_sha256":sha256(json.dumps([x for x in msgs if x["role"]!="system" or x["content"] not in hints],ensure_ascii=False,sort_keys=True).encode()).hexdigest(),
                         "public_persona_sha256":sha256(msgs[0]["content"].encode()).hexdigest(),
                         "elapsed_ms":result.elapsed_ms,"usage":result.usage})
            return result
        m._request=inspect
        try:
            with engine.begin() as c:
                cfg=Config(str(ROOT/"alembic.ini"))
                cfg.attributes["connection"]=c
                command.upgrade(cfg,"head")
            with s.begin() as c: runtime.save_capabilities(c,m.profile_key,json.loads((DIRECTORY/"capabilities.json").read_text()))
            settings=AgentSettings(s,"")
            settings.update("home",HomeEdit(revision=settings.state()["agent"]["revision"],name="合成陪伴区",enabled=True))
            chat=ChatService(s)
            h=ReplyService(s,m)
            h.runtime.emotions=b=EmotionEvents(s)
            if '--measure-context' in sys.argv:
                return compare_budget(chat,h,b,s,sent)
            def inbound(mid,text):
                return chat.receive(InboundMessage(bot_id="fixture",kind="direct",conversation_key="synthetic",
                                    message_id=mid,sender_id="reader",display_name="合成测试者",text=text))
            source=inbound("before","你好")
            for key in ("home","run-"+str(source.run_id)):
                grant=b.consent(key)
                b.consent(key,ConsentEdit(revision=0,stamp=grant["stamp"],derive=True,semantic=True,expression=True))
            assert h.step() and h.step()
            results=[]
            for i,text in enumerate(("原以为礼物空了，结果却发现一束花。","本来以为灯坏了，结果却突然亮起彩光。","我本来准备放弃，但朋友给了我很大鼓励。")):
                start=len(sent)
                r=inbound("new-"+str(i),text)
                assert h.step() and h.step()
                with s() as db:
                    pin=db.get_one(EmotionPin,r.run_id)
                    results.append({"text":text,"appraisal":pin.appraisal,"reply":db.get_one(Outbox,r.run_id).text,
                                    "wire":sent[start:]})
                if results[-1]["appraisal"]["route"]=="kimi":
                    assert results[-1]["wire"][-1]["expression"]
                    break
            # A genuine terminal business event establishes the home snapshot for the subsequent tool run.
            chat.submit_task(TaskRequest(request_id="seed",instruction="请只回复：准备好。"))
            assert h.step() and h.step()
            start=len(sent)
            task=chat.submit_task(TaskRequest(request_id="arithmetic",required_tool="add_numbers",instruction="请计算 17 加 25。"))
            assert h.step() and h.step()
            with s() as db:
                result=runtime.view(db,task.run_id)
                answer=db.get_one(Outbox,task.run_id).text
            wire=sent[start:]
            assert result["state"]=="completed" and len(wire)>=2 and "42" in answer
            assert len(wire[0]["expression"])==1 and all(x["expression"]==wire[0]["expression"] for x in wire)
            assert "tool" in wire[-1]["message_roles"]
            out={"semantic_inputs":results,"tool_run":{"rounds":result["rounds"],"tools":result["tools"],"wire":wire,"reply":answer}}
            target=ROOT.parent/"docs/evidence/emotion-stage3/runtime-wire.json"
            target.parent.mkdir(parents=True,exist_ok=True)
            target.write_text(json.dumps(out,ensure_ascii=False,indent=2)+"\n")
            print([(x["appraisal"]["route"],x["appraisal"]["elapsed_ms"]) for x in results],result["rounds"],answer)
        finally:
            engine.dispose()
            m.close()


if __name__=="__main__": main()
