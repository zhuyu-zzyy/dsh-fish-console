from datetime import datetime
from uuid import UUID

from sqlalchemy import BigInteger, CheckConstraint, DateTime, Float, ForeignKey, JSON, UniqueConstraint, Uuid
from sqlalchemy.orm import Mapped, mapped_column

from .chat import Base


class EmotionProfile(Base):
    __tablename__ = "fish_emotion_profiles"
    role_id: Mapped[str] = mapped_column(ForeignKey("fish_roles.id"), primary_key=True)
    revision: Mapped[int]
    traits: Mapped[dict] = mapped_column(JSON)


class EmotionState(Base):
    __tablename__ = "fish_emotion_states"
    __table_args__ = (UniqueConstraint("agent_id", "role_id", "workspace_id", "room_id",
                                       "audience", "owner_generation", name="uq_fish_emotion_scope"),)
    id: Mapped[int] = mapped_column(BigInteger, primary_key=True)
    agent_id: Mapped[str] = mapped_column(ForeignKey("fish_agents.id"))
    role_id: Mapped[str] = mapped_column(ForeignKey("fish_emotion_profiles.role_id"))
    workspace_id: Mapped[str] = mapped_column(ForeignKey("fish_workspaces.id"))
    room_id: Mapped[int] = mapped_column(ForeignKey("fish_sessions.room_id"))
    audience: Mapped[str]
    owner_generation: Mapped[int]
    revision: Mapped[int]
    anchor: Mapped[dict] = mapped_column(JSON)


class EmotionLog(Base):
    __tablename__ = "fish_emotion_events"
    __table_args__ = (UniqueConstraint("state_id", "revision", name="uq_fish_emotion_event_revision"),
                      CheckConstraint("intensity BETWEEN 0 AND 1", name="ck_fish_emotion_intensity"))
    state_id: Mapped[int] = mapped_column(ForeignKey("fish_emotion_states.id"), primary_key=True)
    event_id: Mapped[UUID] = mapped_column(Uuid, primary_key=True)
    kind: Mapped[str]
    intensity: Mapped[float] = mapped_column(Float)
    occurred_at: Mapped[datetime] = mapped_column(DateTime(timezone=True))
    applied_at: Mapped[datetime] = mapped_column(DateTime(timezone=True))
    revision: Mapped[int]
    profile_revision: Mapped[int]
    outcome: Mapped[dict] = mapped_column(JSON)
