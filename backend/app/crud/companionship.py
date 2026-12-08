from datetime import timedelta
from uuid import uuid4
from zoneinfo import ZoneInfo
from sqlalchemy import func, select
from app.models.chat import Message, Room
from app.models.companionship import CompanionPolicy, CompanionTask
from app.models.identity import Agent, AgentSession, Principal, Role, RoleVersion, RunIdentity, Workspace
from app.schemas.companionship import CompanionOptions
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
        audit = db.get(RunIdentity, job.run_id)
        if not audit or (audit.role_id, audit.role_version) != (role.id, role.revision):
            return "role_changed"
    if job.kind != "trial" and (
        not p.enabled
        or job.target != p.target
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


def limits(db, job, opts, when):
    others = select(CompanionTask).where(CompanionTask.owner == job.owner, CompanionTask.id != job.id)
    if db.scalar(others.where(CompanionTask.state.in_(BUSY)).limit(1)):
        return "waiting_for_reply"
    sent = db.scalars(
        others.where(
            CompanionTask.dispatched.is_not(None),
            CompanionTask.dispatched >= when - timedelta(days=8),
        )
    ).all()
    if any(
        s.target == job.target and s.dispatched > when - timedelta(minutes=opts.cooldown) for s in sent
    ):
        return "cooldown"
    zone = ZoneInfo(opts.timezone)
    if (
        sum(s.dispatched.astimezone(zone).date() == when.astimezone(zone).date() for s in sent)
        >= opts.per_day
    ):
        return "daily_limit"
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


def latest_activity(db, room_id):
    return db.scalar(
        select(func.max(Message.received_at)).where(Message.room_id == room_id, Message.role == "user")
    )
