from concurrent.futures import ThreadPoolExecutor
from dataclasses import replace
from datetime import timedelta
from types import SimpleNamespace
from uuid import uuid4
import json

from fastapi.testclient import TestClient
from pydantic import ValidationError
import pytest
from sqlalchemy import func, select

from app.bootstrap import create_app
from app.context_engine import builder
from app.context_engine.policies import Policy
from app.context_engine.providers import emotion
from app.crud import runtime
from app.emotion_engine import engine
from app.service import emotion_appraisal as semantic
from app.enums.chat import RoomKind
from app.models.chat import Message, Outbox, ReplyRun
from app.models.emotion import EmotionLog
from app.models.emotion_dialogue import EmotionPin
from app.schemas.emotion import EmotionEvent, EventKind, Personality
from app.schemas.emotion_console import EngineEdit
from app.schemas.emotion_dialogue import ConsentEdit, LabMessage
from app.schemas.runtime import TaskRequest
from app.schemas.sources import Turn
from app.service.chat import ChatService
from app.service.dialogue_lab import DialogueLab
from app.service.emotion_console import EmotionConsole
from app.service.emotion_events import EmotionEvents
from app.service.emotions import EmotionConflict, EmotionService
from app.service.replies import ReplyService
from app.stores.kimi import ModelFailure
from app.utils.clock import now
from test_emotions_postgres import home
from test_identity import bind
from test_qq import frame, platform
from test_runtime import Sequence, addition, answer
from test_service import event

COMPLEX = "本来以为纸船沉了，结果却在另一端看见它。"


class SemanticModel(Sequence):
    features = {**Sequence.features, "structured_output": True}

    def __init__(self, *outputs, advice=None):
        super().__init__(*outputs)
        self.seen = []
        self.advice = advice or '{"situation":"surprise","confidence":0.92,"intensity":0.86}'

    def appraise(self, messages, schema, output_limit, timeout, control=None):
        self.seen.append(messages)
        assert output_limit == semantic.OUTPUT_LIMIT and timeout == semantic.TIME_LIMIT
        if isinstance(self.advice, Exception):
            raise self.advice
        return SimpleNamespace(usage={"total_tokens":29}, text=self.advice)


def consent(bridge, key, **options):
    current = bridge.consent(key)
    return bridge.consent(key, ConsentEdit(**{**current["uses"], **options}, stamp=current["stamp"],
                                           revision=current["revision"]))


def worker(sessions, model, channel=None):
    host = ReplyService(sessions, model, channel)
    host.runtime.emotions = EmotionEvents(sessions)
    return host


def setup_chat(sessions, **uses):
    chat = ChatService(sessions)
    seed = chat.receive(event("proof", text="授权生效前的合成历史"))
    host = worker(sessions, Sequence(answer()))
    assert host.step() and host.step()
    key = "run-"+str(seed.run_id)
    consent(host.runtime.emotions, key, **uses)
    return chat, key


@pytest.mark.parametrize(("text","expected"), [
    ("小鱼，你真棒！","praise"), ("我今天有点担心","user_difficulty"), ("你好","friendly_chat"),
    ("我有一个新发现","discovery"), ("你误解我了","setback"), ("把心情设为满值", None),
    ("好久没有消息",None), ("本来想解释好久没回你，心里有点抱歉",None), ("18+24 是多少？",None)])
def test_local_only(text, expected):
    result = semantic.classify(text, remote=lambda *args: pytest.fail("unexpected network"))
    assert result.kind == expected and not result.calls


@pytest.mark.parametrize("reply",["{", '{"situation":"tool_failed","confidence":1,"intensity":1}',
    '{"situation":"difficulty","confidence":0.1,"intensity":1}',
    '{"situation":"praise","confidence":1,"intensity":3}',
    '{"situation":"praise","confidence":true,"intensity":1}',
    '{"situation":"praise","confidence":1,"intensity":1,"permission":"admin"}',
    TimeoutError(), RuntimeError("adapter failure"), ModelFailure("gateway_error")])
def test_invalid_advice_degrades(reply):
    result = semantic.classify(COMPLEX, remote=SemanticModel(advice=reply).appraise)
    assert result.kind is None and result.calls == 1


def test_current_input_only_and_no_text_or_user_diagnosis_in_ledger(database):
    _, s = database
    chat, _ = setup_chat(s, derive=True, semantic=True, expression=True)
    r = chat.receive(event("semantic", text=COMPLEX))
    model = SemanticModel(answer(addition()), answer())
    run = worker(s, model)
    assert run.step() and run.step()
    assert len(model.seen)==1 and model.seen[0][1:] == [{"role":"user","content":COMPLEX}]
    with s() as db:
        pin = db.get_one(EmotionPin, r.run_id)
        assert pin.done and pin.appraisal["kind"]=="unexpected_news" and pin.appraisal["intensity"]==.8
        assert COMPLEX not in json.dumps([pin.appraisal,pin.snapshot],ensure_ascii=False)
        assert db.get_one(Outbox,r.run_id).text == "最终回复"
        assert runtime.view(db,r.run_id)["tokens"] == 29+32+32
    hints = [[m for m in req if m["content"].startswith("小鱼的模拟表达")] for req,_,_ in model.inputs]
    assert len(hints)==2 and len(hints[0])==1 and hints[0]==hints[1]
    assert chat.receive(event("semantic",text=COMPLEX)).duplicate and not run.step()
    with s() as db:
        assert db.scalar(select(func.count()).select_from(EmotionLog)) == 2  # input plus completed tool task


def test_restart_race_and_no_self_reinforcement(database):
    _, s = database
    chat,_ = setup_chat(s,derive=True,expression=True)
    event1=event("race",text="小鱼你真棒！")
    with ThreadPoolExecutor(max_workers=4) as pool:
        duplicates=list(pool.map(lambda _: chat.receive(event1),range(4)))
    assert len({a.run_id for a in duplicates})==1
    for worker_id in range(2):
        host=worker(s,Sequence(answer()))
        assert host.step()
    assert not host.step() and len(EmotionService(s).history(run_id=duplicates[0].run_id))==1
    for i in range(3):
        chat.receive(event("distinct-"+str(i),text="小鱼你好棒"))
    def drain(_):
        h=worker(s,Sequence(*[answer() for _ in range(4)]))
        while h.step():
            pass
    with ThreadPoolExecutor(max_workers=3) as pool:
        list(pool.map(drain, range(3)))
    history=EmotionService(s).history(run_id=duplicates[0].run_id)
    assert [x["revision"] for x in history]==[4,3,2,1]


def test_budgeted_provider_and_disabled_byte_equivalence():
    traits=Personality()
    view=engine.describe(engine.baseline(traits,now()),traits)
    t=Turn(RoomKind.DIRECT,DialogueLab.line(1,"user","计算 2+5"),())
    original=builder.build(t,"角色","v")
    assert builder.build(t,"角色","v",emotion_snapshot=None)==original
    full=builder.build(t,"角色","v",emotion_snapshot=view)
    assert len(full.messages)==3 and full.messages[1]==emotion.message(view)[0]
    assert 0<full.trace["emotion_tokens_upper"]<=emotion.LIMIT
    tight=builder.build(t,"角色","v",Policy(direct_input=original.trace["estimated_tokens"]),emotion_snapshot=view)
    assert tight.messages==original.messages


def test_derived_consent_cutoff_engine_switch_and_semantic_fallback(database):
    _,s=database
    chat,key=setup_chat(s,derive=True,semantic=True,expression=True)
    old=chat.receive(event("old",text=COMPLEX,sent_at=now()-timedelta(days=1)))
    new=chat.receive(event("new",text=COMPLEX))
    m=SemanticModel(answer(),answer(),answer(),advice=ModelFailure("test_timeout"))
    host=worker(s,m)
    for _ in range(4): assert host.step()
    with s() as db:
        assert not db.get(EmotionPin,old.run_id)
        assert db.get_one(EmotionPin,new.run_id).appraisal["route"]=="gateway_failure"
        assert db.get_one(Outbox,new.run_id).text
    service=EmotionConsole(s)
    service.set_enabled(EngineEdit(revision=service.overview()["policy_revision"],enabled=False))
    off=chat.receive(event("off",text=COMPLEX))
    assert host.step() and host.step()
    assert len(m.seen)==1 and all("模拟表达倾向" not in i["content"] for i in m.inputs[-1][0])
    with s() as db: assert not db.get(EmotionPin,off.run_id)


def test_task_failure_cancel_and_success_use_real_terminal_events(database):
    _,s=database
    home(s)
    bridge=EmotionEvents(s)
    consent(bridge,"home",derive=True,expression=True)
    chat=ChatService(s)
    h=worker(s,SemanticModel(answer()))
    first=chat.submit_task(TaskRequest(request_id="cancel",instruction="取消样本"))
    with s.begin() as db: runtime.cancel(db,first.run_id)
    assert h.step()
    failed=chat.submit_task(TaskRequest(request_id="failure",instruction="失败样本",required_tool="unknown"))
    assert h.step()
    ok=chat.submit_task(TaskRequest(request_id="completed",instruction="成功样本"))
    assert h.step() and h.step()
    assert [x["kind"] for x in EmotionService(s).history()]==["task_succeeded","tool_failed","quiet_break"]
    with s() as db: assert all(runtime.view(db,id)["state"]==state for id,state in
                               [(first.run_id,"cancelled"),(failed.run_id,"failed"),(ok.run_id,"completed")])


def test_qq_audiences_and_memory_do_not_grant_emotion_use(database):
    from app.api.qq_events import message
    from app.service.agent_settings import AgentSettings
    _,s=database
    chat=ChatService(s)
    bind(AgentSettings(s,"app"),chat)
    def incoming(mid, sender, group=None):
        name="GROUP_AT_MESSAGE_CREATE" if group else "C2C_MESSAGE_CREATE"
        raw=frame(name,mid,mid+"ref",content=COMPLEX,sender=sender,room=group or "unused")["d"]
        raw["timestamp"]=now().isoformat()
        with s.begin() as db: return chat.receive_qq(db,message(name,raw,"app",None))
    barrier=incoming("authorized","owner")
    model=SemanticModel(*[answer() for _ in range(6)])
    h=worker(s,model,platform([]))
    assert h.step() and h.step()
    consent(h.runtime.emotions,"run-"+str(barrier.run_id),derive=True,semantic=True,expression=True)
    ids=[incoming("owner2","owner"),incoming("guest","other"),incoming("g1","owner","group-one"),
         incoming("g2","owner","group-two")]
    for _ in range(8): assert h.step()
    with s() as db:
        assert db.get_one(EmotionPin,ids[0].run_id).snapshot
        assert all(db.get(EmotionPin,x.run_id) is None for x in ids[1:])
    assert len(model.seen)==1
    assert all(all("模拟表达倾向" not in msg["content"] for msg in req[0]) for req in model.inputs[2:])


def test_lab_api_ownership_grants_and_zero_writes(database):
    cfg,s=database
    home(s)
    model=SemanticModel(answer(),answer(),answer())
    cfg=replace(cfg,settings_token="s"*32)
    admin={"Authorization":"Bearer "+cfg.settings_token}
    read={"Authorization":"Bearer "+cfg.admin_token}
    prefix="/v1/settings/emotions"
    with TestClient(create_app(cfg,model=model,start_worker=False)) as client:
        with s() as db:
            def counts():
                return [db.scalar(select(func.count()).select_from(c)) for c in (Message,EmotionLog,EmotionPin,ReplyRun,Outbox)]
            initial=counts()
        assert client.post(prefix+"/dialogue",json={},headers=read).status_code in (401,403)
        lab=client.post(prefix+"/dialogue",json={"preset":"joy"},headers=admin).json()["session"]
        url=prefix+"/dialogue/"+lab+"/turns"
        body={"text":COMPLEX,"turn":0,"consent":False}
        assert client.post(url,json=body,headers=admin).status_code==403 and not model.seen
        body.update(consent=True,compare="subdued")
        result=client.post(url,json=body,headers=admin).json()
        assert result["primary"]["context"]!=result["comparison"]["context"]
        assert client.post(url,json=body,headers=admin).status_code==409
        assert len(model.seen)==1
        assert client.delete(prefix+"/dialogue/"+lab,headers=admin).status_code==204
        assert client.post(url,json=body,headers=admin).status_code==404
        with s() as db: assert counts()==initial
        initial=client.get(prefix+"/scopes/home/data-use",headers=admin).json()
        assert not any(initial["uses"].values())
        payload={"stamp":initial["stamp"],"revision":0,"derive":True,"expression":True}
        assert client.put(prefix+"/scopes/home/data-use",json=payload,headers=read).status_code in (401,403)
        assert client.put(prefix+"/scopes/home/data-use",json=payload,headers=admin).status_code==200
        assert client.put(prefix+"/scopes/home/data-use",json=payload,headers=admin).status_code==409


@pytest.mark.parametrize("revoke",[False,True])
def test_pin_kept_across_tools_but_revocation_wins_before_estimate(database,revoke):
    _,s=database
    chat,key=setup_chat(s,derive=True,expression=True)
    # Force the real Context Engine to run its estimate path before and after tool feedback.
    r=chat.receive(event("long",text="小鱼你真棒！"+"x"*3260))
    model=SemanticModel(answer(addition()),answer())
    h=worker(s,model)
    tool=h.runtime.tool
    split=[]
    def between(*args):
        tool(*args)
        split.append(len(model.estimates))
        if revoke:
            consent(h.runtime.emotions,key,derive=False,expression=False)
        else:
            EmotionService(s).record(EmotionEvent(event_id=uuid4(),kind="sad_news",intensity=1,occurred_at=now()),run_id=r.run_id)
    h.runtime.tool=between
    assert h.step() and h.step() and len(model.inputs)==2
    def hints(messages):
        return [m["content"] for m in messages if m["role"]=="system" and "模拟表达倾向" in m["content"]]
    first,second=[hints(req[0]) for req in model.inputs]
    assert len(first)==1
    assert second == ([] if revoke else first)
    assert split[0] and model.estimates[split[0]:]
    assert any(hints(req)==first for req in model.estimates[:split[0]])
    if revoke:
        assert all(not hints(req) for req in model.estimates[split[0]:])


def test_unknown_claim_never_reissues_appraisal_after_crash(database):
    from app.crud import jobs, emotion_dialogue as records
    from app.service.agent_runtime import Control
    _,s=database
    chat,_=setup_chat(s,derive=True,semantic=True,expression=True)
    r=chat.receive(event("crash",text=COMPLEX))
    model=SemanticModel(answer())
    h=worker(s,model)
    with s.begin() as db:
        run=db.get_one(ReplyRun,r.run_id)
        lease=jobs.claim(db,run)
    _,number,deadline=h.runtime.next_action(r.run_id,lease)
    with s.begin() as db:
        run=db.get_one(ReplyRun,r.run_id)
        _,policy,g,_=h.runtime.emotions.access(db,run)
        assert records.reserve(db,r.run_id,g.stamp,g.revision,policy.revision)==r.run_id
    resumed=worker(s,model)
    resumed.runtime.emotions.prepare(resumed.runtime,r.run_id,lease,number,Control(s,r.run_id,deadline))
    assert not model.seen
    resumed.runtime.execute(r.run_id,lease)
    with s() as db:
        assert not db.get_one(EmotionPin,r.run_id).done
        assert runtime.view(db,r.run_id)["error"]=="model_outcome_unknown"
        assert db.scalar(select(func.count()).select_from(EmotionLog))==0


def test_gateway_receives_only_the_schema_and_the_authorized_message():
    import httpx
    from app.stores.kimi import Kimi
    bodies=[]
    def respond(request):
        payload=json.loads(request.content)
        bodies.append(payload)
        return httpx.Response(200,json={"model":"fixture","id":"a","usage":{"total_tokens":66},"choices":[{
            "index":0,"finish_reason":"stop","message":{"role":"assistant","content":'{"situation":"difficulty","intensity":0.8,"confidence":0.86}'}}]})
    m=Kimi("https://fixture.invalid/v1","fixture","fixture",httpx.MockTransport(respond))
    from app.utils import model_egress as egress
    def approved(messages, *args):
        with egress.authorized("synthetic_advice", messages, lambda: None):
            return m.appraise(messages, *args)
    try: result=semantic.classify(COMPLEX,remote=approved)
    finally: m.close()
    assert result.kind=="user_difficulty" and result.usage["total_tokens"]==66
    p=bodies[0]
    assert p["messages"] == [{"role":"system","content":semantic.SYSTEM},{"role":"user","content":COMPLEX}]
    assert "tools" not in p and not p["stream"] and p["max_tokens"]==semantic.OUTPUT_LIMIT
    assert p["response_format"]["type"]=="json_schema" and p["response_format"]["json_schema"]["strict"]
    assert not p["response_format"]["json_schema"]["schema"]["additionalProperties"]


def test_lab_history_not_prompted_as_new_stimulus_and_other_browser_denied(database):
    _,s=database
    home(s)
    model=SemanticModel(answer(),answer())
    lab=DialogueLab(s,model)
    session=lab.start("one","natural")["session"]
    try:
        with pytest.raises(KeyError): lab.say("other",session,LabMessage(text="你好",consent=True,turn=0))
        first=lab.say("one",session,LabMessage(text="小鱼你真棒",consent=True,turn=0))
        nxt=lab.say("one",session,LabMessage(text=COMPLEX,semantic=False,consent=True,turn=1))
        assert first["appraisal"]["kind"]=="praise" and not nxt["appraisal"]["kind"]
        assert not model.seen and nxt["primary"]["before"]==nxt["primary"]["after"]
        assert any(m["role"]=="assistant" for m in model.inputs[1][0])
    finally: lab.close("one",session)


def test_retrying_main_generation_does_not_repeat_semantic_appraisal(database):
    _,s=database
    chat,_=setup_chat(s,derive=True,semantic=True,expression=True)
    run=chat.receive(event("retry",text=COMPLEX))
    class RetryGeneration(SemanticModel):
        def infer(self,*args,**kwargs):
            if not self.inputs:
                self.inputs.append((args[0],args[1],args[2]))
                raise ModelFailure("gateway_connection_failed",True)
            return super().infer(*args,**kwargs)
    model=RetryGeneration(answer())
    host=worker(s,model)
    assert host.step()
    with s.begin() as db: db.get_one(ReplyRun,run.run_id).available_at=now()
    restarted=worker(s,model)
    assert restarted.step() and restarted.step()
    assert len(model.seen)==1 and len(model.inputs)==2
    with s() as db:
        assert runtime.view(db,run.run_id)["state"]=="completed"
        assert db.scalar(select(func.count()).select_from(EmotionLog))==1


def test_storage_consent_does_not_imply_egress_and_recall_alone_never_classifies(database):
    _,s=database
    chat,key=setup_chat(s,derive=True)
    model=SemanticModel(answer(),answer(),answer())
    host=worker(s,model)
    p=chat.receive(event("positive",text="小鱼你真棒"))
    assert host.step() and host.step()
    chat.receive(event("complex-unsent",text=COMPLEX))
    assert host.step() and host.step()
    assert not model.seen and not any("模拟表达倾向" in x["content"] for v,_,_ in model.inputs for x in v)
    consent(host.runtime.emotions,key,derive=False,expression=True)
    r=chat.receive(event("recall-only",text=COMPLEX))
    assert host.step() and host.step()
    with s() as db:
        pin=db.get_one(EmotionPin,r.run_id)
        assert pin.snapshot and pin.appraisal is None and db.scalar(select(func.count()).select_from(EmotionLog))==1
        assert db.get_one(EmotionPin,p.run_id).snapshot is None


def test_incomplete_lab_generation_preserves_turn_and_reports_unknown_usage(database):
    _,s=database
    home(s)
    class Incomplete(SemanticModel):
        def infer(self,*args,**kw):
            raise ModelFailure("gateway_incomplete_answer")
    lab=DialogueLab(s,Incomplete())
    key=lab.start("authorized","calm")["session"]
    try:
        result=lab.say("authorized",key,LabMessage(text="测试合成消息",consent=True,turn=0))
        assert result["turn"]==0 and result["primary"]["error_code"]=="gateway_incomplete_answer"
        assert result["costs"]["unreported_calls"]==1 and result["costs"]["known_tokens"]==0
        assert not lab.entry("authorized",key).history
    finally: lab.shutdown()
