from datetime import datetime

from sqlalchemy import BigInteger, DateTime, ForeignKey, ForeignKeyConstraint, JSON, UniqueConstraint
from sqlalchemy.orm import Mapped, mapped_column
from .chat import Base


class ExternalGrant(Base):
    __tablename__ = "fish_external_grants"
    name: Mapped[str] = mapped_column(primary_key=True)
    enabled: Mapped[bool]
    revision: Mapped[int]


class Delegation(Base):
    __tablename__ = "fish_delegations"
    __table_args__ = (
        ForeignKeyConstraint(
            ["run_id", "call_id"], ["fish_tool_executions.run_id", "fish_tool_executions.call_id"]
        ),
        UniqueConstraint("run_id", "call_id"),
    )
    id: Mapped[str] = mapped_column(primary_key=True)
    run_id: Mapped[int] = mapped_column(BigInteger)
    call_id: Mapped[str]
    tool: Mapped[str] = mapped_column(ForeignKey("fish_external_grants.name"))
    grant_revision: Mapped[int]
    principal_id: Mapped[str] = mapped_column(ForeignKey("fish_principals.id"))
    room_id: Mapped[int] = mapped_column(ForeignKey("rooms.id"))
    audience: Mapped[str]
    state: Mapped[str]
    external_id: Mapped[str | None]
    error: Mapped[str | None]
    cancel_result: Mapped[str | None]
    result: Mapped[dict | None] = mapped_column(JSON(none_as_null=True))
    started_at: Mapped[datetime] = mapped_column(DateTime(timezone=True))
    updated_at: Mapped[datetime] = mapped_column(DateTime(timezone=True))
