"""Local decision policy, two-stage dispatch and real PostgreSQL serialization."""
from concurrent.futures import ThreadPoolExecutor
from datetime import timedelta
import json
import os
import subprocess
import sys

import httpx
import pytest
from sqlalchemy import func, select
from app.domain.companion_routing import Conditions, decide
from app.models.chat import Message, QQConnection, ReplyRun
from app.models.companionship import CompanionTask
from app.service.companion_scheduler import CompanionScheduler
from app.service.replies import ReplyService
from app.utils.clock import now
from test_companion_scheduler import fixture, opts, schedule, due
from test_companion_topics import native, incoming, generate
from test_runtime import Sequence, answer


@pytest.mark.parametrize("change,channel,reason", [
    ({}, "pet", "pet_interactive"),
    ({"machine":"locked"}, "qq", "mac_locked"), ({"machine":"sleeping"}, "qq", "mac_sleeping"),
    ({"activity":"idle"}, "qq", "computer_idle"), ({"desktop":"offline"}, "qq", "pet_offline"),
    ({"desktop":"offline","qq_authorized":False}, None,"qq_not_authorized"),
    ({"machine":"locked","qq":"unknown"}, None,"qq_unknown"),
    ({"machine":"unknown"}, None,"machine_unknown"), ({"desktop":"unknown"}, None,"desktop_unknown"),
    ({"activity":"not_authorized"}, None,"activity_unknown"), ({"activity":"unknown"}, None,"activity_unknown"),
    ({"owner_active":True}, None,"owner_active"), ({"desktop":"chat_open"}, None,"desktop_chat_open"),
    ({"busy":True},None,"owner_busy"), ({"dnd":True},None,"do_not_disturb"),
    ({"quiet_hours":True},None,"quiet_hours"), ({"waiting":True},None,"waiting_for_reply"),
    ({"within_cooldown":True},None,"cooldown"), ({"quota_used":True},None,"daily_limit"),
    ({"strategy":"pet","machine":"locked"}, None,"mac_locked"),
    ({"strategy":"qq","qq":"offline"}, None,"qq_offline"),
])
def test_same_local_policy_serves_simulation_and_dispatch(change,channel,reason):
    data = {"strategy":"smart","qq_authorized":True,"machine":"awake","activity":"recent",
            "desktop":"interactive","qq":"ready"}
    decision=decide(Conditions(**(data | change)))
    assert (decision.channel,decision.reason)==(channel,reason)


def idle_candidate(s):
    opts(s,enabled=True,idle=True,target="smart",idle_minutes=5,smart_qq=True,mac_activity=True)
    msg=native(s,"合成桌面发言")
    generate(s,Sequence(answer()))
    with s.sessions.begin() as db:
        row=db.get_one(Message,msg.message_id)
        row.sent_at=row.received_at=now()-timedelta(minutes=6)


def worker(s,model):
    w=ReplyService(s.sessions,model,s.qq)
    w.runtime.proactive_gate=s.routing.gate
    return w


def test_busy_owner_only_and_journal_survives_restart(database):
    _,db=database
    s,sent=fixture(db)
    try:
        opts(s,enabled=True,idle=True, busy_minutes=37)
        incoming(s,"还在忙",sender="guest")
        assert s.decisions()["busy_until"] is None
        native(s,"还在忙")
        until=s.decisions()["busy_until"]
        assert now()+timedelta(minutes=36)<until<=now()+timedelta(minutes=37)
        restarted=CompanionScheduler(db,s.chat,s.qq,s.window,"app")
        assert restarted.decisions()["busy_until"]==until
        t=schedule(s,"pet");due(s,t["id"]);s.tick()
        assert s.state()["tasks"][0]["error"]=="owner_busy"
        for _ in range(5):s.tick()
        decisions=s.decisions()["items"]
        assert sum(d["reason"]=="owner_busy" for d in decisions)==1
        assert "还在忙" not in json.dumps(decisions,ensure_ascii=False,default=str)
        with db() as conn:
            assert conn.scalar(select(func.count()).select_from(ReplyRun).where(ReplyRun.reason=="proactive"))==0
        assert not sent
    finally:s.qq.close()


@pytest.mark.parametrize("when",["before_generation","after_generation","before_qq_send"])
def test_route_revalidated_and_never_retargeted(database,when):
    _,db=database
    s,sent=fixture(db)
    try:
        idle_candidate(s)
        signal=["locked","idle","interactive"] if when=="before_qq_send" else ["awake","recent","interactive"]
        s.routing.sample=lambda *args:tuple(signal)
        s.tick()
        t=s.state()["current_task"]; model=Sequence(answer());w=worker(s,model)
        assert t["target"]==("qq" if when=="before_qq_send" else "pet")
        if when=="before_generation":
            signal[2]="chat_open"
            assert w.step() and not model.inputs and not model.estimates
        else:
            assert w.step() and w.step() and len(model.inputs)==1
            if when=="before_qq_send":
                original=s.deliver
                def late(key):
                    opts(s,enabled=True,idle=True,target="smart",idle_minutes=5,smart_qq=False,mac_activity=True)
                    original(key)
                s.deliver=late
            else:signal[0]="locked"
        s.tick()
        row=s.state()["tasks"][0]
        assert row["state"] in {"skipped","failed","cancelled"} and not sent
        if when=="after_generation":assert row["error"]=="channel_changed"
        if when=="before_qq_send":assert row["receipt"]=={"result":"not_sent"}
    finally:s.qq.close()


@pytest.mark.parametrize("grant",[False,True])
def test_offline_desktop_switches_only_with_owner_qq_grant(database,grant):
    _,db=database
    s,sent=fixture(db)
    try:
        idle_candidate(s)
        opts(s,enabled=True,idle=True,idle_minutes=5,target="smart",smart_qq=grant)
        s.routing.sample=lambda *_:("awake","not_authorized","offline")
        s.tick()
        model=Sequence(answer()); w=worker(s,model)
        if grant:
            assert w.step() and w.step()
            s.tick()
            t=s.state()["current_task"]
            assert t["target"]=="qq" and t["delivery_status"]=="qq_accepted" and t["interaction_status"]=="waiting"
            assert len(sent)==len(model.inputs)==1
        else:
            assert s.state()["tasks"][0]["error"]=="qq_not_authorized"
            assert not w.step() and not sent and not model.inputs and not model.estimates
    finally:s.qq.close()


def test_owner_qq_busy_cannot_be_forged_by_group_or_rearmed_by_duplicate(database):
    from test_preference_memory import receive
    _,db=database
    s,_=fixture(db)
    try:
        opts(s,enabled=True,target="smart")
        receive(s.chat,"GROUP_AT_MESSAGE_CREATE","busy-test-group","还在忙")
        assert s.decisions()["busy_until"] is None
        first=receive(s.chat,"C2C_MESSAGE_CREATE","busy-test-owner","还在忙")
        until=s.decisions()["busy_until"]
        assert until and receive(s.chat,"C2C_MESSAGE_CREATE","busy-test-owner","还在忙").run_id==first.run_id
        assert s.decisions()["busy_until"]==until
    finally:s.qq.close()


def test_stale_qq_and_unknown_receipt_never_fallback(database):
    _,db=database
    def lost(_):raise httpx.ReadError("synthetic")
    s,sent=fixture(db,lost)
    try:
        idle_candidate(s)
        s.routing.sample=lambda *args:("locked","idle","offline")
        with db.begin() as conn:conn.get_one(QQConnection,"app").updated_at=now()-timedelta(hours=1)
        s.tick();assert s.state()["tasks"][0]["error"]=="qq_unknown"
        with db.begin() as conn:conn.get_one(QQConnection,"app").updated_at=now()
        t=schedule(s,"qq");due(s,t["id"]);s.tick()
        w=worker(s,Sequence(answer()));assert w.step() and w.step()
        s.tick()
        s.routing.sample=lambda *args:("awake","recent","interactive")
        for _ in range(4):s.tick()
        assert len(sent)==1 and s.state()["current_task"]["state"]=="unknown"
        assert len([row for row in s.state()["tasks"] if row["run_id"]])==1
    finally:s.qq.close()


@pytest.mark.parametrize("quota,expected",[(1,"daily_limit"),(2,"cooldown")])
def test_two_channels_share_durable_budget(database,quota,expected):
    _,db=database
    s,_=fixture(db)
    try:
        opts(s,per_day=quota)
        t=schedule(s,"pet");due(s,t["id"]);s.tick()
        w=worker(s,Sequence(answer()));assert w.step() and w.step()
        s.tick();s.window.latest=s.state()["current_task"]["run_id"];s.tick()
        s.finish(t["id"],"end-wait")
        again=CompanionScheduler(db,s.chat,s.qq,s.window,"app")
        t=schedule(again,"qq");due(again,t["id"]);again.tick()
        assert again.state()["tasks"][0]["error"]==expected
    finally:s.qq.close()


@pytest.mark.parametrize("channel",["qq","pet"])
def test_recent_owner_speech_precedes_even_a_manual_trial(database,channel):
    _,db=database
    s,_=fixture(db)
    try:
        opts(s)
        (incoming if channel=="qq" else native)(s,"合成普通聊天")
        generate(s,Sequence(answer()))
        task=schedule(s,"pet");due(s,task["id"]);s.tick()
        assert s.state()["tasks"][0]["error"]=="owner_active"
        with db() as tx:
            assert not tx.scalar(select(ReplyRun.id).where(ReplyRun.reason=="proactive"))
    finally:s.qq.close()


def test_owner_qq_input_while_model_is_generating_prevents_delivery(database):
    from threading import Event
    _,db=database
    s,sent=fixture(db)
    started,release=Event(),Event()
    class Slow(Sequence):
        def infer(self,*args,**kwargs):
            started.set()
            assert release.wait(10)
            return super().infer(*args,**kwargs)
    try:
        idle_candidate(s);s.tick()
        task=s.state()["current_task"]; model=Slow(answer()); w=worker(s,model)
        with ThreadPoolExecutor(2) as pool:
            computing=pool.submit(w.step)
            assert started.wait(10)
            entering=pool.submit(incoming,s,"合成：主人已经开始聊天")
            release.set()
            assert computing.result(15)
            assert entering.result(15).message_id
        s.tick()
        row=next(row for row in s.state()["tasks"] if row["id"]==task["id"])
        assert row["state"]=="cancelled" and row["error"]=="owner_active" and row["dispatched"] is None
        assert any(d["task_id"]==task["id"] and d["reason"]=="owner_active" for d in s.decisions()["items"])
        assert len(model.inputs)==1 and not sent
    finally:release.set();s.qq.close()


def test_pet_observes_new_open_composer_after_delivery_reservation(database):
    from app.service.desktop import Desktop
    _,db=database
    s,sent=fixture(db)
    try:
        idle_candidate(s)
        composer=["interactive"]
        s.routing.sample=lambda *_:("awake","recent",composer[0])
        desk=Desktop(db,"app",s.window,chat=s.chat)
        desk.proactive_gate=s.routing.gate
        feed=desk.live();feed.collect()
        s.tick();w=worker(s,Sequence(answer()))
        assert w.step() and w.step()
        s.tick()
        job=s.state()["current_task"];assert job["state"]=="pet_pending"
        composer[0]="chat_open"
        assert not any(p.get("proactive") and "text" in p for p in feed.collect())
        with db.begin() as conn:
            conn.get_one(CompanionTask,job["id"]).dispatched=now()-timedelta(seconds=20)
        s.tick()
        assert s.state()["current_task"]["state"]=="unknown" and not sent
    finally:s.qq.close()


def test_separate_scheduler_processes_reserve_one_generation(database,tmp_path):
    cfg,db=database
    s,sent=fixture(db)
    try:
        idle_candidate(s)
        script="""
import os,sys,time
from pathlib import Path
from app.core.db import connect
from app.service.companion_scheduler import CompanionScheduler
from app.service.chat import ChatService
engine,sessions=connect(os.environ["ROUTING_TEST_DB"])
s=CompanionScheduler(sessions,ChatService(sessions,"app"),None,None,"app")
s.routing.sample=lambda *args:("awake","recent","interactive")
barrier=Path(os.environ["ROUTING_BARRIER"])
(barrier/sys.argv[1]).touch()
until=time.monotonic()+10
while len(list(barrier.iterdir()))<2:
    if time.monotonic()>until:raise TimeoutError("peer failed to start")
    time.sleep(.01)
s.tick()
engine.dispose()
"""
        assert "fish_test_" in cfg.database_url
        def launch(index):
            subprocess.run([sys.executable,"-B","-c",script,str(index)],check=True,
                           env={**({"SystemRoot":os.environ["SystemRoot"]} if os.name=="nt" else {}),
                                "PATH":os.defpath,"PYTHONPATH":".","ROUTING_TEST_DB":cfg.database_url,
                                "ROUTING_BARRIER":str(tmp_path)})
        with ThreadPoolExecutor(2) as pool:list(pool.map(launch,range(2)))
        with db() as conn:
            jobs=conn.scalars(select(CompanionTask)).all()
            assert len(jobs)==1 and jobs[0].state=="reasoning" and jobs[0].target=="pet"
            assert conn.scalar(select(func.count()).select_from(ReplyRun).where(ReplyRun.reason=="proactive"))==1
        w=worker(s,Sequence(answer()));assert w.step() and w.step() and len(w.model.inputs)==1 and not sent
    finally:s.qq.close()

