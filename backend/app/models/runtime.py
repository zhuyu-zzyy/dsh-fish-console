from datetime import datetime

from sqlalchemy import BigInteger, DateTime, ForeignKey, ForeignKeyConstraint, Index, JSON, UniqueConstraint
from sqlalchemy.orm import Mapped, mapped_column

from .chat import Base


class RuntimeTask(Base):
    __tablename__ = "fish_runtime_tasks"
    run_id: Mapped[int] = mapped_column(ForeignKey("reply_runs.id"), primary_key=True)
    state: Mapped[str]
    required_tool: Mapped[str | None]
    rounds: Mapped[int]
    tool_count: Mapped[int]
    tokens: Mapped[int]
    cancel_requested: Mapped[bool]
    deadline: Mapped[datetime | None] = mapped_column(DateTime(timezone=True))
    error: Mapped[str | None]


class InferenceStep(Base):
    __tablename__ = "fish_inference_steps"
    run_id: Mapped[int] = mapped_column(ForeignKey("fish_runtime_tasks.run_id"), primary_key=True)
    number: Mapped[int] = mapped_column(primary_key=True)
    state: Mapped[str]
    reserved: Mapped[int]
    charged: Mapped[int]
    gateway: Mapped[str]
    error: Mapped[str | None]


class ToolExecution(Base):
    __tablename__ = "fish_tool_executions"
    __table_args__ = (
        ForeignKeyConstraint(["run_id", "round"], ["fish_inference_steps.run_id", "fish_inference_steps.number"]),
        UniqueConstraint("run_id", "round", "position"),
    )
    run_id: Mapped[int] = mapped_column(BigInteger, primary_key=True)
    call_id: Mapped[str] = mapped_column(primary_key=True)
    round: Mapped[int]
    position: Mapped[int]
    name: Mapped[str]
    version: Mapped[str | None]
    arguments: Mapped[str]
    state: Mapped[str]
    attempts: Mapped[int]
    result: Mapped[dict | None] = mapped_column(JSON(none_as_null=True))
    error: Mapped[str | None]


class RuntimeEvent(Base):
    __tablename__ = "fish_runtime_events"
    __table_args__ = (Index("ix_fish_runtime_events_run_id", "run_id", "id"),)
    id: Mapped[int] = mapped_column(BigInteger, primary_key=True, autoincrement=False)
    run_id: Mapped[int] = mapped_column(ForeignKey("reply_runs.id"))
    kind: Mapped[str]
    at: Mapped[datetime] = mapped_column(DateTime(timezone=True))
    details: Mapped[dict] = mapped_column(JSON)


class GatewayProfile(Base):
    __tablename__ = "fish_gateway_profiles"
    key: Mapped[str] = mapped_column(primary_key=True)
    features: Mapped[dict] = mapped_column(JSON)
    evidence: Mapped[dict] = mapped_column(JSON)
