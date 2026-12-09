from datetime import UTC, datetime, timedelta
from collections import deque
from dataclasses import replace
from uuid import UUID

from fastapi.testclient import TestClient
from sqlalchemy import func, select
from app.bootstrap import create_app
from app.crud import emotion_console as scopes
from app.emotion_engine import adaptation, engine
from app.models.emotion import EmotionLog, EmotionState
from app.models.emotion_dialogue import EmotionPin
from app.schemas.emotion import EmotionEvent, Personality
from app.service.pet_expression import PetExpressions
from app.service.pet_preview import PreviewDesktop, PreviewExpressions
from app.stores.pet_window import PetWindow, device_key
from test_desktop import setup, select_room, deliver
from test_emotion_dialogue import SemanticModel, answer, consent, setup_chat, worker
from test_emotions_postgres import home
from test_runtime import addition
from test_service import event


def test_transient_analysis_is_run_scoped_and_never_persists_a_reaction(database):
    _, sessions = database
    chat, _ = setup_chat(sessions, derive=True, persist=False, expression=True)
    model = SemanticModel(answer(addition()), answer())
    host = worker(sessions, model)
    run = chat.receive(event("release-ephemeral", text="小鱼你真棒！"))
    assert host.step() and host.step()
    hints = [[m["content"] for m in req if "小鱼的模拟表达" in m["content"]] for req, _, _ in model.inputs]
    assert len(hints)==2 and len(hints[0])==1 and hints[0]==hints[1]
    with sessions() as db:
        pin = db.get_one(EmotionPin, run.run_id)
        assert pin.done and pin.snapshot is None and pin.appraisal is None
        assert db.scalar(select(func.count()).select_from(EmotionLog))==0
        assert db.scalar(select(func.count()).select_from(EmotionState))==0
    assert not host.runtime.emotions.transient


def test_public_api_omission_does_not_save_and_preview_has_separate_credentials(database,tmp_path):
    cfg,sessions=database
    home(sessions)
    cfg=replace(cfg, settings_token="s"*32,pet_directory=tmp_path/"desktop")
    admin={"Authorization":"Bearer "+cfg.settings_token}
    key=device_key(cfg.pet_directory,create=True)
    distinct=device_key(tmp_path/"emotion-preview",create=True)
    with TestClient(create_app(cfg,start_worker=False)) as api:
        route="/v1/settings/emotions/scopes/home/data-use"
        state=api.get(route,headers=admin).json()
        updated=api.put(route,headers=admin,json={"stamp":state["stamp"],"revision":0,"derive":True}).json()
        assert updated["effective_persist"] is False and updated["uses"]["pet"] is False
        preview="/v1/settings/emotions/preview-pet"
        assert api.get(preview,headers=admin).json()["synthetic_only"] is True
        assert api.get(preview,headers={"Authorization":"Bearer "+cfg.admin_token}).status_code==401
        appearance={"revision":1,"appearance":{"scale":48}}
        assert api.put("/v1/preview-desktop/appearance",json=appearance,headers={"Authorization":"Bearer "+key}).status_code==401
        assert api.put("/v1/desktop/appearance",json=appearance,headers={"Authorization":"Bearer "+distinct}).status_code==401
        assert api.put("/v1/preview-desktop/appearance",json=appearance,headers={"Authorization":"Bearer "+distinct}).status_code==200
        assert api.get("/v1/settings/desktop",headers=admin).json()["options"]["scale"]!=48


def test_formal_pet_preserves_owner_captions_with_emotions_off_and_disallows_cross_room(database,tmp_path):
    _,chat,pet=setup(database,tmp_path)
    select_room(pet,source="owner_qq",other_status=False,voice=False)
    pet.expressions=PetExpressions(chat.sessions,live=True)
    feed=pet.live()
    assert feed.collect()[0]["kind"]=="bind"
    key=deliver(chat,"C2C_MESSAGE_CREATE","formal-one","owner")
    packets=feed.collect()
    assert any(p.get("text")=="最终回复" and p["run"]==key for p in packets)
    assert all(p.get("value") is None for p in packets)
    with chat.sessions() as db:
        assert scopes.owner_scope(db)[1].room_id==pet.state()["selected_room"]
        assert any(s["audience"]=="owner_direct" for s in scopes.choices(db))
        assert not any(s["audience"]=="owner_direct" for s in scopes.choices(db,public=True))
    deliver(chat,"C2C_MESSAGE_CREATE","visitor","other")
    assert not any(p.get("text") or p.get("value") for p in feed.collect())
    preview=PreviewDesktop(PreviewExpressions(chat.sessions),PetWindow(tmp_path/"preview"))
    f=preview.live()
    assert all(p.get("text") is None and p.get("value") is None for p in f.collect()+f.collect())


def negative_recovery():
    traits=Personality()
    start=datetime(2026,12,9,tzinfo=UTC)
    initial=engine.baseline(traits,start)
    state=initial
    recent=deque(maxlen=adaptation.LIMIT)
    valences=[]
    for i in range(120):
        wall=start+timedelta(minutes=i*2)
        event=EmotionEvent(event_id=UUID(int=i+1),kind="tool_failed",occurred_at=wall,intensity=1.)
        state=engine.apply(state,traits,event,wall,recent=recent)
        recent.append((event.kind,wall))
        valences.append(state.mood.valence)
    samples=[]
    for minute in range(0,3*24*60+1):
        anchor=engine.project(state,traits,state.at+timedelta(minutes=minute))
        snapshot=engine.describe(anchor,traits)
        samples.append((anchor.mood.valence,snapshot.intensity,anchor.energy))
    assert all(b[0]+1e-10>=a[0] for a,b in zip(samples,samples[1:]))
    assert min(valences)>-1 and all(abs(row[0])<=1 and 0<=row[2]<=1 for row in samples)
    recovered=next(i for i,v in enumerate(samples) if abs(v[0]-initial.mood.valence)<=.01)
    immediate=next(i for i,v in enumerate(samples) if v[1]<=.01)
    assert 0<immediate<recovered<3*24*60
    assert engine.project(state,traits,state.at+timedelta(days=30)).mood.valence==initial.mood.valence
    return {"events":120,"interval_minutes":2,"baseline_valence":initial.mood.valence,
            "minimum_valence":min(valences),"minimum_pleasure":engine.describe(state,traits).pleasure,
            "at_stop_intensity":samples[0][1],"immediate_below_0_01_minutes":immediate,
            "mood_within_0_01_minutes":recovered,"monotone_recovery":True,
            "samples":[{"minutes":m,"valence":samples[m][0],"intensity":samples[m][1],
                        "energy":samples[m][2]} for m in (0,5,15,60,120,360,720,1440,4320)]}


def test_repeated_negative_events_stop_and_recover():
    assert negative_recovery()["events"]==120
