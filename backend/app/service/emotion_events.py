"""Scoped consent, idempotent input appraisal and immutable per-run expression snapshots."""
from collections import OrderedDict
from threading import Lock
from uuid import NAMESPACE_URL, uuid5
from time import monotonic
from app.crud import emotion_console as console, emotion_dialogue as records, emotions, jobs, memory, runtime
from app.crud import emotion_life
from app.models.chat import ReplyRun
from app.models.identity import RunIdentity
from app.models.memory import Preference
from sqlalchemy import select
from app.models.emotion import EmotionLog
from app.emotion_engine import engine
from app.utils import model_egress as egress
from app.service.emotion_appraisal import CALL_BUDGET, TIME_LIMIT, classify
from app.models.emotion_dialogue import EmotionPin
from app.models.runtime import InferenceStep
from app.schemas.emotion import Anchor, EmotionEvent, EventKind, Personality, Snapshot
from app.schemas.emotion_dialogue import Uses
from app.service.emotions import EmotionConflict, EmotionService
from app.utils.clock import now


def event_id(source, key):
    return uuid5(NAMESPACE_URL, f"fish/emotion/{source}/{key}")


class EmotionEvents:
    def __init__(self, sessions):
        self.sessions = sessions
        self.engine = EmotionService(sessions)
        self.transient = OrderedDict()
        self.lock = Lock()

    def remember_run(self, run_id, snapshot):
        # Bounded to the lifetime of an active run; a crash cannot replay this reaction.
        with self.lock:
            wall = monotonic()
            while self.transient and (len(self.transient) >= 256 or next(iter(self.transient.values()))[0] <= wall):
                self.transient.popitem(last=False)
            self.transient[run_id] = (wall + 300, snapshot)

    def consent(self, key, edit=None):
        with self.sessions.begin() as db:
            if key.startswith("run-") and key[4:].isdecimal():
                scope = emotions.resolve_scope(db, int(key[4:]))
            else:
                scope = console.select_scope(db, key)
            stamp = console.stamp(scope)
            wall = now()
            row = records.grant(db, stamp, create_at=wall if edit else None)
            if edit:
                if edit.stamp != stamp or edit.revision != row.revision:
                    raise EmotionConflict("会话身份或数据授权已改变，请刷新")
                uses = Uses(**{k: getattr(edit, k) for k in Uses.model_fields}).model_dump(exclude_none=True)
                if row.uses != uses:
                    row.uses, row.since, row.revision = uses, wall, row.revision + 1
                    console.audit(db, scope.role_id, None, wall, "dialogue_consent",
                                  {"stamp": stamp, "revision": row.revision, **uses})
            return {"stamp": stamp, "revision": row.revision if row else 0,
                    "effective_persist": Uses.model_validate(row.uses).saves if row else False,
                    "uses": row.uses if row else Uses().model_dump(exclude_none=True), "since": row.since if row else None}

    def access(self, db, run):
        try:
            scope = emotions.resolve_scope(db, run.id)
        except PermissionError:
            return None
        policy = console.policy(db)
        if not policy.enabled:
            return None
        grant = records.grant(db, console.stamp(scope))
        if not grant or not any(grant.uses.get(k) for k in ("derive", "expression")):
            return None
        origin = records.input_origin(db, run)
        if not origin or origin.role != "user" or min(origin.received_at, origin.sent_at) < grant.since:
            return None
        return scope, policy, grant, origin.received_at

    @staticmethod
    def valid(pin, access):
        return (pin is not None and access is not None and pin.stamp == access[2].stamp
                and pin.grant_revision == access[2].revision and pin.engine_revision == access[1].revision)

    def optional_signal(self, db, run, source, reference, at):
        access = self.access(db, run)
        if not access or access[0].audience != "owner_direct" or not access[2].uses["derive"] or not Uses.model_validate(access[2].uses).saves:
            return
        scope, _, _, received = access
        _, options, since = emotion_life.sources(db, scope)
        origin = records.input_origin(db, run)
        if not since or min(origin.sent_at, received, at) < since or not getattr(options, source):
            return
        is_reply = source == "companion_answer"
        key = event_id("input", run.trigger_id) if is_reply else event_id("memory_confirmation", reference)
        self.engine.record_in(db, scope, EmotionEvent(event_id=key, occurred_at=at,
                              kind=EventKind.FRIENDLY_CHAT if is_reply else EventKind.DISCOVERY, intensity=.3))

    def memory_confirmation(self, db, preference, grant):
        if not db.scalar(select(Preference.id).where(Preference.id == preference.id, memory.independent_evidence(db))):
            return
        for run_id in emotion_life.evidence_runs(db, preference.id):
            audit = db.get(RunIdentity, run_id)
            current = memory.for_audit(db, audit) if audit else None
            if current and current.id == grant.id and current.permissions.get("store"):
                self.optional_signal(db, db.get_one(ReplyRun, run_id), "memory_confirmation",
                                     preference.id, preference.updated)

    def prepare(self, host, run_id, lease, number, control):
        if number != 1:
            return
        # Commit the claim before any optional external request. After a crash its outcome stays unknown.
        with self.sessions.begin() as db:
            run = jobs.owned(db, run_id, lease)
            if not run:
                return
            host.authorized(db, run)
            access = self.access(db, run)
            if not access or not records.reserve(db, run.id, access[2].stamp, access[2].revision, access[1].revision):
                return
        with self.sessions.begin() as db:
            run = jobs.owned(db, run_id, lease)
            if not run:
                return
            host.authorized(db, run)
            control.check()
            access = self.access(db, run)
            pin = db.get(EmotionPin, run.id)
            if not self.valid(pin, access):
                return
            scope, _, grant, received = access
            uses = Uses.model_validate(grant.uses)
            step = db.get_one(InferenceStep, (run.id, number))
            state = emotions.state(db, scope)
            input_applied = state and db.get(EmotionLog, (state.id, event_id("input", run.trigger_id)))
            ephemeral = None
            if uses.derive and not input_applied and run.reason != "local_task" and not memory.private_history(db, run.room_id, [run.trigger_id]):
                # Only the current user's own text. Never load quotes, role text, memories or model replies.
                content = records.input_text(db, run)
                features = runtime.profile(db, getattr(host.model, "profile_key", None))
                caps = features.features if features else getattr(host.model, "features", {})
                remote = None
                if (uses.semantic and caps.get("structured_output") is True and step.reserved >= CALL_BUDGET + 1200
                        and control.end - monotonic() > TIME_LIMIT + 2):
                    adapter = getattr(host.model, "appraise", None)
                    if adapter:
                        def remote(messages, *args):
                            with egress.authorized("emotion_advice", messages, lambda: host.authorized(db, run)):
                                return adapter(messages, *args)
                decision = classify(content, remote=remote, control=control)
                if uses.saves:
                    pin.appraisal = decision.summary()
                if decision.calls:
                    # Subtract from the original reservation; retain this charge on generation success and retry.
                    usage = decision.usage
                    measured = max(usage.get("total_tokens", 0), usage.get("prompt_tokens", 0) + usage.get("completion_tokens", 0))
                    cost = measured or CALL_BUDGET
                    if uses.saves:
                        pin.appraisal = {**pin.appraisal, "accounted_tokens": cost,
                                         "accounting": "reported" if measured else "conservative_bound"}
                    if cost >= step.reserved:
                        task = runtime.locked_task(db, run_id)
                        task.tokens += cost - step.reserved + 1
                    step.reserved = max(1, step.reserved - cost)
                if decision.kind and decision.intensity:
                    event = EmotionEvent(event_id=event_id("input", run.trigger_id), kind=decision.kind,
                                         occurred_at=received, intensity=decision.intensity)
                    if uses.saves:
                        self.engine.record_in(db, scope, event)
                    else:
                        ephemeral = event
            if uses.expression:
                profile = emotions.profile(db, scope.role_id)
                saved = emotions.state(db, scope)
                if (saved and saved.revision) or ephemeral:
                    traits = Personality.model_validate(profile.traits) if profile else Personality()
                    wall = now()
                    anchor = Anchor.model_validate(saved.anchor) if saved else engine.baseline(traits, wall)
                    current = engine.apply(anchor, traits, ephemeral, wall, recent=()) if ephemeral else engine.project(anchor, traits, wall)
                    snapshot = engine.describe(current, traits, emotion_life.schedule(db, scope.role_id, current.at)[1])
                    if uses.saves:
                        pin.snapshot = snapshot.model_dump(mode="json")
                    else:
                        self.remember_run(run.id, snapshot)
            pin.done = True

    def snapshot(self, db, run):
        pin = db.get(EmotionPin, run.id)
        if pin and pin.done and self.valid(pin, self.access(db, run)):
            if pin.snapshot:
                return Snapshot.model_validate(pin.snapshot)
            with self.lock:
                entry = self.transient.get(run.id)
                if entry and entry[0] > monotonic():
                    return entry[1]
        return None

    def terminal(self, db, run, task):
        with self.lock:
            self.transient.pop(run.id, None)
        # Only real task work. Generating a chat reply and waiting for a user are never stimuli.
        if run.reason != "local_task" and not task.tool_count:
            return
        kind = {"completed": EventKind.TASK_SUCCEEDED, "failed": EventKind.TOOL_FAILED,
                "timed_out": EventKind.TOOL_FAILED, "cancelled": EventKind.QUIET_BREAK}.get(task.state)
        if not kind:
            return
        access = self.access(db, run)
        if access and access[2].uses["derive"] and Uses.model_validate(access[2].uses).saves:
            # A run has exactly one terminal transition; using the timestamp of that transition
            # makes re-observation after restart idempotent.
            completed = records.terminal_at(db, run.id, task.state)
            if completed:
                effect = self.engine.record_in(db, access[0], EmotionEvent(event_id=event_id("task", run.id),
                    kind=kind, occurred_at=completed, intensity=.35 if task.state == "cancelled" else .65))
                if effect.applied:
                    runtime.emit(db, run.id, "emotion.task_applied", terminal_state=task.state)
