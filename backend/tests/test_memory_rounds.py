from app.service.replies import ReplyService
from app.service.agent_runtime import Control
from app.stores.kimi import Completion
from app.crud import jobs
from app.models.chat import ReplyRun
from test_preference_memory import grant, receive, setup, synthetic
from test_qq import platform
from test_runtime import Sequence, addition, answer


def test_revoke_between_reasoning_rounds_stops_tool_feedback(database):
    _, sessions = database
    engine, chat = setup(sessions, store=True, recall=True)
    synthetic(engine)
    run = receive(chat, "C2C_MESSAGE_CREATE", "multistep", "我的饮食偏好是什么")
    api = platform([])
    model = Sequence(answer(addition()), answer())
    runtime = ReplyService(sessions, model, api).runtime
    try:
        with sessions.begin() as db:
            lease = jobs.claim(db, db.get_one(ReplyRun, run.run_id))
        _, number, deadline = runtime.next_action(run.run_id, lease)
        assert not runtime.infer(run.run_id, lease, number, Control(sessions, run.run_id, deadline))
        assert "虚构甜豆卷" in str(model.inputs)
        grant(engine)
        runtime.execute(run.run_id, lease)
        assert len(model.inputs) == 1 and chat.run(run.run_id).error == "memory_authorization_changed"
    finally:
        api.close()


def test_old_answers_sources_and_quotes_cannot_reintroduce_withdrawn_facts(database):
    _, sessions = database
    engine, chat = setup(sessions, extract=True, store=True, automatic=True, recall=True)
    api = platform([])
    model = Sequence(
        Completion("受影响的合成回复", "fixture", "first", {"total_tokens": 32}, 0, 1),
        answer(),
        answer(),
        answer(),
    )
    service = ReplyService(sessions, model, api)
    try:
        receive(chat, "C2C_MESSAGE_CREATE", "original", "我喜欢喝样例花茶")
        assert service.step() and service.step()
        receive(chat, "C2C_MESSAGE_CREATE", "repeated", "我喜欢喝样例花茶")
        assert service.step() and service.step()
        receive(chat, "C2C_MESSAGE_CREATE", "recall", "我的饮食偏好是什么")
        assert service.step() and service.step()
        assert "样例花茶" in str(model.inputs[-1][0])
        grant(engine)
        receive(chat, "C2C_MESSAGE_CREATE", "quoted", "看一下", quoted="original-ref")
        assert service.step() and service.step()
        assert not any(v in str(model.inputs[-1][0]) for v in ("样例花茶", "受影响的合成回复"))
    finally:
        api.close()
