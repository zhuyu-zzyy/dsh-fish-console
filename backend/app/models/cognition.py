"""Purpose-specific consent and provenance of derived replies. Raw conversation stays in its source room."""
from datetime import datetime
from sqlalchemy import DateTime, ForeignKey, JSON
from sqlalchemy.orm import Mapped, mapped_column
from .chat import Base


class CognitionConsent(Base):
    __tablename__ = "fish_cognition_consents"
    conversation: Mapped[str] = mapped_column(primary_key=True)
    target: Mapped[str] = mapped_column(primary_key=True)
    scope: Mapped[str]
    revision: Mapped[int]
    topic_epoch: Mapped[int]
    topic_id: Mapped[str | None]
    since: Mapped[datetime] = mapped_column(DateTime(timezone=True))
    memory_scope: Mapped[str | None]
    memory_epoch: Mapped[int]
    memories: Mapped[dict] = mapped_column(JSON)
    mood: Mapped[bool]


class CognitionUse(Base):
    __tablename__ = "fish_cognition_uses"
    run_id: Mapped[int] = mapped_column(ForeignKey("reply_runs.id"), primary_key=True)
    conversation: Mapped[str]
    target: Mapped[str]
    revision: Mapped[int]
    memories: Mapped[dict] = mapped_column(JSON)
    context_id: Mapped[int | None] = mapped_column(ForeignKey("messages.id"))
    feeling: Mapped[dict] = mapped_column(JSON)
