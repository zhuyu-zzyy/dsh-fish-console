"""Short-lived synthetic conversations. The lab has no channel, tool executor or chat writer."""
from contextlib import ExitStack
from dataclasses import dataclass, field
import secrets
from threading import Lock, Timer
from time import monotonic
from uuid import uuid4
from datetime import timedelta

from app.utils import model_egress as egress
from app.context_engine import builder
from app.crud import emotion_console as console, emotions, runtime
from app.emotion_engine import engine
from app.service.emotion_appraisal import classify
from app.enums.chat import RoomKind
from app.models.identity import Role, RoleVersion
from app.schemas.emotion import EmotionEvent, EventKind, Personality
from app.schemas.sources import HistoryLine, Turn
from app.service.emotion_lab import START
from app.service.emotions import EmotionConflict
from app.skills.companion import render_role
from app.stores.kimi import ModelFailure

SEEDS = {"natural": (None, 0), "joy": (EventKind.FRIENDLY_CHAT, 4), "shy": (EventKind.PRAISE, 1),
         "surprise": (EventKind.UNEXPECTED_NEWS, 1), "concern": (EventKind.USER_DIFFICULTY, 1),
         "disappointed": (EventKind.TOOL_FAILED, 2), "subdued": (EventKind.SAD_NEWS, 6), "calm": (EventKind.RELAXATION, 4)}


def stimulus(anchor, traits, at, kind, amount, *, recent=None):
    return engine.apply(anchor, traits, EmotionEvent(event_id=uuid4(), kind=kind, occurred_at=at,
                        intensity=amount), at, recent=recent)


def seed(traits, preset, at):
    anchor = engine.baseline(traits, at)
    kind, count = SEEDS[preset]
    for _ in range(count):
        anchor = stimulus(anchor, traits, at, kind, .82)
    return anchor


class Deadline:
    def __init__(self, seconds):
        self.until = monotonic() + seconds

    def check(self):
        if monotonic() >= self.until:
            raise ModelFailure("lab_generation_timeout")


@dataclass
class Session:
    owner: str
    stamp: str
    role_version: int
    profile_version: int
    anchor: object
    history: list = field(default_factory=list)
    recent: list = field(default_factory=list)
    expires: float = field(default_factory=lambda: monotonic()+900)
    turns: int = 0
    lock: Lock = field(default_factory=Lock)


class DialogueLab:
    def __init__(self, sessions, model, pet=None, *, public_persona=False):
        self.public_persona = public_persona
        self.pet = pet
        self.sessions, self.model = sessions, model
        self.items, self.lock = {}, Lock()
        self.timer = None

    def role(self, db):
        scope = emotions.resolve_scope(db, None)
        if not console.policy(db).enabled:
            raise PermissionError("开发情绪引擎已暂停")
        role = db.get_one(Role, scope.role_id)
        version = db.get_one(RoleVersion, (role.id, role.revision))
        profile = emotions.profile(db, role.id)
        traits = Personality.model_validate(profile.traits) if profile else Personality()
        return console.stamp(scope), version, traits, profile.revision if profile else 1

    def discard(self, key):
        with self.lock:
            self.items.pop(key, None)
 
    def shutdown(self):
        with self.lock:
            self.items.clear()
            if self.timer:
                self.timer.cancel()
                self.timer = None

    def schedule_expiry(self):
        if self.items and self.timer is None:
            delay = max(0., min(s.expires for s in self.items.values()) - monotonic())
            self.timer = Timer(delay, self.expire)
            self.timer.daemon = True
            self.timer.start()

    def expire(self):
        with self.lock:
            self.items = {k:s for k,s in self.items.items() if s.expires > monotonic()}
            self.timer = None
            self.schedule_expiry()

    def start(self, owner, preset):
        with self.sessions.begin() as db:
            stamp, version, traits, rev = self.role(db)
        entry = Session(owner, stamp, version.revision, rev, seed(traits, preset, START))
        with self.lock:
            if len(self.items) >= 32:
                raise EmotionConflict("实验会话已满，请结束已有实验")
            key = secrets.token_urlsafe(24)
            self.items[key] = entry
            self.schedule_expiry()
        return {"session": key, "turn": 0, "snapshot": engine.describe(entry.anchor, traits)}

    def entry(self, owner, key):
        with self.lock:
            entry = self.items.get(key)
        if entry is None or entry.expires <= monotonic() or entry.owner != owner:
            raise KeyError(key)
        return entry

    def close(self, owner, key):
        entry = self.entry(owner, key)
        with entry.lock:
            self.discard(key)

    def say(self, owner, key, request):
        if not request.consent:
            raise PermissionError("须明确允许将本次合成对话发送给开发模型网关")
        if not request.text.strip():
            raise ValueError("请输入合成消息")
        started = monotonic()
        entry = self.entry(owner, key)
        with entry.lock, self.sessions.begin() as db, ExitStack() as cleanup:
            self.entry(owner, key)
            if request.turn != entry.turns or entry.turns >= 12:
                raise EmotionConflict("实验轮次已改变或已满，请重新开始")
            stamp, role, traits, rev = self.role(db)
            if (stamp, role.revision, rev) != (entry.stamp, entry.role_version, entry.profile_version):
                raise EmotionConflict("会话身份或角色信息已变更，请重新开始")
            if not hasattr(self.model, "infer"):
                raise ValueError("开发模型网关未配置")
            profile = runtime.profile(db, getattr(self.model, "profile_key", None))
            features = profile.features if profile else getattr(self.model, "features", {})
            remote = getattr(self.model, "appraise", None) if request.semantic and features.get("structured_output") is True else None
            run = None
            if request.pet_lease:
                if self.pet is None:
                    raise PermissionError('仅开发桌宠支持联动')
                if request.pet_side == 'comparison' and not request.compare:
                    raise ValueError('请指定要展示的对比心情')
                run = self.pet.begin_dialogue(owner, request.pet_lease)
                cleanup.callback(self.pet.end_dialogue, owner, request.pet_lease, run, None)
            def check_lab():
                self.entry(owner, key)
                if not request.consent or entry.turns != request.turn:
                    raise PermissionError("实验授权已失效")
            def advise(messages, *args):
                with egress.authorized("synthetic_advice", messages, check_lab):
                    return remote(messages, *args)
            decision = classify(request.text, remote=advise if remote else None)
            at = START + timedelta(seconds=30 * (entry.turns + 1))
            current = self.line(len(entry.history)+1, "user", request.text)
            turn = Turn(RoomKind.DIRECT, current, tuple(entry.history))
            def generate(anchor, recent):
                before = engine.project(anchor, traits, at)
                after = stimulus(before, traits, at, decision.kind, decision.intensity, recent=recent) if decision.kind and decision.intensity else before
                snap = engine.describe(after, traits)
                persona = '你是小肥鱼，正在参与合成对话实验。温和简洁地回应，优先保证事实准确。' if self.public_persona else render_role(role.document, False)
                bundle = builder.build(turn, persona, f"{role.role_id}@{role.revision}", emotion_snapshot=snap)
                started = monotonic()
                result = {"before": engine.describe(before, traits), "after": snap,
                          "mood_valence": [before.mood.valence, after.mood.valence],
                          "context": bundle.messages[1]["content"] if "emotion_tokens_upper" in bundle.trace else None,
                          "hint_tokens_upper": bundle.trace.get("emotion_tokens_upper", 0),
                          "input_tokens_upper": bundle.trace["estimated_tokens"], "usage": {}, "calls": 1}
                try:
                    with egress.authorized("synthetic_dialogue", bundle.messages, check_lab):
                        answer = self.model.infer(bundle.messages, [], 720, Deadline(30), streaming=False)
                    if answer.calls or not answer.text:
                        raise ModelFailure("invalid_lab_reply")
                    result.update(reply=answer.text, usage=answer.usage or {}, model=answer.model)
                except ModelFailure as exc:
                    known = {"gateway_connection_failed", "gateway_outcome_unknown", "lab_generation_timeout",
                             "gateway_model_mismatch", "invalid_lab_reply", "gateway_incomplete_answer"}
                    code = str(exc)
                    result["error_code"] = code if code in known or (code.startswith("gateway_http_") and code[13:].isdigit()) else "generation_unavailable"
                    result["error"] = "模型未完成本次生成"
                result["elapsed_ms"] = round((monotonic()-started)*1000)
                return result, after
            reaction = [(decision.kind, at)] if decision.kind and decision.intensity else []
            main, updated = generate(entry.anchor, entry.recent)
            comparison, compared = generate(seed(traits, request.compare, at), []) if request.compare else (None, None)
            if run is not None:
                result, anchor = (comparison, compared) if request.pet_side == 'comparison' else (main, updated)
                recent = ([] if request.pet_side == 'comparison' else entry.recent) + reaction
                self.pet.end_dialogue(owner, request.pet_lease, run, result, anchor, traits, recent)
            if "reply" in main:
                entry.anchor = updated
                entry.recent.extend(reaction)
                entry.history.extend((current, self.line(current.seq+1, "assistant", main["reply"])))
                entry.turns += 1
            calls = ([decision.summary()] if decision.calls else []) + [main] + ([comparison] if comparison else [])
            amounts = [v["usage"].get("total_tokens") for v in calls]
            costs = {"calls": len(calls), "elapsed_ms": round((monotonic()-started)*1000),
                     "known_tokens": sum(n for n in amounts if n is not None), "unreported_calls": amounts.count(None)}
            return {"source": "synthetic", "turn": entry.turns, "costs": costs, "appraisal": decision.summary(),
                    "primary": main, "comparison": comparison}

    @staticmethod
    def line(seq, role, text):
        return HistoryLine(seq, 0, seq, f"lab-{seq}", role, role, "测试者" if role == "user" else "小鱼", text, None)
