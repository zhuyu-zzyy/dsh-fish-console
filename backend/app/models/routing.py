from datetime import datetime
from sqlalchemy import BigInteger, DateTime, JSON
from sqlalchemy.orm import Mapped, mapped_column
from .chat import Base


class OwnerQuietPeriod(Base):
    __tablename__ = "fish_owner_quiet_periods"
    owner: Mapped[str] = mapped_column(primary_key=True)
    generation: Mapped[int] = mapped_column(primary_key=True)
    until: Mapped[datetime] = mapped_column(DateTime(timezone=True))


class RoutingDecision(Base):
    __tablename__ = "fish_routing_decisions"
    id: Mapped[int] = mapped_column(BigInteger, primary_key=True)
    recorded: Mapped[datetime] = mapped_column(DateTime(timezone=True))
    phase: Mapped[str]
    task_id: Mapped[str | None]
    revision: Mapped[int]
    policy: Mapped[str]
    channel: Mapped[str | None]
    reason: Mapped[str]
    summary: Mapped[dict] = mapped_column(JSON)

