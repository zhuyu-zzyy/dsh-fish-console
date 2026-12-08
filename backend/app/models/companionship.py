from datetime import datetime
from sqlalchemy import DateTime, ForeignKey, JSON
from sqlalchemy.orm import Mapped, mapped_column
from .chat import Base


class CompanionPolicy(Base):
    __tablename__ = "fish_companion_policy"
    id: Mapped[int] = mapped_column(primary_key=True, autoincrement=False)
    revision: Mapped[int]
    options: Mapped[dict] = mapped_column(JSON)
    owner: Mapped[str | None]
    generation: Mapped[int | None]
    changed: Mapped[datetime] = mapped_column(DateTime(timezone=True))


class CompanionTask(Base):
    __tablename__ = "fish_companion_tasks"
    id: Mapped[str] = mapped_column(primary_key=True)
    source_key: Mapped[str] = mapped_column(unique=True)
    kind: Mapped[str]
    target: Mapped[str]
    room_id: Mapped[int] = mapped_column(ForeignKey("rooms.id"))
    owner: Mapped[str]
    generation: Mapped[int]
    role: Mapped[str]
    policy_revision: Mapped[int]
    topic: Mapped[str]
    note: Mapped[str]
    state: Mapped[str] = mapped_column(index=True)
    due: Mapped[datetime] = mapped_column(DateTime(timezone=True), index=True)
    created: Mapped[datetime] = mapped_column(DateTime(timezone=True))
    dispatched: Mapped[datetime | None] = mapped_column(DateTime(timezone=True))
    run_id: Mapped[int | None] = mapped_column(ForeignKey("reply_runs.id"), unique=True)
    receipt: Mapped[dict | None] = mapped_column(JSON(none_as_null=True))
    error: Mapped[str | None]


class PerceptionPolicy(Base):
    __tablename__ = "fish_perception_policy"
    id: Mapped[int] = mapped_column(primary_key=True, autoincrement=False)
    revision: Mapped[int]
    options: Mapped[dict] = mapped_column(JSON)
    owner: Mapped[str | None]
    generation: Mapped[int | None]
