from datetime import datetime

from sqlalchemy import BigInteger, DateTime, ForeignKey, Index, JSON
from sqlalchemy.orm import Mapped, mapped_column

from .chat import Base


class EmotionPolicy(Base):
    __tablename__ = "fish_emotion_policy"
    id: Mapped[int] = mapped_column(primary_key=True, autoincrement=False)
    revision: Mapped[int]
    enabled: Mapped[bool]
    changed_at: Mapped[datetime] = mapped_column(DateTime(timezone=True))


class ScopeControl(Base):
    __tablename__ = "fish_emotion_scope_controls"
    state_id: Mapped[int] = mapped_column(ForeignKey("fish_emotion_states.id"), primary_key=True)
    revision: Mapped[int]
    share_summary: Mapped[bool]
    expression: Mapped[str | None]
    expires_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True))


class EmotionCheckpoint(Base):
    __tablename__ = "fish_emotion_checkpoints"
    __table_args__ = (Index("ix_fish_emotion_checkpoint_time", "state_id", "at", "id"),)
    id: Mapped[int] = mapped_column(BigInteger, primary_key=True)
    state_id: Mapped[int] = mapped_column(ForeignKey("fish_emotion_states.id"))
    at: Mapped[datetime] = mapped_column(DateTime(timezone=True))
    anchor: Mapped[dict] = mapped_column(JSON)
    traits: Mapped[dict] = mapped_column(JSON)
    paused: Mapped[bool]
    kind: Mapped[str]


class EmotionAudit(Base):
    __tablename__ = "fish_emotion_console_audit"
    id: Mapped[int] = mapped_column(BigInteger, primary_key=True)
    role_id: Mapped[str] = mapped_column(ForeignKey("fish_roles.id"))
    state_id: Mapped[int | None] = mapped_column(ForeignKey("fish_emotion_states.id"))
    at: Mapped[datetime] = mapped_column(DateTime(timezone=True))
    action: Mapped[str]
    actor: Mapped[str]
    change: Mapped[dict] = mapped_column(JSON)
