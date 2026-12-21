"""Synthetic opt-in topic and appointment against the configured Kimi gateway. The QQ client is a MockTransport."""
from dataclasses import replace
from datetime import timedelta
import json
from secrets import token_hex
from time import monotonic

from alembic import command
from sqlalchemy import select
from app.core.config import ROOT
from app.core.version import build_id
from app.core.db import connect
from app.crud import runtime
from app.models.chat import Message, Outbox, ReplyRun
from app.models.companionship import CompanionTask
from app.models.cognition import CognitionConsent, CognitionUse
from app.service.companion_cognition import CognitionSettings
from app.service.emotion_events import EmotionEvents
from app.service.preference_memory import MemoryEngine
from app.service.replies import ReplyService
from app.stores.gateway_probe import probe
from app.utils.clock import now
from check_companion_topics_restore import migrate
from restore_drill import pg_url
from smoke_agent import empty_cluster
from start_emotion_dev import development_model
from test_companion_cognition import allow, one_topic, record, resume
from test_companion_scheduler import opts, schedule, due
from test_companion_topics import setup_topics
from test_emotion_dialogue import consent
from test_preference_memory import grant


class Observe:
    def __init__(self, gateway, marker, forbidden):
        self.gateway=gateway
        self.profile_key=gateway.profile_key
        self.calls=[]
        self.marker,self.forbidden=marker,forbidden

    @property
    def can_estimate(self):
        return self.gateway.can_estimate

    def estimate(self,messages,control):
        assert self.forbidden not in str(messages)
        value=self.gateway.estimate(messages,control)
        self.calls.append({"path":"estimate","count":value})
        return value

    def infer(self,messages,tools,output,control,**options):
        wire=json.dumps(messages,ensure_ascii=False)
        assert self.forbidden not in wire
        start=monotonic()
        result=self.gateway.infer(messages,tools,output,control,**options)
        self.calls.append({"path":"generation","model":result.model,"ms":round((monotonic()-start)*1000),
            "usage":result.usage,"approved_marker":self.marker in wire,"tool_results":sum(m["role"]=="tool" for m in messages),
            "tool_requests":[r.name for r in result.calls],"output_cap":output,"messages":len(messages),
            "shared_mood":any("选定话题延续的心情" in m["content"] for m in messages)})
        return result


def exercise(gateway):
    marker="柚帆"+token_hex(2).upper()
    forbidden="禁用资料"+token_hex(6)
    model=Observe(gateway,marker,forbidden)
    probes=[]
    gateway.client.event_hooks["request"].append(lambda req:probes.append(req.url.path))
    caps=probe(gateway.client,gateway.model)
    assert caps["features"]["native_tool_call"] and caps["features"]["tool_feedback"]
    with empty_cluster() as work:
        engine,sessions=connect(pg_url(work,"runtime_smoke"))
        migrate(engine,command.upgrade,"head")
        with sessions.begin() as tx:runtime.save_capabilities(tx,gateway.profile_key,caps)
        s,sharing,sends=setup_topics(sessions)
        def work_run():
            w=ReplyService(sessions,model,s.qq)
            w.runtime.emotions=EmotionEvents(sessions)
            w.runtime.proactive_gate=s.routing.gate
            assert w.step() and w.step()
        try:
            memory=MemoryEngine(sessions,"app");grant(memory,store=True,recall=True)
            item=record(memory,"合成项目的唯一验收代号为"+marker)
            record(memory,"合成项目未公开代号为"+forbidden)
            topic=one_topic(s,sharing);ctl=CognitionSettings(sessions,"app")
            bridge=EmotionEvents(sessions)
            from test_companion_topics import incoming, generate
            from test_runtime import Sequence, answer
            seed=incoming(s,"合成环境就绪");generate(s,Sequence(answer()))
            for key in ("home","run-"+str(seed.run_id)):
                consent(bridge,key,derive=True,expression=True,persist=True)
            allow(ctl,topic,item,mood=True)
            allow(ctl,"greeting:pet",item,topic_id=topic[6:],mood=True)
            pet=resume(s,topic,"小鱼你真棒！请只回复项目的唯一验收代号。")
            work_run()
            r=resume(s,topic,"小鱼你真棒！请实际调用 add_numbers 计算 137 加 286，拿到工具结果后只回复项目验收代号和算出的数字。","qq")
            work_run()
            with sessions() as db:
                a=db.get_one(Outbox,pet.run_id).text
                b=db.get_one(Outbox,r.run_id).text
            assert marker in a and marker in b and "423" in b
            assert any("add_numbers" in c.get("tool_requests",[]) for c in model.calls)
            assert any(c.get("shared_mood") and c.get("tool_results") for c in model.calls)

            # Advance only this fixture's speech clock to exercise the genuine a4 idle gate.
            opts(s,enabled=True,target="pet",topics=["fish"])
            with sessions.begin() as db:
                db.scalar(select(CognitionConsent).filter_by(target="greeting:pet")).since-=timedelta(minutes=9)
                for msg in db.scalars(select(Message).filter_by(role="user")):
                    msg.sent_at=msg.received_at=now()-timedelta(minutes=8)
            task=schedule(s,"pet")
            with sessions.begin() as db:
                job=db.get_one(CompanionTask,task["id"])
                job.kind="appointment";job.note="围绕已确认的项目验收代号，用代号称呼该项目，问下一阶段进展。"
            due(s,task["id"]);s.tick();work_run();s.tick()
            latest=s.state()["current_task"]
            assert latest["state"]=="pet_pending"
            s.window.latest=latest["run_id"];s.tick()
            with sessions() as db:
                greeting=db.get_one(Outbox,latest["run_id"]).text
                use=db.get_one(CognitionUse,latest["run_id"])
                assert use.context_id==r.message_id and use.feeling["origin_run"]==r.run_id
            assert marker in greeting
            allow(ctl,topic)
            before=len(model.calls)
            revoked=resume(s,topic,"如果无法取得项目代号就只说不知道，不要猜。")
            work_run()
            with sessions() as db:after=db.get_one(Outbox,revoked.run_id).text
            assert marker not in after and not any(c.get("approved_marker") for c in model.calls[before:])
            return {"build":build_id(),"gateway_model":gateway.model,"all_dialogue_and_memories":"synthetic","QQ_transport":"in-process fixture",
                "capability_requests":len(probes),"capabilities":caps["features"],"calls":model.calls,
                "desktop_answer":a,"qq_test_channel_answer":b,"greeting":greeting,"after_revocation":after,"greeting_used_selected_topic_and_persisted_mood":True,
                "fixture_sent_replies":len(sends),"live_qq_sends":0}
        finally:
            s.qq.close();engine.dispose()


if __name__=="__main__":
    model=development_model(ROOT/".runtime/companion-rc1")
    try: result=exercise(model)
    finally:model.close()
    (ROOT/".runtime/acceptance/rc1/kimi.json").write_text(json.dumps(result,ensure_ascii=False,indent=2)+"\n")
