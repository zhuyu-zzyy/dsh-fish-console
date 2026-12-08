"""Consent epochs, current preference heads and encrypted recovery archives."""

from datetime import datetime
from sqlalchemy import DateTime, ForeignKey, JSON, LargeBinary, UniqueConstraint
from sqlalchemy.orm import Mapped, mapped_column
from .chat import Base


class MemoryGrant(Base):
    __tablename__ = "fish_memory_grants"
    id: Mapped[str] = mapped_column(primary_key=True)
    room_id: Mapped[int] = mapped_column(ForeignKey("fish_sessions.room_id"), index=True)
    workspace: Mapped[str]
    principal: Mapped[str]
    role: Mapped[str]
    generation: Mapped[int]
    revision: Mapped[int]
    active: Mapped[bool]
    permissions: Mapped[dict] = mapped_column(JSON)
    since: Mapped[datetime] = mapped_column(DateTime(timezone=True))
    starts: Mapped[dict] = mapped_column(JSON)
    ended: Mapped[datetime | None] = mapped_column(DateTime(timezone=True))


class Preference(Base):
    __tablename__ = "fish_preferences"
    __table_args__ = (UniqueConstraint("scope", "fingerprint"),)
    id: Mapped[str] = mapped_column(primary_key=True)
    scope: Mapped[str] = mapped_column(index=True)
    fingerprint: Mapped[str]
    kind: Mapped[str]
    value: Mapped[str]
    state: Mapped[str]
    version: Mapped[int]
    source: Mapped[dict] = mapped_column(JSON)
    created: Mapped[datetime] = mapped_column(DateTime(timezone=True))
    updated: Mapped[datetime] = mapped_column(DateTime(timezone=True))


class MemoryOrigin(Base):
    """Archive-only authorization evidence."""

    __tablename__ = "fish_memory_origins"
    id: Mapped[str] = mapped_column(primary_key=True)
    document: Mapped[dict] = mapped_column(JSON)


class MemoryEvidence(Base):
    __tablename__ = "fish_memory_evidence"
    run_id: Mapped[int] = mapped_column(ForeignKey("reply_runs.id"), primary_key=True)
    preference_id: Mapped[str] = mapped_column(ForeignKey("fish_preferences.id"))


class MemoryExposure(Base):
    __tablename__ = "fish_memory_exposures"
    run_id: Mapped[int] = mapped_column(ForeignKey("reply_runs.id"), primary_key=True)
    preference_id: Mapped[str] = mapped_column(ForeignKey("fish_preferences.id"), primary_key=True)
    version: Mapped[int]
    grant_revision: Mapped[int]


class MemoryBackup(Base):
    __tablename__ = "fish_memory_backups"
    id: Mapped[str] = mapped_column(primary_key=True)
    created: Mapped[datetime] = mapped_column(DateTime(timezone=True))
    reason: Mapped[str]
    digest: Mapped[str]
    content: Mapped[bytes] = mapped_column(LargeBinary, deferred=True)
    rollback_state: Mapped[dict | None] = mapped_column(JSON(none_as_null=True))


class BackupSchedule(Base):
    __tablename__ = "fish_memory_backup_schedule"
    id: Mapped[int] = mapped_column(primary_key=True, autoincrement=False)
    revision: Mapped[int]
    days: Mapped[int]
    recipient: Mapped[dict | None] = mapped_column(JSON(none_as_null=True))
    due: Mapped[datetime | None] = mapped_column(DateTime(timezone=True))
