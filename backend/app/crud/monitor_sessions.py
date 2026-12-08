from sqlalchemy import delete, select

from app.models.chat import MonitorSession
from app.utils.clock import now


def create(db, digest, expires_at):
    db.execute(delete(MonitorSession).where(MonitorSession.expires_at <= now()))
    db.add(MonitorSession(digest=digest, expires_at=expires_at))


def active(db, digest):
    return db.scalar(select(MonitorSession.digest).where(
        MonitorSession.digest == digest, MonitorSession.expires_at > now())) is not None


def consume(db, digest):
    deleted = db.scalar(delete(MonitorSession).where(
        MonitorSession.digest == digest, MonitorSession.expires_at > now()
    ).returning(MonitorSession.digest))
    return deleted is not None


def revoke(db, digest):
    db.execute(delete(MonitorSession).where(MonitorSession.digest == digest))
