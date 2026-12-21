"""State transitions and a durable single-attempt reservation for proactive delivery."""

from datetime import timedelta
import json
import logging
from sqlalchemy import case, func, or_, select
from app.crud import companionship as tasks, companion_routing as routing_records, identity, memory, runtime, timeline
from app.domain.companion_routing import Decision
from app.service.companion_routing import CompanionRouting
from app.crud.companionship import set_state
from app.models.chat import Outbox, ReplyRun, Room
from app.models.companionship import CompanionTask, PerceptionPolicy
from app.models.memory import MemoryExposure
from app.models.identity import Workspace
from app.schemas.companionship import DEFAULT_WAIT_MINUTES, CompanionOptions
from app.schemas.runtime import TaskRequest
from app.service.companion_intake import LABELS
from app.stores.qq import QQError
from app.utils.clock import now


class CompanionError(ValueError):
    pass


def view(t, facts):
    data = {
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
    data.update(delivery_status=tasks.delivery_status(t), interaction_status=tasks.interaction_status(t, facts),
                expires_at=tasks.expires_at(t, facts), message_id=facts.get("message_id"),
                reply_message_id=facts.get("reply_message_id"), reply_channel=facts.get("reply_channel"))
    return data


class CompanionScheduler:
    def __init__(self, sessions, chat, qq, window, app_id):
        self.sessions, self.chat, self.qq, self.window, self.app_id = sessions, chat, qq, window, app_id
        self.routing = CompanionRouting(window, app_id)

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
            room = memory.owner_target(db, agent, self.app_id)
            owned = select(CompanionTask).where(CompanionTask.owner == agent.owner_id,
                CompanionTask.generation == agent.owner_generation, CompanionTask.room_id == room)
            # The settings administrator retains the existing audit history across binding changes.
            latest = db.scalars(select(CompanionTask).order_by(CompanionTask.created.desc(), CompanionTask.id).limit(80)).all()
            current = db.scalar(owned.where(CompanionTask.state.in_(tasks.ACTIVE + ("unknown",)))
                .order_by(case((CompanionTask.state == "pending", 1), else_=0), CompanionTask.due, CompanionTask.id).limit(1))
            outcome = db.scalar(owned.where(CompanionTask.target == "qq", CompanionTask.dispatched.is_not(None))
                .order_by(CompanionTask.dispatched.desc(), CompanionTask.id).limit(1))
            facts = tasks.interaction_evidence(db, {t.run_id for t in [*latest, current, outcome] if t and t.run_id})
            return {
                "revision": row.revision,
                "options": CompanionOptions.model_validate(row.options),
                "owner_room": room,
                "qq_capability": (outcome.receipt if outcome else None) or {"result": "unverified"},
                "current_task": view(current, facts.get(current.run_id, {})) if current else None,
                "last_qq_delivery": view(outcome, facts.get(outcome.run_id, {})) if outcome else None,
                "tasks": [view(t, facts.get(t.run_id, {})) for t in latest],
            }

    def decisions(self):
        with self.sessions() as db:
            agent = identity.agent(db)
            return {"items": routing_records.history(db),
                    "busy_until": routing_records.quiet_until(db, agent.owner_id, agent.owner_generation)}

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
            previous = CompanionOptions.model_validate(row.options)
            if previous == edit.options and (row.owner, row.generation) == (agent.owner_id, agent.owner_generation):
                return {"revision": row.revision}
            row.revision += 1
            saved_options = edit.options.model_dump()
            for name in ("recent_minutes", "busy_minutes", "do_not_disturb", "smart_qq", "mac_activity"):
                if saved_options[name] == CompanionOptions.model_fields[name].default:
                    saved_options.pop(name)
            if edit.options.wait_minutes == DEFAULT_WAIT_MINUTES:
                saved_options.pop("wait_minutes")  # The previous release can read the default configuration.
            row.options, row.owner, row.generation, row.changed = (
                saved_options,
                agent.owner_id,
                agent.owner_generation,
                now(),
            )
            for job in db.scalars(select(CompanionTask).where(CompanionTask.state.in_(tasks.ACTIVE))):
                if (previous.enabled == edit.options.enabled
                        and previous.target == edit.options.target and job.topic in edit.options.topics
                        and (job.kind != "idle" or (edit.options.idle and
                             (job.state == "waiting" or previous.idle_minutes == edit.options.idle_minutes)))
                        and (job.owner, job.generation, job.role) == (agent.owner_id, agent.owner_generation, agent.role_id)):
                    # Pending work will recheck hours and limits. A delivered task keeps its original deadline.
                    job.policy_revision = row.revision
                    continue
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
                facts = tasks.interaction_evidence(db, [existing.run_id]) if existing.run_id else {}
                return view(existing, facts.get(existing.run_id, {}))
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
            return view(t, {})

    def finish(self, key, operation):
        with self.sessions.begin() as db:
            agent = identity.agent(db)
            tasks.policy(db, True)
            t = db.get(CompanionTask, key, with_for_update=True)
            if not t or (t.owner, t.generation, t.room_id) != (
                agent.owner_id, agent.owner_generation, memory.owner_target(db, agent, self.app_id)
            ):
                raise CompanionError("任务不存在")
            if t.state == "waiting":
                tasks.expire_if_due(db, t, now())
            if operation == "end-wait" and t.state in ("waiting", "unknown"):
                set_state(db, t, "closed")
            elif operation == "cancel" and t.state in ("pending", "reasoning", "pet_pending"):
                set_state(db, t, "cancelled")
            elif t.state not in ("cancelled", "closed", "answered", "expired"):
                raise CompanionError("当前状态无法执行该操作")
            facts = tasks.interaction_evidence(db, [t.run_id]) if t.run_id else {}
            return view(t, facts.get(t.run_id, {}))

    def idle(self, db, p, agent, opts, when):
        def skipped(reason, task=None):
            routing_records.journal(db, "idle", p.revision, Decision(reason=reason), task=task,
                flags={"strategy": opts.target, "enabled": opts.enabled, "idle": opts.idle, "limit": reason})
        if not (
            opts.enabled
            and opts.idle
            and p.owner == agent.owner_id
            and p.generation == agent.owner_generation
        ):
            skipped("disabled" if not (opts.enabled and opts.idle) else "authorization_changed")
            return
        room = memory.owner_target(db, agent, self.app_id)
        if not room:
            skipped("authorization_changed")
            return
        owned = select(CompanionTask.id).where(CompanionTask.owner == agent.owner_id,
            CompanionTask.generation == agent.owner_generation, CompanionTask.room_id == room)
        active = db.scalar(owned.where(CompanionTask.state.in_(tasks.ACTIVE + ("unknown",))).limit(1))
        if active:
            job = db.get_one(CompanionTask, active)
            reason = {"unknown": "delivery_unknown", "waiting": "waiting_for_reply"}.get(job.state, "task_active")
            skipped(reason, active)
            return
        recent = tasks.latest_activity(db, agent, room)
        if recent is None:
            skipped("no_owner_speech")
            return
        due = recent.activity_at + timedelta(minutes=opts.idle_minutes)
        if not due <= when < due + timedelta(minutes=10):
            skipped("idle_not_due" if when < due else "idle_window_elapsed")
            return
        source = f"idle:owner:{agent.owner_generation}:{room}:{recent.id}"
        previous = db.scalar(owned.where(CompanionTask.kind == "idle", or_(
            CompanionTask.source_key == source,
            (~CompanionTask.source_key.startswith("idle:owner:")) & (CompanionTask.created >= recent.activity_at)
        )).limit(1))
        if previous:
            return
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
            source=source,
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
                        routing_records.journal(db, "receipt", p.revision, Decision(reason="delivery_unknown"), task=t.id)
                        set_state(db, t, "unknown", "delivery_outcome_unknown")
                    continue
                denied = tasks.allowed(db, t, p, instant)
                if t.state == "waiting" and denied in (None, "quiet_hours"):
                    tasks.expire_if_due(db, t, instant)
                    continue
                if denied:
                    routing_records.journal(db, "authorization", p.revision, Decision(reason=denied), task=t.id,
                        flags={"strategy": opts.target, "limit": denied})
                    set_state(db, t, "cancelled", denied)
                    continue
                if t.state == "pet_pending":
                    status = self.window.status()
                    if status.get("metrics", {}).get("last_run") == t.run_id:
                        t.receipt = {"result": "captioned"}
                        routing_records.journal(db, "receipt", p.revision, Decision(channel="pet", reason="captioned"), task=t.id)
                        tasks.begin_wait(db, t, opts, db.get_one(Outbox, t.run_id).delivered_message_id)
                    elif instant - t.dispatched > timedelta(seconds=12):
                        routing_records.journal(db, "receipt", p.revision, Decision(reason="delivery_unknown"), task=t.id)
                        set_state(db, t, "unknown", "pet_ack_missing")
                    continue
                if t.state == "pending":
                    if instant - t.due > timedelta(minutes=10):
                        routing_records.journal(db, "generation", p.revision, Decision(reason="expired"), task=t.id)
                        set_state(db, t, "skipped", "expired")
                        continue
                    decision, snapshot = self.routing.evaluate(db, t, p, instant, pinned=False)
                    routing_records.journal(db, "generation", p.revision, decision, task=t.id, conditions=snapshot)
                    if not decision.channel:
                        if (t.kind == "appointment" and decision.reason in {"waiting_for_reply", "cooldown", "daily_limit"}
                                and instant < t.due + timedelta(minutes=10)):
                            continue
                        set_state(db, t, "skipped", decision.reason)
                        continue
                    t.target = decision.channel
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
                    reason = run.error if run.error in {"owner_active", "owner_busy", "mac_locked", "mac_sleeping",
                        "desktop_chat_open", "channel_changed", "qq_unknown", "qq_offline", "activity_unknown",
                        "machine_unknown", "desktop_unknown", "do_not_disturb", "cooldown", "daily_limit",
                        "qq_not_authorized", "waiting_for_reply", "quiet_hours"} else "inference_failed"
                    routing_records.journal(db, "generation_result", p.revision, Decision(reason=reason), task=t.id)
                    set_state(db, t, "failed" if reason == "inference_failed" else "skipped", reason)
                    continue
                output = db.get_one(Outbox, t.run_id).text.strip()
                if not output or output.upper().strip("。.!") == "SKIP":
                    routing_records.journal(db, "generation_result", p.revision, Decision(reason="agent_declined"), task=t.id)
                    set_state(db, t, "skipped", "agent_declined")
                    continue
                if len(output) > 500:
                    routing_records.journal(db, "generation_result", p.revision, Decision(reason="output_too_long"), task=t.id)
                    set_state(db, t, "failed", "output_too_long")
                    continue
                decision, snapshot = self.routing.evaluate(db, t, p, now(), pinned=True)
                routing_records.journal(db, "before_delivery", p.revision, decision, task=t.id, conditions=snapshot)
                if not decision.channel:
                    set_state(db, t, "skipped", decision.reason)
                    continue
                if t.target == "pet":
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
            result, snapshot = self.routing.evaluate(db, t, p, now(), pinned=True)
            routing_records.journal(db, "qq_send", p.revision, result, task=t.id, conditions=snapshot)
            denied = None if result.channel else result.reason
            if denied or not self.qq or self.qq.app_id != room.bot_id:
                t.receipt = {"result": "not_sent"}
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
                routing_records.journal(db, "receipt", p.revision, Decision(reason="delivery_unknown" if exc.uncertain else "qq_rejected"), task=t.id)
                set_state(db, t, "unknown" if exc.uncertain else "failed", exc.code)
                return
            message = timeline.by_external(db, room.id, answer.id)
            if message is not None:
                t.receipt = {"result": "accepted", "conflicting_outbound_id": answer.id,
                             "trace_id": answer.trace_id, "http_status": answer.http_status}
                set_state(db, t, "unknown", "outbound_id_conflict")
                return
            message = timeline.append(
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
            routing_records.journal(db, "receipt", p.revision, Decision(channel="qq", reason="qq_accepted"), task=t.id)
            tasks.begin_wait(db, t, CompanionOptions.model_validate(p.options), message.id)

    def worker(self, stop):
        while not stop.wait(1):
            try:
                self.tick()
            except Exception as error:
                logging.getLogger(__name__).error("Companion tick failed (%s)", type(error).__name__)
