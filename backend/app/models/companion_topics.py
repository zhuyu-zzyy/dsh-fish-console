"""Owner-channel consent and links to canonical chat records. No message bodies live here."""
from datetime import datetime

from sqlalchemy import BigInteger, DateTime, ForeignKey
from sqlalchemy.orm import Mapped, mapped_column

from .chat import Base


class OwnerConversation(Base):
    __tablename__ = "fish_owner_conversations"
    id: Mapped[str] = mapped_column(primary_key=True)
    scope: Mapped[str]
    owner: Mapped[str] = mapped_column(ForeignKey("fish_principals.id"))
    generation: Mapped[int]
    home_room: Mapped[int] = mapped_column(BigInteger, ForeignKey("rooms.id"))
    qq_room: Mapped[int] = mapped_column(BigInteger, ForeignKey("rooms.id"))
    enabled: Mapped[bool]
    revision: Mapped[int]
    since: Mapped[datetime] = mapped_column(DateTime(timezone=True))


class CompanionTopic(Base):
    __tablename__ = "fish_companion_topics"
    id: Mapped[str] = mapped_column(primary_key=True)
    conversation: Mapped[str] = mapped_column(ForeignKey("fish_owner_conversations.id"), index=True)
    revision: Mapped[int]
    origin: Mapped[str]
    created: Mapped[datetime] = mapped_column(DateTime(timezone=True))
    task_id: Mapped[str | None] = mapped_column(ForeignKey("fish_companion_tasks.id"), unique=True)
    question_id: Mapped[int | None] = mapped_column(BigInteger, ForeignKey("messages.id"), unique=True)


class TopicTurn(Base):
    __tablename__ = "fish_companion_topic_turns"
    run_id: Mapped[int] = mapped_column(BigInteger, ForeignKey("reply_runs.id"), primary_key=True)
    topic_id: Mapped[str] = mapped_column(ForeignKey("fish_companion_topics.id"), index=True)
    channel: Mapped[str]
    method: Mapped[str]

