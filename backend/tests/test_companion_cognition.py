"""Treat records as private inputs. Check the actual estimator, tool turns and delivery boundaries."""
from concurrent.futures import ThreadPoolExecutor
from dataclasses import replace
import json
from uuid import uuid4

import httpx
import pytest
from sqlalchemy import func, select

from app.context_engine import builder, profiles
from app.context_engine.budget import BudgetExceeded
from app.context_engine.policies import Policy
from app.crud import jobs
from app.domain.conversation import MessageConflict
from app.models.chat import Message, Outbox, ReplyRun
from app.models.cognition import CognitionUse
from app.models.companion_topics import TopicTurn
from app.models.emotion import EmotionLog
from app.models.emotion_dialogue import EmotionPin
from app.models.memory import MemoryEvidence
from app.schemas.cognition import ConsentChange
from app.schemas.memory import CreatePreference, EditPreference
from app.schemas.sources import HistoryLine, Material, Turn
from app.service.agent_runtime import Control
from app.service.companion_cognition import CognitionSettings
from app.service.emotion_events import EmotionEvents
from app.service.preference_memory import MemoryEngine
from app.service.replies import ReplyService
from app.stores.kimi import Kimi
from app.utils import model_egress
from test_companion_scheduler import due, schedule
from test_companion_topics import change, generate, incoming, native, setup_topics
from test_desktop_input import entry
from test_emotion_dialogue import consent
from test_identity import qq
from test_preference_memory import grant, receive
from test_runtime import Sequence, addition, answer


def allow(settings, target, *items, mood=False, topic_id=None):
    view = settings.read()
    choice = next(t for t in view["targets"] if t["target"] == target)
    return settings.save(ConsentChange(scope=view["scope"], revision=choice["revision"], target=target,
                         memories={r["id"]:r["version"] for r in items}, mood=mood, topic_id=topic_id))


def record(engine, value, kind="milestone"):
    return engine.add(CreatePreference(grant=engine.state()["grant"], kind=kind, value=value))


def one_topic(s, sharing):
    change(sharing, True)
    native(s, "新建话题 合成项目验收")
    generate(s, Sequence(answer()))
    return "topic:" + sharing.read()["topics"][0]["id"]


def resume(s, target, text, side="pet"):
    send = native if side == "pet" else incoming
    return send(s, "续聊 " + target.split(":")[1] + " " + text)


@pytest.fixture
def companion(database):
    _, db = database
    s, sharing, sent = setup_topics(db)
    engine = MemoryEngine(db, "app")
    grant(engine, store=True, recall=True)
    try:
        yield s, sharing, sent, engine, CognitionSettings(db, "app")
    finally:
        s.qq.close()


@pytest.mark.parametrize("side", ["pet", "qq"])
def test_only_selected_confirmed_current_memory_enters_topic(companion, side):
    s, share, _, mem, ctl = companion
    item = record(mem, "合成项目代号橙帆")
    other = record(mem, "合成项目代号灰沙")
    target = one_topic(s, share)
    resume(s, target, "查询项目进度", side)
    m = Sequence(answer()); generate(s, m)
    assert all(secret not in str(m.inputs) for secret in ("橙帆","灰沙"))
    first = allow(ctl, target, item)
    assert allow(ctl, target, item) == first
    reply = resume(s, target, "查询项目进度", side)
    m = Sequence(answer(addition()), replace(answer(),text="衍生的橙帆回复")); generate(s, m)
    for wire, _, _ in m.inputs:
        assert "橙帆" in str(wire) and "灰沙" not in str(wire)
        assert all(p["role"]=="user" for p in wire if "橙帆" in p["content"])
    assert [v["role"] for v in m.inputs[1][0][-2:]] == ["assistant","tool"]
    with s.sessions() as db:
        assert db.get_one(CognitionUse,reply.run_id).memories == {item["id"]:1}
        assert not db.get(MemoryEvidence,reply.run_id)
    allow(ctl, target)
    resume(s, target, "查询项目进度", side)
    m = Sequence(answer()); generate(s, m)
    assert "橙帆" not in str(m.inputs) and other["value"] not in str(m.inputs)


@pytest.mark.parametrize("operation", ["revoke_topic","revoke_source","edit","delete","revoke_purpose"])
def test_revocation_during_tool_round(companion, operation):
    s, share, _, mem, ctl=companion
    item=record(mem,"项目合成蓝舟")
    target=one_topic(s,share);allow(ctl,target,item)
    reply=resume(s,target,"项目进度？"+"x"*3200)
    m=Sequence(answer(addition()),answer()); host=ReplyService(s.sessions,m,s.qq).runtime
    with s.sessions.begin() as db: lease=jobs.claim(db,db.get_one(ReplyRun,reply.run_id))
    _,n,d=host.next_action(reply.run_id,lease)
    assert not host.infer(reply.run_id,lease,n,Control(s.sessions,reply.run_id,d))
    assert any("蓝舟" in str(w) for w in m.estimates) and len(m.inputs)==1
    if operation=="revoke_topic":change(share,False);change(share,True)
    elif operation=="revoke_source":grant(mem);grant(mem,store=True,recall=True)
    elif operation=="revoke_purpose":allow(ctl,target);allow(ctl,target,item)
    else:mem.change(item["id"], EditPreference(version=1,action=operation,value="项目新值" if operation=="edit" else None))
    before=len(m.estimates)
    host.execute(reply.run_id,lease)
    assert len(m.inputs)==1 and len(m.estimates)==before
    assert s.chat.run(reply.run_id).error in {"topic_authorization_changed","cognition_authorization_changed"}


@pytest.mark.parametrize("channel", ["pet","qq"])
def test_channel_greeting_uses_authorized_relevant_record_only_and_rechecks_before_delivery(companion,channel):
    s,share,sent,mem,ctl=companion
    change(share,True)
    milestone=record(mem,"项目验收金羽")
    unrelated=record(mem,"测试甜汤","food")
    allow(ctl,"greeting:"+channel,milestone,unrelated)
    task=schedule(s,channel);due(s,task["id"]);s.tick()
    m=Sequence(replace(answer(), text="项目验收金羽，今天要继续吗？"))
    generate(s,m)
    assert len(m.inputs)==1 and m.inputs[0][1]==[] and m.inputs[0][2]<=512
    assert "金羽" in str(m.inputs) and "甜汤" not in str(m.inputs)
    mem.change(milestone["id"],EditPreference(action="delete",version=1))
    s.tick()
    done=s.state()["tasks"][0]
    assert done["state"]=="cancelled" and done["error"]=="cognition_authorization_changed" and not sent


def test_blocked_before_retrieval_estimate_and_generation(companion, monkeypatch):
    from app.service import companion_cognition as service
    s,_,sent,mem,ctl=companion
    allow(ctl,"greeting:qq",record(mem,"项目合成红杉"))
    reads=[]
    monkeypatch.setattr(service,"ranked_materials",lambda *a,**kw:reads.append(1))
    t=schedule(s,"qq");due(s,t["id"])
    from test_companion_scheduler import opts
    opts(s,do_not_disturb=True)
    s.tick();m=Sequence()
    assert not ReplyService(s.sessions,m,s.qq).step()
    assert not reads and not m.estimates and not m.inputs and not sent


def test_no_owner_material_for_other_principals(companion):
    s,share,_,mem,ctl=companion
    target=one_topic(s,share);allow(ctl,target,record(mem,"项目杉果"))
    for kind,user,official in [("C2C_MESSAGE_CREATE","guest",True),("GROUP_AT_MESSAGE_CREATE","owner",True),
                                ("C2C_MESSAGE_CREATE","owner",False)]:
        r=qq(s.chat,kind,uuid4().hex,user,"续聊 "+target[6:]+" 项目进度？",official=official)
        m=Sequence(answer());w=ReplyService(s.sessions,m,s.qq)
        while w.step():pass
        assert "杉果" not in str([m.inputs,m.estimates])
        with s.sessions() as db:assert db.get(CognitionUse,r.run_id) is None


def test_explicit_fact_intake_source_dedup_and_new_permission(companion):
    s,_,_,mem,_=companion
    grant(mem,extract=True,store=True,recall=True,automatic=True)
    incoming(s,"记住里程碑：尚未同意提交")
    assert not mem.state()["records"]
    grant(mem,extract=True,store=True,recall=True,automatic=True,facts=True)
    mid=uuid4().hex
    with ThreadPoolExecutor(2) as pool:
        replies=list(pool.map(lambda _:receive(s.chat,"C2C_MESSAGE_CREATE",mid,"记住里程碑：合成项目启航"),range(2)))
    assert len({r.run_id for r in replies})==1
    head,=mem.state()["records"]
    assert head["kind"]=="milestone" and head["state"]=="candidate"
    assert mem.detail(head["id"])["source"]["message_id"]==mid
    assert mem.change(head["id"],EditPreference(version=1,action="confirm"))["version"]==2
    assert mem.change(head["id"],EditPreference(version=2,action="delete"))["state"]=="deleted"


def test_cross_channel_mood_uses_persisted_local_observation_once_and_revokes(companion):
    s,share,_,_,ctl=companion
    target=one_topic(s,share)
    seed=incoming(s,"准备授权");generate(s,Sequence(answer()))
    bridge=EmotionEvents(s.sessions)
    for key in ("home","run-"+str(seed.run_id)):
        consent(bridge,key,derive=True,expression=True,persist=True)
    allow(ctl,target,mood=True)
    msg=entry(s.sessions,"续聊 "+target[6:]+" 小鱼你真棒！")
    origin=s.chat.receive_desktop(msg)
    h=ReplyService(s.sessions,Sequence(answer()),s.qq);h.runtime.emotions=bridge;assert h.step() and h.step()
    assert s.chat.receive_desktop(msg).run_id==origin.run_id
    r=resume(s,target,"请核对计算",side="qq")
    m=Sequence(answer(addition()),answer())
    h=ReplyService(s.sessions,m,s.qq);h.runtime.emotions=EmotionEvents(s.sessions);assert h.step() and h.step()
    hints=[[p["content"] for p in batch[0] if "选定话题延续的心情" in p["content"]] for batch in m.inputs]
    assert hints[0] and hints[0]==hints[1] and '"total":7' in str(m.inputs[1][0])
    with s.sessions() as db:
        pin=db.get_one(EmotionPin,origin.run_id)
        use=db.get_one(CognitionUse,r.run_id)
        assert use.feeling["origin_run"]==origin.run_id and pin.snapshot["mood"]==use.feeling["mood"]
        assert db.scalar(select(func.count()).select_from(EmotionLog).where(EmotionLog.kind=="praise"))==1
    consent(bridge,"home",derive=False,expression=False,persist=False)
    resume(s,target,"再次计算",side="qq");m=Sequence(answer());h=ReplyService(s.sessions,m,s.qq)
    h.runtime.emotions=bridge;assert h.step() and h.step()
    assert "选定话题延续的心情" not in str(m.inputs)


def test_budget_profiles_exclude_unaffordable_optional_sources_and_protect_request():
    for what in profiles.PROFILES.values():
        line=HistoryLine(5,1,5,"now","user","owner","主人","项目",None)
        optional=tuple(Material("memory",str(i),1,"owner",1,True,"项目"+str(i)+"蓝"*90,i) for i in range(5))
        bundle=builder.build(Turn("direct",line,(),optional),"角色","v",Policy(direct_input=1024),profile=what)
        assert bundle.trace["estimated_tokens"]<=1024
        assert bundle.trace["source_caps"]==what.describe(1024)["source_caps"]
        assert len(bundle.trace["omitted"])>=4
        assert bundle.messages[-1]["role"]=="user" and "项目" in bundle.messages[-1]["content"]
    with pytest.raises(BudgetExceeded):
        builder.build(Turn("direct",line,()),"首要角色"*3000,"v",Policy(direct_input=1024),profile=what)


def test_greeting_may_use_one_fresh_owner_input_and_mood_only_by_explicit_topic(companion):
    from datetime import timedelta
    from app.models.cognition import CognitionConsent
    s,share,_,_,ctl=companion
    target=one_topic(s,share)
    bridge=EmotionEvents(s.sessions)
    consent(bridge,"home",derive=True,expression=True,persist=True)
    allow(ctl,"greeting:pet",topic_id=target[6:],mood=True)
    real=resume(s,target,"小鱼你真棒！进度标记为青贝。")
    m=Sequence(answer());w=ReplyService(s.sessions,m,s.qq);w.runtime.emotions=bridge
    assert w.step() and w.step()
    native(s,"普通私聊不共享灰果");generate(s,Sequence(answer()))
    # Move the fixture's speech and consent times together, past the deterministic idle gate.
    delta=timedelta(minutes=8)
    with s.sessions.begin() as db:
        for row in db.scalars(select(Message).where(Message.role=="user")):
            row.sent_at-=delta;row.received_at-=delta
        db.scalar(select(CognitionConsent).filter_by(target="greeting:pet")).since-=delta
    job=schedule(s,"pet");due(s,job["id"]);s.tick()
    m=Sequence(answer());w=ReplyService(s.sessions,m,s.qq);w.runtime.emotions=bridge;w.runtime.proactive_gate=s.routing.gate
    assert w.step() and w.step()
    wire=str(m.inputs[0][0]);assert "青贝" in wire and "灰果" not in wire and "选定话题延续的心情" in wire
    with s.sessions() as db:
        use=db.scalar(select(CognitionUse).filter_by(target="greeting:pet"))
        assert use.context_id==real.message_id and use.feeling["origin_run"]==real.run_id
    change(share,False);s.tick()
    assert s.state()["tasks"][0]["error"]=="cognition_authorization_changed"


@pytest.mark.parametrize("channel",["pet","qq"])
def test_delivered_derived_question_cannot_be_reimported_as_topic_history(companion,channel):
    s,share,_,mem,ctl=companion
    change(share,True)
    allow(ctl,"greeting:"+channel,record(mem,"项目合成白鹭"))
    job=schedule(s,channel);due(s,job["id"]);s.tick()
    m=Sequence(replace(answer(),text="衍生白鹭问候"));generate(s,m);s.tick()
    if channel=="pet":
        s.window.latest=s.state()["current_task"]["run_id"];s.tick()
    topic=share.read()["topics"][0]
    allow(ctl,"greeting:"+channel)
    resume(s,"topic:"+topic["id"],"接着聊聊吧",side="qq" if channel=="pet" else "pet")
    m=Sequence(answer());generate(s,m)
    assert "衍生白鹭" not in str([m.inputs,m.estimates]) and "task_state" in str(m.inputs)


def test_late_quote_quarantines_derived_preference_and_original_evidence(companion):
    from test_companion_topics import task_topic
    s,sharing,_,mem,ctl=companion
    topic=task_topic(s,sharing,"qq")
    grant(mem,store=True,recall=True,extract=True,automatic=True)
    with s.sessions() as db: ref=db.get_one(Message,topic["question_id"]).external_id
    mid=uuid4().hex
    original=receive(s.chat,"C2C_MESSAGE_CREATE",mid,"我喜欢吃合成枫糕")
    generate(s,Sequence(answer()))
    item,=mem.state()["records"]
    item=mem.change(item["id"],EditPreference(version=1,action="confirm"))
    allow(ctl,"topic:"+topic["id"],item)
    replay=receive(s.chat,"C2C_MESSAGE_CREATE",mid,"我喜欢吃合成枫糕",quoted=ref)
    assert replay.duplicate and replay.run_id==original.run_id
    assert item["id"] not in [m["id"] for m in ctl.read()["memories"]]
    resume(s,"topic:"+topic["id"],"我的饮食偏好是什么？",side="pet")
    m=Sequence(answer());generate(s,m)
    assert "枫糕" not in str([m.inputs,m.estimates])
    incoming(s,"我的饮食偏好是什么？");m=Sequence(answer());generate(s,m)
    assert "枫糕" not in str(m.inputs)


def test_duplicate_caption_ack_does_not_generate_extract_or_apply_more_emotion(companion):
    from app.crud import identity
    from app.schemas.desktop import CaptionReceipt
    from app.service.desktop import Desktop
    from test_desktop import select_room
    s,share,_,mem,ctl=companion
    target=one_topic(s,share)
    seed=incoming(s,"准备独立情绪授权");generate(s,Sequence(answer()))
    events=EmotionEvents(s.sessions)
    consent(events,"run-"+str(seed.run_id),derive=True,expression=True,persist=True)
    allow(ctl,target,record(mem,"项目记录银杉"))
    desk=Desktop(s.sessions,"app",s.window,chat=s.chat)
    select_room(desk,source="owner_qq",scale=50,voice=False)
    feed=desk.live();feed.collect()
    r=resume(s,target,"小鱼你真棒！项目进度？","qq")
    m=Sequence(answer());w=ReplyService(s.sessions,m,s.qq);w.runtime.emotions=events
    assert w.step() and w.step()
    packet,=[p for p in feed.collect() if p.get("message_id") and p["run"]==r.run_id]
    def totals():
        with s.sessions() as db:
            return tuple(db.scalar(select(func.count()).select_from(k)) for k in (ReplyRun,EmotionLog,MemoryEvidence,CognitionUse))
    with s.sessions() as db:generation=identity.agent(db).owner_generation
    before=totals()
    ack=CaptionReceipt(run_id=r.run_id,message_id=packet["message_id"],owner_generation=generation)
    desk.caption(ack);desk.caption(ack)
    assert not w.step() and len(m.inputs)==1 and before==totals() and before[1:]==(1,0,1)


def test_portable_fact_restore_does_not_revive_deletion_or_prior_purpose(companion):
    from app.service.memory_backup import MemoryArchives
    from test_memory_archives import exported,restore
    s,_,_,mem,ctl=companion
    milestone=record(mem,"项目原始里程碑")
    fact=record(mem,"项目已删除事实","fact")
    allow(ctl,"greeting:qq",milestone,fact)
    archives=MemoryArchives(s.sessions);snapshot=exported(archives)
    mem.change(milestone["id"],EditPreference(version=1,action="edit",value="项目修订里程碑"))
    mem.change(fact["id"],EditPreference(version=1,action="delete"))
    result=restore(archives,snapshot,{milestone["id"]:"incoming"})
    assert result["grants_activated"]==0 and mem.detail(fact["id"])["state"]=="deleted"
    row=mem.detail(milestone["id"])
    assert row["kind"]=="milestone" and row["version"]>2 and row["value"]==milestone["value"]
    assert ctl.read()["targets"][0]["memories"]=={}


def test_gateway_denies_unapproved_messages_and_modified_payload_before_transport():
    received=[]
    m=Kimi("https://fixture.invalid/v1","","test",httpx.MockTransport(lambda r:received.append(r)))
    content=[{"role":"user","content":"私有合成标记"}]
    try:
        with pytest.raises(PermissionError):m.estimate(content)
        with pytest.raises(PermissionError):m.infer(content,[],100,None)
        with model_egress.authorized("agent_reply",content,lambda:None):
            with pytest.raises(PermissionError):m.infer(content,[{"type":"function"}],100,None)
            content[0]["content"]="变化后的标记"
            with pytest.raises(PermissionError):m.infer(content,[],100,None)
        assert not received
    finally:m.close()
