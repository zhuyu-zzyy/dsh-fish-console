from datetime import timedelta
from sqlalchemy import delete, select
from app.models.routing import OwnerQuietPeriod, RoutingDecision
from app.domain.companion_routing import POLICY_VERSION
from app.models.chat import QQConnection, ReplyRun
from app.models.identity import RunIdentity
from app.utils.clock import now


def quiet_until(db, owner, generation):
    row = db.get(OwnerQuietPeriod, (owner, generation)) if owner else None
    return row.until if row else None


def mark_busy(db, owner, generation, spoken, minutes):
    # Caller holds the same policy row as the scheduler. Replays cannot extend from arrival time.
    until = spoken + timedelta(minutes=minutes)
    if until <= now():
        return
    row = db.get(OwnerQuietPeriod, (owner, generation))
    if row is None:
        db.add(OwnerQuietPeriod(owner=owner, generation=generation, until=until))
    elif until > row.until:
        row.until = until


def qq_state(db, app_id, instant, started):
    if not app_id:
        return "offline"
    row = db.get(QQConnection, app_id)
    if not row or row.updated_at < started or not timedelta(0) <= instant - row.updated_at <= timedelta(seconds=100):
        return "unknown"
    return "ready" if row.state == "ready" else "offline"


def owner_reasoning(db, job, instant):
    return db.scalar(select(ReplyRun.id).join(RunIdentity, RunIdentity.run_id == ReplyRun.id)
        .where(ReplyRun.room_id == job.room_id, ReplyRun.status.in_(("generating", "sending")),
               ReplyRun.available_at > instant, RunIdentity.official_direct.is_(True),
               RunIdentity.owner_match.is_(True), RunIdentity.owner_generation == job.generation,
               RunIdentity.principal_id == job.owner).limit(1)) is not None


def journal(db, phase, revision, decision, *, task=None, conditions=None, flags=None):
    # Serialize inserts with the scheduler's policy lock. Keep a bounded transition history,
    # including at most one repeated reason per continuous state (never append per poll).
    last = db.scalar(select(RoutingDecision).where(RoutingDecision.phase == phase,
        RoutingDecision.task_id == task).order_by(RoutingDecision.id.desc()).limit(1))
    snapshot = conditions.model_dump() if conditions else (flags or {})
    if last and (last.revision, last.reason, last.channel, last.summary) == (
            revision, decision.reason, decision.channel, snapshot):
        return
    db.add(RoutingDecision(recorded=now(), phase=phase, revision=revision, policy=POLICY_VERSION,
                           channel=decision.channel, reason=decision.reason, summary=snapshot, task_id=task))
    db.flush()
    boundary = db.scalar(select(RoutingDecision.id).order_by(RoutingDecision.id.desc()).offset(255).limit(1))
    if boundary:
        db.execute(delete(RoutingDecision).where(RoutingDecision.id < boundary))


def history(db):
    rows = db.scalars(select(RoutingDecision).order_by(RoutingDecision.id.desc()).limit(80))
    return [{key:getattr(row, key) for key in
             ("recorded", "phase", "revision", "policy", "channel", "reason", "task_id", "summary")} for row in rows]

