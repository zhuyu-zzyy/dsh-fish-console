from datetime import UTC, datetime, timedelta
from zoneinfo import ZoneInfo
from uuid import uuid4

import pytest
from pydantic import ValidationError
from sqlalchemy import event as sql_event, func, select

from app.crud import emotions
from app.emotion_engine import engine, life
from app.models.chat import Message, Outbox
from app.models.emotion import EmotionLog, EmotionState
from app.models.memory import Preference
from app.models.companionship import CompanionTask
from app.schemas.emotion import EmotionEvent, EventKind, Personality
from app.schemas.emotion_life import LabEvent, LifeExperiment, LifeSchedule, ScheduleEdit, SourceEdit, SourceOptions
from app.schemas.memory import EditPreference
from app.service.emotion_events import EmotionEvents
from app.service.emotions import EmotionConflict, EmotionService
from app.service.life_lab import run
from app.service.life_settings import LifeSettings
from app.utils.clock import now
from test_emotion_console import ADMIN, WRITE, browser, installation, launch
from test_emotion_dialogue import consent
from test_emotions_postgres import home
from test_preference_memory import receive, setup

START = datetime.fromisoformat("2026-12-09T06:00:00+08:00")
SCHEDULE = LifeSchedule(enabled=True)
TRAITS = Personality()


def spec(**kw):
    return LifeExperiment(start=START, **kw)


def stimulus(at, kind=EventKind.PRAISE):
    return EmotionEvent(event_id=uuid4(), kind=kind, occurred_at=at, intensity=.85)


@pytest.mark.parametrize("days", [1, 7, 30])
def test_replay_from_seed_and_restart(days):
    body = spec(days=days, seed=879)
    direct = run(body)
    recovered = run(body.model_copy(update={"restart_minute":days*720}))
    assert recovered["restart"]["same_state"]
    assert all(direct[k] == recovered[k] for k in ("samples","events","scenes"))
    assert direct["samples"] == run(body)["samples"]
    assert direct["events"] != run(body.model_copy(update={"seed":123}))["events"]


@pytest.mark.parametrize("kind", ["praise","tool_failed","task_succeeded"])
def test_burst_limit_long_silence_and_energy_recovery(kind):
    batch = LabEvent(minute=0, kind=kind, count=100, interval_minutes=0)
    output = run(spec(days=30, scenario="idle", events=(batch,)))
    first, last = output["samples"][0], output["end"]
    assert len(output["events"]) == 100
    assert output["events"][1]["gain"] < output["events"][0]["gain"]
    assert abs(output["events"][-1]["mood_delta"]) < .001
    assert -.5 < first["valence"] < .85 and 5 < first["energy"] < 95
    assert last["immediate"] == "natural" and last["valence"] == .3
    assert last["energy"] == run(spec(scenario="idle"))["end"]["energy"]
    if kind != "praise":
        assert output["events"][0]["energy_delta"] < 0 and first["energy"] < last["energy"]


def test_rhythm_only_changes_presentation_survives_cross_midnight_and_zone_switch():
    t = datetime.fromisoformat("2026-12-09T23:40:00+08:00")
    shifted = LifeSchedule(enabled=True, morning="20:30", day="23:00", midday="02:00", afternoon="04:00",
                           evening="08:30", night="12:30")
    assert life.rhythm(t, shifted)[0]=="day"
    assert life.rhythm(t, SCHEDULE)[0]=="night"
    assert life.rhythm(t, SCHEDULE.model_copy(update={"timezone":"America/New_York"}))[0]=="day"
    state=engine.apply(engine.baseline(TRAITS,t),TRAITS,stimulus(t),t,recent=[])
    a,b=engine.describe(state,TRAITS),engine.describe(state,TRAITS,SCHEDULE)
    assert a.mood == b.mood and a.immediate == b.immediate == "shy" and a.energy>b.energy
    assert a.model_dump(exclude={"energy"})==b.model_dump(exclude={"energy"})
    for edge in ["06:30","09:00","12:00","14:00","18:30","22:30","00:00"]:
        wall=datetime.fromisoformat("2026-12-10T"+edge+":00+08:00")
        assert abs(life.rhythm(wall-timedelta(seconds=1),SCHEDULE)[1]-life.rhythm(wall+timedelta(seconds=1),SCHEDULE)[1])<.002


def test_dst_gap_fold_real_elapsed_time_and_clock_reversal():
    tz=ZoneInfo("America/New_York")
    old=datetime(2026,11,1,1,30,tzinfo=tz,fold=0)
    repeat=old.replace(fold=1)
    state=engine.apply(engine.baseline(TRAITS,old),TRAITS,stimulus(old),old,recent=[])
    assert engine.seconds(repeat,old)==3600
    assert engine.project(state,TRAITS,repeat).impulse.valence < state.impulse.valence
    assert engine.project(state,TRAITS,old-timedelta(hours=1)) is state
    local=LifeSchedule(enabled=True,timezone=tz.key,morning="02:30",day="05:00")
    instant = datetime(2026,3,8,7,0,tzinfo=UTC)
    assert life.rhythm(instant-timedelta(seconds=1),local)[0]=="night"
    assert life.rhythm(instant,local)[0]=="morning"
    assert abs(life.rhythm(instant,local)[1]-life.rhythm(instant-timedelta(seconds=1),local)[1])<.002
    fall=LifeSchedule(enabled=True,timezone=tz.key,morning="01:30",day="04:00")
    assert life.rhythm(datetime(2026,11,1,6,10,tzinfo=UTC),fall)[0]=="morning"


@pytest.mark.parametrize("bad", [{"timezone":"bad/zone"},{"morning":"09:00"},{"day":"17:00"},{"night":"25:00"}])
def test_invalid_schedules(bad):
    with pytest.raises(ValidationError):
        LifeSchedule(**bad)


def test_projection_no_writes_and_reconnect_with_new_events(database):
    _, sessions=database
    home(sessions)
    clock=[START]
    settings=LifeSettings(sessions,lambda:clock[0])
    cfg=settings.schedule()
    settings.schedule(ScheduleEdit(role_id=cfg["role_id"],revision=0,schedule=SCHEDULE))
    service=EmotionService(sessions,lambda:clock[0])
    first=stimulus(START,EventKind.TASK_SUCCEEDED)
    service.record(first)
    before=service.current()
    restarted=EmotionService(sessions,lambda:clock[0])
    assert restarted.current()==before and not restarted.record(first).applied
    writes=[]
    def capture(conn,cursor,statement,*args):
        if statement.split()[0] in {"INSERT","UPDATE","DELETE"}:
            writes.append(statement.split()[0])
    bind=sessions.kw["bind"]
    sql_event.listen(bind,"before_cursor_execute",capture)
    try:
        for offset in [-1,1,15,3600,86400,86400*3650]:
            clock[0]=START+timedelta(seconds=offset)
            state=restarted.current()
            assert state.revision==1
            if offset < 0:
                assert state==before
        assert state.state.immediate=="natural" and not writes
    finally:
        sql_event.remove(bind,"before_cursor_execute",capture)
    second=stimulus(clock[0],EventKind.TASK_SUCCEEDED)
    assert restarted.record(second).reading.revision==2


def test_private_api_lab_isolation_versioned_config_and_rollback_reader(database):
    _,sessions=database
    home(sessions)
    cfg,auth=installation(database)
    with browser(cfg) as client:
        assert client.get(ADMIN+"/life/schedule", headers={"Authorization":"Bearer "+cfg.admin_token}).status_code in (401,403)
        assert launch(client,auth).is_success
        route=ADMIN+"/life/schedule"
        cfg0=client.get(route).json()
        edit={**cfg0,"schedule":{**cfg0["schedule"],"enabled":True,"timezone":"Europe/London"}}
        assert client.put(route,json=edit,headers=WRITE).json()["revision"]==1
        assert client.put(route,json=edit,headers=WRITE).status_code==409
        def counts():
            with sessions() as db:
                return tuple(db.scalar(select(func.count()).select_from(m)) for m in
                             (Message,Outbox,Preference,CompanionTask,EmotionLog,EmotionState))
        before=counts()
        assert client.post(ADMIN+"/life/simulate",json=spec(days=30).model_dump(mode="json"),headers=WRITE).is_success
        assert before==counts()
        use=client.get(ADMIN+"/scopes/home/life-sources").json()
        assert client.put(ADMIN+"/scopes/home/life-sources",headers=WRITE,json={"stamp":use["stamp"],
            "revision":0,"options":{"companion_answer":True}}).status_code==403
        broken=spec().model_dump(mode="json"); broken["until_minute"]=60000
        assert client.post(ADMIN+"/life/simulate",json=broken,headers=WRITE).status_code==422
        assert client.get(route).json()["schedule"]["timezone"]=="Europe/London"


def opt_in(settings,bridge,key,**flags):
    consent(bridge,key,derive=True)
    old=settings.sources(key)
    return settings.sources(key,SourceEdit(stamp=old["stamp"],revision=old["revision"],options=SourceOptions(**flags)))


def test_confirmed_memory_optional_event_requires_both_grants_and_scope(database):
    _,sessions=database
    mem,chat=setup(sessions, extract=True,store=True)
    direct="C2C_MESSAGE_CREATE"
    child=receive(chat,direct,"seed-life","你好")
    key="run-"+str(child.run_id)
    bridge=EmotionEvents(sessions);mem.emotions=bridge
    settings=LifeSettings(sessions,now)
    opt_in(settings,bridge,key,memory_confirmation=True)
    dest=receive(chat,direct,"remember-life","我可能喜欢折纸")
    rec=mem.state()["records"][0]
    mem.change(rec["id"],EditPreference(action="confirm",version=rec["version"]))
    hist=bridge.engine.history(run_id=dest.run_id)
    assert [e["kind"] for e in hist]==["discovery"]
    assert "折纸" not in str(hist)
    for tag,kind,sender in [("visitor",direct,"guest"),("group","GROUP_AT_MESSAGE_CREATE","owner")]:
        isolated=receive(chat,kind,tag,"你好",sender=sender)
        assert not bridge.engine.history(run_id=isolated.run_id)
    opt_in(settings,bridge,key)
    receive(chat,direct,"remember-life2","我可能喜欢画画")
    rec=next(r for r in mem.state()["records"] if r["state"]=="candidate")
    mem.change(rec["id"],EditPreference(action="confirm",version=rec["version"]))
    assert bridge.engine.history(run_id=dest.run_id)==hist
    home(sessions)
    assert bridge.engine.history()==[]


def test_answered_companion_cannot_double_charge_inbound_or_create_delivery(database):
    from test_companion_scheduler import fixture, generated, opts, schedule
    from test_emotion_dialogue import worker
    from test_runtime import Sequence, answer
    _,sessions=database
    import httpx
    receipts=iter(range(20))
    scheduler,sent=fixture(sessions, lambda req: httpx.Response(200,json={"id":"synthetic-life-"+str(next(receipts))}))
    chat=scheduler.chat
    try:
        bridge=EmotionEvents(sessions)
        chat.emotions=bridge
        seed=receive(chat,"C2C_MESSAGE_CREATE","eligibility","你好")
        host=worker(sessions,Sequence(answer()),scheduler.qq)
        assert host.step() and host.step()
        opt_in(LifeSettings(sessions,now),bridge,"run-"+str(seed.run_id),companion_answer=True)
        # Start the synthetic greeting after the prior chat protection window.
        with sessions.begin() as tx:
            tx.get_one(Message, seed.message_id).received_at = now() - timedelta(minutes=3)
        opts(scheduler,enabled=True)
        t=schedule(scheduler)
        generated(scheduler,t["id"])
        scheduler.tick()
        assert scheduler.state()["tasks"][0]["state"]=="waiting"
        sent_before=len(sent)
        quoted=scheduler.state()["current_task"]["receipt"]["outbound_id"]
        event=receive(chat,"C2C_MESSAGE_CREATE","reply-life","小鱼，你真棒！",quoted=quoted)
        assert scheduler.state()["tasks"][0]["state"]=="answered" and len(sent)==sent_before
        assert [e["kind"] for e in bridge.engine.history(run_id=event.run_id)]==["friendly_chat"]
        host=worker(sessions,Sequence(answer()),scheduler.qq)
        assert host.step() and host.step()
        receive(chat,"C2C_MESSAGE_CREATE","reply-life","小鱼，你真棒！")
        assert len(bridge.engine.history(run_id=event.run_id))==1
    finally:
        scheduler.qq.close()


def test_night_energy_cannot_change_tool_results_or_permitted_tools(database):
    import json
    from app.models.emotion_dialogue import EmotionPin
    from test_emotion_dialogue import setup_chat, worker
    from test_runtime import Sequence, addition, answer, status
    from test_service import event

    _, sessions = database
    chat, _ = setup_chat(sessions, derive=True, expression=True)
    settings = LifeSettings(sessions, now)
    role = settings.schedule()
    wall = now().astimezone(UTC)
    starts = {key:(wall+timedelta(hours=h)).strftime("%H:%M") for key,h in
              zip(("morning","day","midday","afternoon","evening","night"),(7,9,12,14,19,23))}
    sleep_schedule = LifeSchedule(enabled=True, timezone="UTC", **starts)
    settings.schedule(ScheduleEdit(role_id=role["role_id"],revision=0,schedule=sleep_schedule))
    turn = chat.receive(event("night-math",text="小鱼你真棒！请计算 2+5。"))
    model = Sequence(answer(addition()),answer())
    runner = worker(sessions,model)
    assert runner.step() and runner.step()
    assert status(sessions,turn.run_id)["state"]=="completed"
    assert len(model.inputs)==2 and any(tool["function"]["name"]=="add_numbers" for tool in model.inputs[0][1])
    result, = [json.loads(m["content"]) for m in model.inputs[1][0] if m["role"]=="tool"]
    assert result=={"ok":True,"data":{"total":7}}
    with sessions() as db:
        assert db.get_one(EmotionPin,turn.run_id).snapshot["energy"] < 40


def test_repeated_hint_requires_hold_dwell_and_finishes_before_timeline_end():
    from app.service.life_lab import scene_changes
    hints=[dict(minute=m,scene=s,phase="day") for m,s in
           [(0,"swing"),(.03,"main"),(1,"eat_rice"),(1.2,"sleep"),(1.3,"swing"),(5,"main")]]
    result=scene_changes(hints,5)
    assert [(r["second"],r["scene"]) for r in result]==[(64.18,"eat_rice"),(94.36,"swing")]


def test_recovery_rest_is_positive_bounded_and_no_extra_signal():
    exhausted=engine.baseline(TRAITS,START).model_copy(update={"energy":.3})
    after=engine.apply(exhausted,TRAITS,stimulus(START,EventKind.NIGHT_REST),START,recent=[])
    assert .3 < after.energy <= .68
    later=engine.project(after,TRAITS,START+timedelta(days=15))
    assert later.energy==pytest.approx(.68) and engine.describe(later,TRAITS).immediate=="natural"


def test_time_projection_and_long_lab_have_zero_gateway_calls_or_database_writes(database):
    from dataclasses import replace
    import httpx
    from fastapi.testclient import TestClient
    from app.bootstrap import create_app
    from app.stores.kimi import Kimi
    cfg, sessions=database
    home(sessions)
    cfg=replace(cfg,settings_token="s"*32)
    attempts=[]
    def reject(request):
        attempts.append(request.url.path)
        raise AssertionError("natural evolution tried to contact the model")
    gateway=Kimi("https://fixture.invalid/v1","","synthetic",httpx.MockTransport(reject))
    writes=[]
    from sqlalchemy.engine import Engine
    def inspect(conn,cursor,sql,*args):
        if sql.lstrip().split()[0].upper() in {"INSERT","UPDATE","DELETE","MERGE","ALTER","CREATE"}:
            writes.append(sql.split()[0])
    with TestClient(create_app(cfg,model=gateway,start_worker=False)) as client:
        headers={"Authorization":"Bearer "+cfg.settings_token}
        sql_event.listen(Engine,"before_cursor_execute",inspect)
        try:
            assert client.post(ADMIN+"/life/simulate",headers=headers,json=spec(days=30,scenario="activity").model_dump(mode="json")).is_success
            for _ in range(3):
                assert client.get(ADMIN+"/scopes/home",headers=headers).is_success
            assert not attempts and not writes
        finally:
            sql_event.remove(Engine,"before_cursor_execute",inspect)


def test_timezone_edit_changes_effective_energy_only_history_keeps_old_clock(database):
    from app.service.emotion_console import EmotionConsole
    _,sessions=database
    home(sessions)
    wall=[datetime.fromisoformat("2026-12-09T10:30:00+08:00")]
    service=EmotionConsole(sessions,clock=lambda:wall[0])
    role=service.life.schedule()["role_id"]
    service.life.schedule(ScheduleEdit(role_id=role,revision=0,schedule=SCHEDULE))
    event=stimulus(wall[0])
    service.engine_service.record(event)
    first=service.state("home");wall[0]+=timedelta(minutes=10)
    before=service.state("home")
    schedule=LifeSchedule(enabled=True,timezone="America/New_York")
    service.life.schedule(ScheduleEdit(role_id=role,revision=1,schedule=schedule))
    after=service.state("home")
    assert first["life"]["phase"]=="day" and after["life"]["phase"]=="evening"
    assert before["axes"]==after["axes"] and before["stored_anchor"]==after["stored_anchor"]
    assert before["snapshot"].energy>after["snapshot"].energy
    history=service.history("home",start=event.occurred_at,end=wall[0])
    assert history["curve"][0]["value"]["energy"]==first["snapshot"].energy
    assert history["curve"][-1]["value"]["energy"]==after["snapshot"].energy


def test_short_and_long_event_labs_apply_identical_cooldown_and_energy():
    from app.schemas.emotion_console import Simulation, SimulationStep
    from app.service.emotion_lab import simulate
    steps=[SimulationStep(minute=m,kind=k,intensity=.85) for m,k in ((0,"praise"),(0,"praise"),(1,"task_succeeded"))]
    short=simulate(Simulation(steps=steps,until_minute=1))["timeline"]
    long=run(spec(scenario="idle",schedule=LifeSchedule(),events=tuple(LabEvent(minute=s.minute,kind=s.kind,intensity=s.intensity) for s in steps),until_minute=1))
    assert short[1]["snapshot"] == short[2]["snapshot"]
    assert short[-1]["snapshot"].energy == long["end"]["energy"]
    assert short[-1]["snapshot"].immediate == long["end"]["immediate"]
    assert long["events"][1]["gain"] == 0


def test_simulation_rejects_unrepresentable_civil_dates():
    for start in ("0001-01-01T00:00:00Z","9999-12-22T00:00:00Z"):
        with pytest.raises(ValidationError):
            LifeExperiment(start=start,days=30)
