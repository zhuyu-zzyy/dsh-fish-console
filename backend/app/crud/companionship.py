from datetime import datetime, timedelta
from uuid import uuid4
from zoneinfo import ZoneInfo
from sqlalchemy import and_, func, or_, select
from app.models.chat import Message, Outbox, ReplyRun, Room
from app.models.companionship import CompanionPolicy, CompanionTask
from app.models.runtime import RuntimeEvent
from app.crud import cognition, runtime, companion_topics, companion_routing
from app.domain.companion_routing import Decision
from app.models.identity import Agent, AgentSession, Principal, Role, RoleVersion, RunIdentity, Workspace
from app.schemas.companionship import DEFAULT_WAIT_MINUTES, CompanionOptions
from app.utils.clock import now

ACTIVE = ("pending", "reasoning", "dispatching", "pet_pending", "waiting")
BUSY = ("reasoning", "dispatching", "pet_pending", "waiting", "unknown")


def policy(db, lock=False):
    return db.get_one(CompanionPolicy, 1, with_for_update=True if lock else {"read": True})


def allowed(db, job, policy_row, instant=None):
    when = instant or now()
    agent = db.get_one(Agent, "fish")
    p = CompanionOptions.model_validate(policy_row.options)
    room = db.get_one(Room, job.room_id)
    owner = db.get(Principal, agent.owner_id) if agent.owner_id else None
    role = db.get_one(Role, agent.role_id)
    role_enabled = db.get_one(RoleVersion, (role.id, role.revision)).document["enabled"]
    home = db.get_one(Workspace, agent.home_workspace_id)
    linked = db.get(AgentSession, job.room_id)
    workspace = db.get(Workspace, linked.workspace_id) if linked else None
    if (
        not owner
        or not agent.enabled
        or not role_enabled
        or not home.enabled
        or not linked
        or linked.agent_id != agent.id
        or not workspace
        or not workspace.enabled
        or workspace.channel != room.channel
        or job.owner != agent.owner_id
        or job.role != agent.role_id
        or job.generation != agent.owner_generation
        or job.policy_revision != policy_row.revision
        or room.channel != "qq"
        or room.kind != "direct"
        or room.bot_id != owner.account
        or room.direct_peer != owner.subject
        or room.conversation_key != owner.subject
        or owner.scope != "c2c"
    ):
        return "authorization_changed"
    if job.run_id is not None:
        if not cognition.valid_use(db, job.run_id):
            return "cognition_authorization_changed"
        audit = db.get(RunIdentity, job.run_id)
        if not audit or (audit.role_id, audit.role_version) != (role.id, role.revision):
            return "role_changed"
    if job.kind != "trial" and (
        not p.enabled
        or (p.target != "smart" and job.target != p.target)
        or policy_row.owner != job.owner
        or policy_row.generation != job.generation
    ):
        return "companion_paused"
    if job.topic not in p.topics:
        return "topic_not_allowed"
    wall = when.astimezone(ZoneInfo(p.timezone)).strftime("%H:%M")
    if p.start != p.end and not (
        p.start <= wall < p.end if p.start < p.end else wall >= p.start or wall < p.end
    ):
        return "quiet_hours"
    return None


def rate_status(db, job, opts, when):
    others = select(CompanionTask).where(CompanionTask.owner == job.owner, CompanionTask.generation == job.generation,
                                         CompanionTask.room_id == job.room_id, CompanionTask.id != job.id)
    waiting = db.scalar(others.where(CompanionTask.state.in_(BUSY)).limit(1)) is not None
    sent = db.scalars(
        others.where(
            CompanionTask.dispatched.is_not(None),
            CompanionTask.dispatched >= when - timedelta(days=8),
        )
    ).all()
    zone = ZoneInfo(opts.timezone)
    attempts = [s for s in sent if (s.receipt or {}).get("result") != "not_sent"]
    today = when.astimezone(zone).date()
    count = sum(s.dispatched.astimezone(zone).date() == today for s in attempts)
    cooldown = any(s.dispatched > when - timedelta(minutes=opts.cooldown) for s in attempts)
    return waiting, count, cooldown


def limits(db, job, opts, when):
    waiting, count, cooldown = rate_status(db, job, opts, when)
    if waiting:
        return "waiting_for_reply"
    if count >= opts.per_day:
        return "daily_limit"
    if cooldown:
        return "cooldown"
    return None


def queue(db, policy_row, agent, room_id, *, kind, target, source, topic, due, note=""):
    existing = db.scalar(select(CompanionTask).filter_by(source_key=source))
    if existing:
        return existing
    row = CompanionTask(
        id=uuid4().hex,
        source_key=source,
        kind=kind,
        target=target,
        room_id=room_id,
        owner=agent.owner_id,
        generation=agent.owner_generation,
        role=agent.role_id,
        policy_revision=policy_row.revision,
        topic=topic,
        note=note,
        state="pending",
        due=due,
        created=now(),
    )
    db.add(row)
    db.flush()
    return row


def run_task(db, run_id):
    return db.scalar(select(CompanionTask).filter_by(run_id=run_id))


def check_run(db, run):
    t = run_task(db, run.id)
    if not t or t.state != "reasoning":
        return "companion_cancelled"
    return allowed(db, t, policy(db))


def latest_activity(db, agent, room_id):
    # Share only the time and ID of verified owner speech. Conversation contents stay in their room.
    spoken_at = func.least(Message.sent_at, Message.received_at)
    home = db.get_one(Workspace, agent.home_workspace_id)
    qq_speech = and_(Message.room_id == room_id, RunIdentity.official_direct.is_(True),
                     RunIdentity.owner_match.is_(True), RunIdentity.principal_id == agent.owner_id)
    local_speech = and_(Message.room_id == home.home_room_id, ReplyRun.reason == "desktop_chat",
                        Principal.scope == "desktop-device", Principal.channel == "companion",
                        Principal.subject == f"desktop-owner/{agent.owner_generation}")
    return db.execute(
        select(Message.id, spoken_at.label("activity_at"))
        .join(ReplyRun, ReplyRun.trigger_id == Message.id)
        .join(RunIdentity, RunIdentity.run_id == ReplyRun.id)
        .join(Principal, Principal.id == RunIdentity.principal_id)
        .where(Message.role == "user", ReplyRun.reason != "owner_binding",
               RunIdentity.owner_generation == agent.owner_generation, or_(qq_speech, local_speech))
        .order_by(spoken_at.desc(), Message.id.desc()).limit(1)
    ).one_or_none()


def desktop_question(db, agent, room_id, message_id):
    """Resolve only a question dispatched to this device under the current binding and role."""
    return db.execute(select(CompanionTask, Message).select_from(CompanionTask)
        .join(Outbox, Outbox.run_id == CompanionTask.run_id)
        .join(Message, Message.id == Outbox.delivered_message_id)
        .join(RunIdentity, RunIdentity.run_id == CompanionTask.run_id)
        .where(Message.id == message_id, Message.room_id == room_id, Message.role == "assistant",
               CompanionTask.target == "pet", CompanionTask.dispatched.is_not(None),
               CompanionTask.owner == agent.owner_id, CompanionTask.generation == agent.owner_generation,
               CompanionTask.role == agent.role_id, RunIdentity.role_id == agent.role_id,
               RunIdentity.role_version == db.get_one(Role, agent.role_id).revision,
               CompanionTask.state.in_(("pet_pending", "waiting", "answered")))).one_or_none()


def set_state(db, task, state, error=None, **evidence):
    task.state, task.error = state, error
    if state == "cancelled" and db.info.get("routing_ready", True):
        companion_routing.journal(db, "cancel", task.policy_revision, Decision(reason=error or "manual_cancel"), task=task.id)
    if task.run_id is not None:
        runtime.emit(db, task.run_id, "companion.state", task_id=task.id, state=state,
                     target=task.target, error=error, **evidence)


def begin_wait(db, task, options, message_id):
    companion_topics.register_question(db, task, message_id)
    expires = now() + timedelta(minutes=options.wait_minutes)
    set_state(db, task, "waiting", expires_at=expires.isoformat(), message_id=message_id,
              policy_revision=task.policy_revision)


def delivery_status(task):
    result = (task.receipt or {}).get("result")
    if result == "accepted" and task.target == "qq":
        return "qq_accepted"
    if result in {"captioned", "rejected", "unknown", "not_sent"}:
        return result
    if task.state in {"dispatching", "pet_pending"}:
        return "in_progress"
    return "unknown" if task.dispatched else "not_sent"


def interaction_status(task, facts):
    if task.state == "answered" and not facts.get("reply_message_id"):
        return "legacy_unverified"
    if task.state in {"waiting", "answered", "expired", "closed", "cancelled"}:
        return task.state
    return "not_started"


def interaction_evidence(db, run_ids):
    if not run_ids:
        return {}
    rows = db.execute(
        select(RuntimeEvent.run_id, RuntimeEvent.details)
        .where(RuntimeEvent.run_id.in_(run_ids), RuntimeEvent.kind == "companion.state",
               RuntimeEvent.details["state"].as_string().in_(("waiting", "answered")))
        .order_by(RuntimeEvent.id)
    )
    result = {}
    # Legacy deliveries already have a real message in the QQ room or local outbox.
    deliveries = db.execute(select(CompanionTask.run_id, CompanionTask.target, Message.id, Outbox.delivered_message_id)
        .select_from(CompanionTask)
        .outerjoin(Outbox, Outbox.run_id == CompanionTask.run_id)
        .outerjoin(Message, and_(CompanionTask.target == "qq", Message.room_id == CompanionTask.room_id,
                                  Message.role == "assistant", Message.external_id == CompanionTask.receipt["outbound_id"].as_string()))
        .where(CompanionTask.run_id.in_(run_ids), CompanionTask.receipt["result"].as_string().in_(("accepted", "captioned"))))
    for run_id, target, qq_id, local_id in deliveries:
        result[run_id] = {"message_id": qq_id if target == "qq" else local_id}
    for run_id, details in rows:
        facts = result.setdefault(run_id, {})
        for key in ("expires_at", "message_id", "reply_message_id", "reply_channel"):
            if details.get(key) is not None:
                facts[key] = details[key]
    return result


def expires_at(task, facts):
    if facts.get("expires_at"):
        return datetime.fromisoformat(facts["expires_at"])
    # Old accepted deliveries have a dispatch timestamp but no wait-window event.
    if task.dispatched and (task.state == "waiting" or (task.receipt or {}).get("result") in ("accepted", "captioned")):
        return task.dispatched + timedelta(minutes=DEFAULT_WAIT_MINUTES)
    return None


def expire_if_due(db, task, instant):
    deadline_value = db.scalar(select(RuntimeEvent.details["expires_at"].as_string()).where(
        RuntimeEvent.run_id == task.run_id, RuntimeEvent.kind == "companion.state",
        RuntimeEvent.details["state"].as_string() == "waiting").order_by(RuntimeEvent.id.desc()).limit(1))
    deadline = expires_at(task, {"expires_at": deadline_value})
    if deadline is None or instant < deadline:
        return False
    set_state(db, task, "expired", "reply_timeout")
    return True
