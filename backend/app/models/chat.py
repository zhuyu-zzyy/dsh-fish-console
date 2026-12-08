from datetime import datetime

from sqlalchemy import BigInteger, Boolean, DateTime, ForeignKey, Index, Integer, JSON, String, Text, UniqueConstraint, text as sql_text
from sqlalchemy.orm import DeclarativeBase, Mapped, mapped_column


class Base(DeclarativeBase):
    pass


class MonitorSession(Base):
    __tablename__ = "monitor_sessions"
    digest: Mapped[str] = mapped_column(String(64), primary_key=True)
    expires_at: Mapped[datetime] = mapped_column(DateTime(timezone=True))


class Room(Base):
    __tablename__ = "rooms"
    __table_args__ = (UniqueConstraint("channel", "bot_id", "kind", "conversation_key"),)
    id: Mapped[int] = mapped_column(BigInteger, primary_key=True)
    channel: Mapped[str] = mapped_column(String)
    bot_id: Mapped[str] = mapped_column(String)
    kind: Mapped[str] = mapped_column(String)
    conversation_key: Mapped[str] = mapped_column(String)
    direct_peer: Mapped[str | None]
    last_seq: Mapped[int] = mapped_column(BigInteger, default=0)


class Message(Base):
    __tablename__ = "messages"
    __table_args__ = (UniqueConstraint("room_id", "external_id"), UniqueConstraint("room_id", "seq"),
                      Index("ix_messages_room_ref", "room_id", "platform_ref", unique=True,
                            postgresql_where=sql_text("platform_ref IS NOT NULL")))
    id: Mapped[int] = mapped_column(BigInteger, primary_key=True)
    room_id: Mapped[int] = mapped_column(ForeignKey("rooms.id"))
    seq: Mapped[int] = mapped_column(BigInteger)
    external_id: Mapped[str]
    role: Mapped[str]
    sender_id: Mapped[str]
    display_name: Mapped[str]
    text: Mapped[str] = mapped_column(Text)
    mentions: Mapped[list] = mapped_column(JSON)
    reply_to: Mapped[str | None]
    platform_ref: Mapped[str | None]
    quoted_ref: Mapped[str | None]
    quoted_text: Mapped[str | None] = mapped_column(Text)
    input_hash: Mapped[str | None]
    sent_at: Mapped[datetime] = mapped_column(DateTime(timezone=True))
    received_at: Mapped[datetime] = mapped_column(DateTime(timezone=True))


class ReplyRun(Base):
    __tablename__ = "reply_runs"
    __table_args__ = (Index("ix_runs_room_order", "room_id", "id"), Index("ix_runs_work", "status", "available_at", "id"))
    id: Mapped[int] = mapped_column(BigInteger, primary_key=True)
    room_id: Mapped[int] = mapped_column(ForeignKey("rooms.id"))
    trigger_id: Mapped[int] = mapped_column(ForeignKey("messages.id"), unique=True)
    status: Mapped[str]
    reason: Mapped[str]
    attempts: Mapped[int] = mapped_column(Integer, default=0)
    available_at: Mapped[datetime] = mapped_column(DateTime(timezone=True))
    lease: Mapped[str | None]
    model: Mapped[str | None]
    provider_id: Mapped[str | None]
    usage: Mapped[dict | None] = mapped_column(JSON(none_as_null=True))
    context_trace: Mapped[dict | None] = mapped_column(JSON(none_as_null=True))
    first_text_ms: Mapped[int | None]
    elapsed_ms: Mapped[int | None]
    error: Mapped[str | None]


class Outbox(Base):
    __tablename__ = "outbox"
    run_id: Mapped[int] = mapped_column(ForeignKey("reply_runs.id"), primary_key=True)
    text: Mapped[str] = mapped_column(Text)
    delivered_message_id: Mapped[int | None] = mapped_column(ForeignKey("messages.id"), unique=True)
    attempts: Mapped[int] = mapped_column(default=0, server_default="0")
    trace_id: Mapped[str | None]
    http_status: Mapped[int | None]
    platform_code: Mapped[str | None]


class QQConnection(Base):
    __tablename__ = "qq_connections"
    app_id: Mapped[str] = mapped_column(primary_key=True)
    state: Mapped[str]
    session_id: Mapped[str | None]
    self_id: Mapped[str | None]
    sequence: Mapped[int | None] = mapped_column(BigInteger)
    updated_at: Mapped[datetime] = mapped_column(DateTime(timezone=True))
    last_event: Mapped[str | None]
    last_event_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True))
    last_error: Mapped[str | None]


class ContextRecord(Base):
    """Versioned, explicitly scoped material for providers, including withdrawal."""
    __tablename__ = "context_records"
    __table_args__ = (UniqueConstraint("room_id", "kind", "key", "revision"),)
    id: Mapped[int] = mapped_column(BigInteger, primary_key=True)
    room_id: Mapped[int] = mapped_column(ForeignKey("rooms.id"))
    kind: Mapped[str]
    key: Mapped[str]
    owner: Mapped[str | None]
    revision: Mapped[int]
    active: Mapped[bool] = mapped_column(Boolean)
    text: Mapped[str] = mapped_column(Text)
    source_seq: Mapped[int] = mapped_column(BigInteger)
    trigger_id: Mapped[int | None] = mapped_column(ForeignKey("messages.id"))


class StreamCursor(Base):
    __tablename__ = "stream_cursor"
    id: Mapped[int] = mapped_column(Integer, primary_key=True, autoincrement=False)
    value: Mapped[int] = mapped_column(BigInteger)


class RunEvent(Base):
    __tablename__ = "run_events"
    __table_args__ = (Index("ix_run_events_run", "run_id", "id"),)
    id: Mapped[int] = mapped_column(BigInteger, primary_key=True, autoincrement=False)
    run_id: Mapped[int] = mapped_column(ForeignKey("reply_runs.id"))
    room_id: Mapped[int] = mapped_column(ForeignKey("rooms.id"))
    status: Mapped[str]
    at: Mapped[datetime] = mapped_column(DateTime(timezone=True))
