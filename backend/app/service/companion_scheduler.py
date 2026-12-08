"""State transitions and a durable single-attempt reservation for proactive delivery."""

from datetime import timedelta
import json
import logging
from sqlalchemy import func, or_, select
from app.crud import companionship as tasks, identity, memory, runtime, timeline
from app.models.chat import Outbox, ReplyRun, Room
from app.models.companionship import CompanionTask, PerceptionPolicy
from app.models.memory import MemoryExposure
from app.models.identity import Workspace
from app.schemas.companionship import CompanionOptions
from app.schemas.runtime import TaskRequest
from app.service.companion_intake import LABELS
from app.stores.qq import QQError
from app.utils.clock import now


class CompanionError(ValueError):
    pass


def view(t):
    return {
        k: getattr(t, k)
        for k in (
            "id",
            "kind",
            "target",
            "room_id",
            "policy_revision",
            "topic",
            "state",
            "due",
            "created",
            "dispatched",
            "run_id",
            "receipt",
            "error",
        )
    }


def set_state(db, t, state, error=None):
    t.state, t.error = state, error
    if t.run_id:
        runtime.emit(
            db, t.run_id, "companion.state", task_id=t.id, state=state, target=t.target, error=error
        )


class CompanionScheduler:
    def __init__(self, sessions, chat, qq, window, app_id):
        self.sessions, self.chat, self.qq, self.window, self.app_id = sessions, chat, qq, window, app_id

    def monitor(self):
        with self.sessions.begin() as db:
            p = tasks.policy(db)
            screen = db.get_one(PerceptionPolicy, 1).options.get("settings", {})
            return {
                "enabled": bool(p.options.get("enabled")),
                "screen_active": bool(screen.get("enabled") and not screen.get("paused")),
                "tasks": dict(
                    db.execute(
                        select(CompanionTask.state, func.count()).group_by(CompanionTask.state)
                    ).all()
                ),
                "memory_runs": db.scalar(select(func.count(func.distinct(MemoryExposure.run_id)))),
            }

    def state(self):
        with self.sessions.begin() as db:
            agent = identity.agent(db)
            row = tasks.policy(db)
            latest = db.scalars(
                select(CompanionTask).order_by(CompanionTask.created.desc()).limit(80)
            ).all()
            outcome = db.scalar(
                select(CompanionTask)
                .where(
                    CompanionTask.target == "qq",
                    CompanionTask.receipt.is_not(None),
                    CompanionTask.owner == agent.owner_id,
                    CompanionTask.generation == agent.owner_generation,
                    CompanionTask.room_id == memory.owner_target(db, agent, self.app_id),
                )
                .order_by(CompanionTask.dispatched.desc())
                .limit(1)
            )
            return {
                "revision": row.revision,
                "options": CompanionOptions.model_validate(row.options),
                "owner_room": memory.owner_target(db, agent, self.app_id),
                "qq_capability": outcome.receipt if outcome else {"result": "unverified"},
                "tasks": [view(t) for t in latest],
            }

    def configure(self, edit):
        with self.sessions.begin() as db:
            agent = identity.agent(db, edit=True)
            row = tasks.policy(db, True)
            if edit.revision != row.revision:
                raise CompanionError("设置已变更，请刷新")
            if edit.options.enabled and not db.get_one(Workspace, agent.home_workspace_id).enabled:
                raise CompanionError("请先启用固定陪伴主会话")
            if edit.options.enabled and not memory.owner_target(db, agent, self.app_id):
                raise CompanionError("请先绑定本人 QQ 私聊")
            row.revision += 1
            row.options, row.owner, row.generation, row.changed = (
                edit.options.model_dump(),
                agent.owner_id,
                agent.owner_generation,
                now(),
            )
            for job in db.scalars(select(CompanionTask).where(CompanionTask.state.in_(tasks.ACTIVE))):
                if job.state == "dispatching":
                    set_state(db, job, "unknown", "authorization_changed_after_reservation")
                else:
                    set_state(db, job, "cancelled", "policy_changed")
            return {"revision": row.revision}

    def trial(self, edit):
        with self.sessions.begin() as db:
            agent = identity.agent(db)
            row = tasks.policy(db, True)
            room = memory.owner_target(db, agent, self.app_id)
            if not db.get_one(Workspace, agent.home_workspace_id).enabled:
                raise CompanionError("请先启用固定陪伴主会话")
            if not room or edit.revision != row.revision:
                raise CompanionError("本人绑定或设置已变化")
            opts = CompanionOptions.model_validate(row.options)
            existing = db.scalar(select(CompanionTask).filter_by(source_key="trial:" + edit.request_id))
            if existing:
                if (
                    existing.target != edit.target
                    or existing.owner != agent.owner_id
                    or existing.generation != agent.owner_generation
                ):
                    raise CompanionError("试问编号已使用")
                return view(existing)
            t = tasks.queue(
                db,
                row,
                agent,
                room,
                kind="trial",
                target=edit.target,
                source="trial:" + edit.request_id,
                topic=opts.topics[0],
                due=now() + timedelta(seconds=15),
            )
            return view(t)

    def finish(self, key, operation):
        with self.sessions.begin() as db:
            identity.agent(db)
            tasks.policy(db, True)
            t = db.get(CompanionTask, key, with_for_update=True)
            if not t:
                raise CompanionError("任务不存在")
            if operation == "end-wait" and t.state in ("waiting", "unknown"):
                set_state(db, t, "closed")
            elif operation == "cancel" and t.state in ("pending", "reasoning", "pet_pending"):
                set_state(db, t, "cancelled")
            elif t.state not in ("cancelled", "closed", "answered"):
                raise CompanionError("当前状态无法执行该操作")
            return view(t)

    def idle(self, db, p, agent, opts, when):
        if not (
            opts.enabled
            and opts.idle
            and p.owner == agent.owner_id
            and p.generation == agent.owner_generation
        ):
            return
        room = memory.owner_target(db, agent, self.app_id)
        if not room:
            return
        active = db.scalar(select(CompanionTask.id).where(CompanionTask.state.in_(tasks.ACTIVE)).limit(1))
        if active:
            return
        recent = tasks.latest_activity(db, room)
        previous = db.scalar(
            select(func.max(CompanionTask.created)).where(CompanionTask.policy_revision == p.revision)
        )
        due = max(t for t in (recent, p.changed, previous) if t) + timedelta(minutes=opts.idle_minutes)
        if due <= when:
            seq = db.scalar(
                select(func.count())
                .select_from(CompanionTask)
                .where(CompanionTask.policy_revision == p.revision)
            )
            tasks.queue(
                db,
                p,
                agent,
                room,
                kind="idle",
                target=opts.target,
                source=f"idle:{p.revision}:{due.isoformat()}",
                topic=opts.topics[seq % len(opts.topics)],
                due=due,
            )

    def tick(self):
        dispatch = None
        with self.sessions.begin() as db:
            agent = identity.agent(db)
            p = tasks.policy(db, True)
            opts = CompanionOptions.model_validate(p.options)
            instant = now()
            self.idle(db, p, agent, opts, instant)
            for t in db.scalars(
                select(CompanionTask)
                .where(
                    CompanionTask.state.in_(tasks.ACTIVE),
                    or_(
                        CompanionTask.due <= instant,
                        CompanionTask.generation != agent.owner_generation,
                        CompanionTask.role != agent.role_id,
                        CompanionTask.policy_revision != p.revision,
                    ),
                )
                .order_by(CompanionTask.due, CompanionTask.id)
                .limit(100)
            ):
                if t.state == "dispatching":
                    if t.dispatched < instant - timedelta(seconds=45):
                        set_state(db, t, "unknown", "delivery_outcome_unknown")
                    continue
                denied = tasks.allowed(db, t, p, instant)
                if t.state == "waiting" and denied == "quiet_hours":
                    continue
                if denied:
                    set_state(db, t, "cancelled", denied)
                    continue
                if t.state == "waiting":
                    continue
                if t.state == "pet_pending":
                    status = self.window.status()
                    if status.get("metrics", {}).get("last_run") == t.run_id:
                        answered = (t.receipt or {}).get("owner_reply_received", False)
                        t.receipt = {"result": "captioned"}
                        set_state(db, t, "answered" if answered else "waiting")
                    elif instant - t.dispatched > timedelta(seconds=12):
                        set_state(db, t, "unknown", "pet_ack_missing")
                    continue
                blocked = tasks.limits(db, t, opts, instant)
                if blocked:
                    # A user appointment may wait for a previous interaction, never send stale idle/trial greetings.
                    if t.kind == "appointment" and instant < t.due + timedelta(minutes=10):
                        continue
                    set_state(db, t, "skipped", blocked)
                    continue
                if t.state == "pending":
                    if instant - t.due > timedelta(minutes=10):
                        set_state(db, t, "skipped", "expired")
                        continue
                    if t.target == "pet" and not self.pet_ready():
                        set_state(db, t, "skipped", "pet_offline")
                        continue
                    instruction = (
                        "你正在执行一次已授权的陪伴问候。只返回一句简短自然的问候或问题，不加引号。"
                        "如果不适合打扰，仅返回 SKIP。话题为" + LABELS[t.topic] + "。"
                    )
                    if t.kind == "appointment":
                        instruction += "这是本人约定回访的题目数据：" + json.dumps(
                            t.note, ensure_ascii=False
                        )
                    receipt = self.chat.submit_task_in(
                        db, TaskRequest(request_id=t.id, instruction=instruction), proactive=True
                    )
                    t.run_id = receipt.run_id
                    set_state(db, t, "reasoning")
                    break
                run = db.get_one(ReplyRun, t.run_id)
                if run.status in {"queued", "generating", "pending_delivery"}:
                    continue
                if run.status != "local_completed":
                    set_state(db, t, "failed", "inference_failed")
                    continue
                output = db.get_one(Outbox, t.run_id).text.strip()
                if not output or output.upper().strip("。.!") == "SKIP":
                    set_state(db, t, "skipped", "agent_declined")
                    continue
                if len(output) > 500:
                    set_state(db, t, "failed", "output_too_long")
                    continue
                if t.target == "pet":
                    if not self.pet_ready():
                        set_state(db, t, "skipped", "pet_offline")
                        continue
                    t.dispatched = instant
                    set_state(db, t, "pet_pending")
                    runtime.emit(db, t.run_id, "companion.pet_start", task_id=t.id)
                    runtime.emit(db, t.run_id, "companion.pet_text", task_id=t.id)
                    break
                t.dispatched = instant
                set_state(db, t, "dispatching")
                dispatch = t.id
                break
        if dispatch:
            self.deliver(dispatch)

    def pet_ready(self):
        s = self.window.status()
        return s.get("connected") and s.get("visible")

    def deliver(self, key):
        with self.sessions.begin() as db:
            agent = identity.agent(db)
            # QQ ingress locks the room before its consent/task rows.
            room_id = db.get_one(CompanionTask, key).room_id
            room = db.get_one(Room, room_id, with_for_update=True)
            p = tasks.policy(db, True)
            t = db.get_one(CompanionTask, key, with_for_update=True, populate_existing=True)
            if t.state != "dispatching":
                return
            denied = tasks.allowed(db, t, p) or tasks.limits(
                db, t, CompanionOptions.model_validate(p.options), now()
            )
            if denied or not self.qq or self.qq.app_id != room.bot_id:
                set_state(db, t, "cancelled", denied or "qq_not_available")
                return
            text = db.get_one(Outbox, t.run_id).text.strip()
            try:
                answer = self.qq.send_proactive(room.direct_peer, text)
            except QQError as exc:
                t.receipt = {
                    "result": "unknown" if exc.uncertain else "rejected",
                    "code": exc.code,
                    "http_status": exc.status,
                    "trace_id": exc.trace,
                }
                set_state(db, t, "unknown" if exc.uncertain else "failed", exc.code)
                return
            if not timeline.by_external(db, room.id, answer.id):
                timeline.append(
                    db,
                    room,
                    external_id=answer.id,
                    role="assistant",
                    sender_id=room.bot_id,
                    display_name=agent.name,
                    text=text,
                    mentions=[],
                    reply_to=None,
                    input_hash=None,
                    platform_ref=answer.reference,
                    sent_at=now(),
                )
            t.receipt = {
                "result": "accepted",
                "outbound_id": answer.id,
                "trace_id": answer.trace_id,
                "http_status": answer.http_status,
            }
            set_state(db, t, "waiting")

    def worker(self, stop):
        while not stop.wait(1):
            try:
                self.tick()
            except Exception as error:
                logging.getLogger(__name__).error("Companion tick failed (%s)", type(error).__name__)
