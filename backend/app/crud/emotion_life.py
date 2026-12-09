"""Versioned settings use the existing append-only management audit. No new DDL."""
from datetime import timedelta

from sqlalchemy import func, select

from app.crud import emotion_console as console
from app.models.emotion import EmotionLog
from app.models.emotion_console import EmotionAudit, EmotionCheckpoint
from app.models.memory import MemoryEvidence
from app.schemas.emotion_life import LifeSchedule, SourceOptions


def revisions(db, role, action, stamp=None, until=None):
    stmt = select(EmotionAudit).filter_by(role_id=role, action=action)
    if stamp:
        stmt = stmt.where(EmotionAudit.change["stamp"].as_string() == stamp)
    if until is not None:
        stmt = stmt.where(EmotionAudit.at <= until)
    return stmt.order_by(EmotionAudit.id.desc())


def schedule(db, role, at=None):
    row = db.scalar(revisions(db, role, "life_schedule", until=at).limit(1))
    return (row.change["revision"], LifeSchedule(**row.change["schedule"])) if row else (0, LifeSchedule())


def schedule_history(db, role, end):
    # Include the schedule before the first sample (possibly a paused, older anchor).
    rows = db.scalars(revisions(db, role, "life_schedule", until=end))
    return [(row.at, LifeSchedule(**row.change["schedule"])) for row in rows]


def sources(db, scope):
    row = db.scalar(revisions(db, scope.role_id, "life_sources", console.stamp(scope)).limit(1))
    if row:
        return row.change["revision"], SourceOptions(**row.change["options"]), row.at
    return 0, SourceOptions(), None


def recent(db, state_id, at, *, window_seconds, limit):
    reset = select(EmotionCheckpoint.at).filter_by(state_id=state_id, kind="reset").order_by(
        EmotionCheckpoint.id.desc()).limit(1).scalar_subquery()
    since = at - timedelta(seconds=window_seconds)
    stmt = select(EmotionLog.kind, EmotionLog.occurred_at).filter_by(state_id=state_id).where(
        EmotionLog.applied_at >= since,
        EmotionLog.occurred_at >= func.greatest(since, reset),
        EmotionLog.occurred_at <= at,
    ).order_by(EmotionLog.occurred_at.desc(), EmotionLog.revision.desc()).limit(limit)
    return db.execute(stmt).all()


def evidence_runs(db, preference_id):
    return db.scalars(select(MemoryEvidence.run_id).filter_by(preference_id=preference_id).order_by(
        MemoryEvidence.run_id.desc()).limit(1))
