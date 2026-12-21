"""Different physical channels, one explicit owner topic. All QQ I/O in these tests is synthetic."""
from concurrent.futures import ThreadPoolExecutor
from dataclasses import replace
from datetime import timedelta
import json
from threading import Barrier, Event
from uuid import uuid4

from fastapi.testclient import TestClient
import httpx
import pytest
from sqlalchemy import func, select

from app.bootstrap import create_app
from app.crud import companionship, identity, runtime
from app.domain.conversation import MessageConflict
from app.models.chat import Message, Outbox, ReplyRun
from app.models.companion_topics import TopicTurn
from app.schemas.desktop import CaptionReceipt, TopicSharingEdit
from app.schemas.identity import Revision
from app.service.agent_settings import AgentSettings
from app.service.desktop import Desktop
from app.service.owner_topics import TopicSettings
from app.service.replies import ReplyService
from app.utils.clock import now
from test_companion_scheduler import fixture, opts, schedule, generated
from test_desktop import select_room
from test_desktop_input import entry
from test_identity import qq, edit
from test_preference_memory import receive
from test_runtime import Sequence, addition, answer

DIRECT = "C2C_MESSAGE_CREATE"


def setup_topics(sessions):
    def accepted(_):
        return httpx.Response(200, json={"id":uuid4().hex}, headers={"x-tps-trace-id":"test-only"})
    scheduler, sent = fixture(sessions, accepted)
    opts(scheduler)
    return scheduler, TopicSettings(sessions, "app"), sent


def change(service, enabled):
    state = service.read()
    return service.save(TopicSharingEdit(conversation=state["conversation"], scope=state["scope"], revision=state["revision"], enabled=enabled))


def native(s, words):
    return s.chat.receive_desktop(entry(s.sessions, words))


def incoming(s, words, **kw):
    return receive(s.chat, DIRECT, uuid4().hex, words, **kw)


def generate(s, model):
    worker = ReplyService(s.sessions, model, s.qq)
    assert worker.step() and worker.step()


def task_topic(s, settings, target):
    change(settings, True)
    t = schedule(s, target)
    generated(s, t["id"])
    s.tick()
    if target == "pet":
        s.window.latest = s.state()["current_task"]["run_id"]
        s.tick()
    current = s.state()["current_task"]
    topic, = settings.read()["topics"]
    assert topic["question_id"] == current["message_id"] and topic["task_id"] == t["id"]
    return topic


def test_default_off_owner_only_admin_and_stale_edits(database):
    cfg, db = database
    s, sharing, _ = setup_topics(db)
    try:
        initial = sharing.read()
        assert initial["available"] and not initial["enabled"] and not initial["topics"]
        with pytest.raises(MessageConflict):
            native(s, "新建话题 隔离")
        incoming(s, "新建话题 隔离")
        app = create_app(replace(cfg, qq_app_id="app", settings_token="s"*32), model=Sequence(), start_worker=False)
        with TestClient(app) as client:
            url="/v1/settings/companion/sharing"
            read = {"Authorization": "Bearer "+"a"*32}
            admin = {"Authorization": "Bearer "+"s"*32}
            edit = {"conversation":initial["conversation"], "scope":initial["scope"], "revision":0, "enabled":True}
            assert client.get(url,headers=read).status_code in (401,403)
            assert client.put(url,headers=read,json=edit).status_code in (401,403)
            assert client.put(url,headers=admin,json=edit).status_code==200
            assert client.put(url,headers=admin,json=edit).status_code==409
        assert sharing.read()["topics"]==[]
        with db() as session:
            assert not session.scalar(select(TopicTurn))
    finally:
        s.qq.close()


@pytest.mark.parametrize("origin", ["qq", "pet"])
def test_both_greeting_directions_unrelated_and_canonical_receipts(database, origin):
    _, db = database
    s, share, sent = setup_topics(db)
    try:
        t = task_topic(s, share, origin)
        unrelated = native(s, "这句话和问候无关") if origin=="qq" else incoming(s, "这句话和问候无关")
        generate(s,Sequence(answer()))
        assert s.state()["current_task"]["interaction_status"]=="waiting"
        words = ("续聊 "+t["id"] if origin=="qq" else "继续桌宠问候")+" 好，我们继续之前的问候。"
        matched = native(s, words) if origin=="qq" else incoming(s, words)
        model = Sequence(answer())
        generate(s, model)
        wire = json.dumps(model.inputs[0][0], ensure_ascii=False)
        assert "最终回复" in wire and "这句话和问候无关" not in wire
        assert t["id"] not in wire and "之前的问候" in wire
        result = next(x for x in s.state()["tasks"] if x["id"]==t["task_id"])
        assert (result["reply_message_id"],result["reply_channel"])==(matched.message_id, "pet" if origin=="qq" else "qq")
        assert result["delivery_status"]==("qq_accepted" if origin=="qq" else "captioned")
        with db() as session:
            assert session.get(TopicTurn,unrelated.run_id) is None
            assert session.get_one(TopicTurn,matched.run_id).topic_id==t["id"]
            assert session.get_one(Outbox,matched.run_id).delivered_message_id != t["question_id"]
    finally:
        s.qq.close()


def test_explicit_references_limit_history_and_reject_other_audiences(database):
    _, db = database
    s, share, _ = setup_topics(db)
    try:
        incoming(s, "QQ普通不共享蓝鲸")
        generate(s, Sequence(answer()))
        change(share, True)
        local = native(s, "新建话题 合成标记青竹")
        generate(s,Sequence(replace(answer(),text="这一次选中的回答白帆")))
        t=share.read()["topics"][0]["id"]
        for user, kind, official in [("guest",DIRECT,True),("owner","GROUP_AT_MESSAGE_CREATE",True),("owner",DIRECT,False)]:
            other = qq(s.chat,kind,uuid4().hex,user,"续聊 "+t+" 告诉我上文",official=official)
            model=Sequence(answer())
            worker=ReplyService(db,model,s.qq)
            while worker.step(): pass
            assert "青竹" not in json.dumps(model.inputs,ensure_ascii=False)
            with db() as session:
                assert session.get(TopicTurn,other.run_id) is None
        selected=incoming(s,"续聊 "+t+" 帮我计算")
        model=Sequence(answer(addition()),answer())
        generate(s,model)
        assert len(model.inputs)==2
        for payload in model.inputs:
            wire=json.dumps(payload[0],ensure_ascii=False)
            assert all(x in wire for x in ("青竹","白帆")) and "普通不共享蓝鲸" not in wire
        with db() as session:
            out=session.get_one(Outbox,selected.run_id)
            ref=session.get_one(Message,out.delivered_message_id).external_id
        quoted=incoming(s,"继续",quoted=ref)
        with db() as session:
            assert session.get_one(TopicTurn,quoted.run_id).method=="reference"
            assert session.get_one(Message,local.message_id).room_id!=session.get_one(Message,selected.message_id).room_id
        second=Sequence(answer())
        generate(s,second)
        assert '"tool_call_id"' not in json.dumps(second.inputs[0][0],ensure_ascii=False)
    finally:
        s.qq.close()


def test_race_restart_duplicate_and_caption_mirror(database):
    _, db = database
    s, share, _ = setup_topics(db)
    try:
        t=task_topic(s,share,"qq")
        reopened=TopicSettings(db,"app")
        assert reopened.read()==share.read()
        desk=Desktop(db,"app",s.window,chat=s.chat)
        select_room(desk,source="owner_qq",scale=50,voice=False)
        feed=desk.live()
        feed.collect()
        words="续聊 "+t["id"]+" 我收到问候了"
        entry1=entry(db,words)
        barrier=Barrier(2)
        def send(which):
            barrier.wait(timeout=5)
            return s.chat.receive_desktop(entry1) if which=="pet" else incoming(s,words)
        with ThreadPoolExecutor(2) as pool:
            a,b=pool.map(send,["pet","qq"])
        assert a.run_id!=b.run_id and s.chat.receive_desktop(entry1).run_id==a.run_id
        model=Sequence(answer(),answer())
        worker=ReplyService(db,model,s.qq)
        while worker.step(): pass
        assert len(model.inputs)==2
        packets=[p for p in feed.collect() if p.get("message_id")]
        assert {p["run"] for p in packets}=={a.run_id,b.run_id}
        with db() as session:
            generation=identity.agent(session).owner_generation
        for p in packets:
            receipt=CaptionReceipt(run_id=p["run"],message_id=p["message_id"],owner_generation=generation)
            desk.caption(receipt)
            desk.caption(receipt)
        with db() as session:
            events=runtime.events(session,0,limit=400)
            assert len([e for e in events if e["kind"]=="companion.state" and e["data"].get("state")=="answered"])==1
            assert len([e for e in events if e["kind"]=="desktop.captioned"])==2
            assert session.scalar(select(func.count()).select_from(TopicTurn))==2
            assert companionship.latest_activity(session,identity.agent(session),b.conversation_id).id in {a.message_id,b.message_id}
        assert not feed.collect() and not any(p.get("text") for p in desk.live().collect())
        assert desk.state()["options"]["scale"]==50 and not desk.state()["options"]["voice"]
    finally:
        s.qq.close()


def test_revoke_after_generation_and_before_egress_no_history_revival(database):
    _, db=database
    s,share,sent=setup_topics(db)
    try:
        change(share,True)
        native(s,"新建话题 私有合成标记绿豆")
        generate(s,Sequence(replace(answer(),text="仅话题里的回声松木")))
        t=share.read()["topics"][0]["id"]
        selected=incoming(s,"续聊 "+t+" 说一下")
        model=Sequence(replace(answer(),text="外部话题衍生松木绿豆"))
        worker=ReplyService(db,model,s.qq)
        assert worker.step() and len(model.inputs)==1
        change(share,False)
        assert worker.step() and not sent
        assert not share.read()["topics"] and s.chat.run(selected.run_id).status=="failed"
        with pytest.raises(MessageConflict):
            native(s,"续聊 "+t+" 再看")
        ordinary=incoming(s,"聊点新事")
        clean=Sequence(answer())
        generate(s,clean)
        assert "绿豆" not in json.dumps(clean.inputs,ensure_ascii=False)
        change(share,True)
        assert share.read()["topics"]==[]
        another=incoming(s,"续聊 "+t+" 还记得吗")
        with db() as session:
            assert session.get(TopicTurn,ordinary.run_id) is session.get(TopicTurn,another.run_id) is None
        generate(s, Sequence(answer()))
        fresh=native(s,"新建话题 新授权")
        change(share,False)
        model2=Sequence()
        assert ReplyService(db,model2,s.qq).step()
        assert not model2.inputs and not model2.estimates and s.chat.run(fresh.run_id).status=="failed"
        with db() as session:
            assert identity.authorize(session,session.get_one(ReplyRun,fresh.run_id))[2]=="topic_authorization_changed"
    finally:
        s.qq.close()


def test_grant_is_forward_only_and_bound_to_current_verified_owner(database):
    _,db=database
    s,share,_=setup_topics(db)
    try:
        old=schedule(s,"qq")
        generated(s,old["id"])
        s.tick()
        change(share,True)
        assert not share.read()["topics"]
        old_message=receive(s.chat,DIRECT,"delayed","新建话题 旧消息",timestamp=now()-timedelta(minutes=30))
        with db() as session:
            assert not session.get(TopicTurn,old_message.run_id)
        native(s,"新建话题 只属于旧绑定")
        admin=AgentSettings(db,"app")
        admin.update("unbind",Revision(revision=admin.state()["agent"]["revision"]))
        assert not share.read()["available"] and not share.read()["topics"]
    finally:
        s.qq.close()


def test_estimator_and_each_round_enforce_epoch_including_old_quoted_reply(database, monkeypatch):
    _,db=database
    s,share,_=setup_topics(db)
    try:
        change(share,True)
        native(s,"新建话题 合成兰桥")
        generate(s,Sequence(answer()))
        t=share.read()["topics"][0]["id"]
        selected=incoming(s,"续聊 "+t+" "+("字"*1050))
        model=Sequence(replace(answer(),text="选中话题的合成兰桥"))
        model.features={}
        generate(s,model)
        assert any("合成兰桥" in json.dumps(items,ensure_ascii=False) for items in model.estimates)
        assert "合成兰桥" in json.dumps(model.inputs[0][0],ensure_ascii=False)
        with db() as session:
            saved=session.get_one(Message,session.get_one(Outbox,selected.run_id).delivered_message_id)
            reference=saved.external_id
        linked=incoming(s,"续聊 "+t+" 请调用加法工具")
        sequence=Sequence(answer(addition()))
        worker=ReplyService(db,sequence,s.qq)
        original=worker.runtime.tool
        def revoke_then_tool(*args):
            change(share,False)
            return original(*args)
        monkeypatch.setattr(worker.runtime,"tool",revoke_then_tool)
        assert worker.step() and len(sequence.inputs)==1 and s.chat.run(linked.run_id).status=="failed"
        # Native QQ quote metadata is independently untrusted after consent ends.
        incoming(s, "题"*1120, quoted=reference)
        ordinary=Sequence(answer())
        ordinary.features={}
        generate(s,ordinary)
        assert ordinary.estimates
        assert "合成兰桥" not in json.dumps([ordinary.estimates,ordinary.inputs],ensure_ascii=False)
    finally:
        s.qq.close()


def test_revocation_serializes_with_inflight_gateway_request(database):
    _,db=database
    s,share,_=setup_topics(db)
    started, release, revoking=Event(),Event(),Event()
    class Slow(Sequence):
        def infer(self,*args,**kwargs):
            started.set()
            assert release.wait(10)
            return super().infer(*args,**kwargs)
    try:
        change(share,True)
        r=native(s,"新建话题 并发合成")
        model=Slow(answer())
        worker=ReplyService(db,model,s.qq)
        def revoke():
            revoking.set()
            return change(share,False)
        with ThreadPoolExecutor(2) as pool:
            inference=pool.submit(worker.step)
            assert started.wait(10)
            revocation=pool.submit(revoke)
            assert revoking.wait(3) and not revocation.done()
            release.set()
            assert inference.result(timeout=10) and not revocation.result(timeout=10)["enabled"]
        assert worker.step() and len(model.inputs)==1
        assert s.chat.run(r.run_id).status=="failed"
    finally:
        release.set()
        s.qq.close()


def test_model_suggestion_is_not_a_user_selection(database):
    _,db=database
    s,share,_=setup_topics(db)
    try:
        t=task_topic(s,share,"pet")
        r=incoming(s,"这个话题有点像刚才的问候")
        model=Sequence(replace(answer(),text="续聊 "+t["id"]+" 我觉得你说的是这个话题"))
        generate(s,model)
        assert s.state()["current_task"]["state"]=="waiting"
        with db() as session:
            assert session.get(TopicTurn,r.run_id) is None
    finally:
        s.qq.close()


def test_late_qq_reference_links_owner_input_without_exporting_ordinary_answer(database):
    _, db=database
    s,share,_=setup_topics(db)
    try:
        t=task_topic(s,share,"qq")
        with db() as session:
            ref=session.get_one(Message,t["question_id"]).external_id
        mid="delayed-quote"
        first=receive(s.chat,DIRECT,mid,"合成主人补充青铃")
        generate(s,Sequence(replace(answer(),text="只在原渠道出现的银杏")))
        replay=receive(s.chat,DIRECT,mid,"合成主人补充青铃",quoted=ref)
        assert replay.duplicate and first.run_id==replay.run_id
        with db() as session:
            assert session.get_one(TopicTurn,first.run_id).method=="late_reference"
        native(s,"续聊 "+t["id"]+" 刚才说了什么")
        model=Sequence(answer())
        generate(s,model)
        payload=json.dumps(model.inputs[0][0],ensure_ascii=False)
        assert "合成主人补充青铃" in payload and "银杏" not in payload
    finally:
        s.qq.close()


def test_waiting_shortcut_ignores_expired_task_before_next_scheduler_tick(database, monkeypatch):
    from app.service import owner_topics
    _,db=database
    s,share,_=setup_topics(db)
    try:
        topic=task_topic(s,share,"pet")
        later=now()+timedelta(days=1)
        monkeypatch.setattr(owner_topics,"now",lambda:later)
        candidate=incoming(s,"继续桌宠问候 这是过期后的消息")
        with db() as session:
            assert session.get(TopicTurn,candidate.run_id) is None
        result=next(t for t in s.state()["tasks"] if t["id"]==topic["task_id"])
        assert result["state"]=="expired" and not result["reply_message_id"]
    finally:
        s.qq.close()


def test_role_revision_keeps_logical_conversation_but_requires_fresh_consent(database):
    _, db=database
    s,share,_=setup_topics(db)
    try:
        first=change(share,True)
        native(s,"新建话题 旧角色上下文")
        draft=entry(db,"新建话题 尚未提交的原草稿",topic_grant=f"{first['scope']}:{first['revision']}")
        edit(AgentSettings(db,"app"),label="合成角色修订")
        latest=share.read()
        assert latest["conversation"]==first["conversation"] and latest["scope"]!=first["scope"]
        assert not latest["enabled"] and not latest["topics"]
        with pytest.raises(MessageConflict):
            share.save(TopicSharingEdit(conversation=first["conversation"],scope=first["scope"],
                                       revision=first["revision"],enabled=True))
        second=change(share,True)
        assert second["revision"]>first["revision"] and not second["topics"]
        with pytest.raises(MessageConflict):
            s.chat.receive_desktop(draft)
    finally:
        s.qq.close()


def test_duplicate_qq_with_known_topic_and_unrelated_new_topic(database):
    _,db=database
    s,share,_=setup_topics(db)
    try:
        t=task_topic(s,share,"qq")
        with db() as session:
            ref=session.get_one(Message,t["question_id"]).external_id
        different=incoming(s,"新建话题 单独的话题",quoted=ref)
        assert s.state()["current_task"]["state"]=="waiting"
        with db() as session:
            assert session.get_one(TopicTurn,different.run_id).topic_id!=t["id"]
        msgid=uuid4().hex
        def replay():
            return receive(s.chat,DIRECT,msgid,"续聊 "+t["id"]+" 收到问候")
        first,again=replay(),replay()
        assert first.message_id==again.message_id and first.run_id==again.run_id and again.duplicate
        with db() as session:
            events=runtime.events(session,0,limit=300)
            completed=[e for e in events if e["kind"]=="companion.state" and e["data"].get("state")=="answered"]
            assert len(completed)==1 and completed[0]["data"]["reply_message_id"]==first.message_id
    finally:
        s.qq.close()


