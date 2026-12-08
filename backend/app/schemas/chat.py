from datetime import datetime
from typing import Annotated, Literal

from pydantic import AwareDatetime, BaseModel, ConfigDict, Field, StringConstraints, field_validator

from app.enums.chat import RoomKind, RunStatus


Identifier = Annotated[str, StringConstraints(strip_whitespace=True, min_length=1, max_length=160, pattern=r"^[^\x00-\x1f\x7f]+$")]


class InboundMessage(BaseModel):
    model_config = ConfigDict(extra="forbid")
    bot_id: Identifier
    kind: RoomKind
    conversation_key: Identifier
    message_id: Identifier
    sender_id: Identifier
    display_name: Identifier
    text: Annotated[str, StringConstraints(strip_whitespace=True, min_length=1, max_length=16000)]
    mentions: list[Identifier] = Field(default_factory=list, max_length=64)
    reply_to: Identifier | None = None
    sent_at: AwareDatetime | None = None

    @field_validator("text")
    @classmethod
    def database_text(cls, value: str):
        if "\x00" in value:
            raise ValueError("Message text contains NUL")
        return value


class Receipt(BaseModel):
    conversation_id: int
    message_id: int
    run_id: int
    status: RunStatus
    duplicate: bool = False


class RoomView(BaseModel):
    id: int
    channel: str
    bot_id: str
    kind: RoomKind
    conversation_key: str
    last_seq: int


class MessageView(BaseModel):
    id: int
    seq: int
    external_id: str
    role: Literal["user", "assistant"]
    sender_id: str
    display_name: str
    text: str
    mentions: list[str]
    reply_to: str | None
    platform_ref: str | None = None
    quoted_ref: str | None = None
    quoted_text: str | None = None
    sent_at: datetime
    run_id: int
    status: RunStatus
    content_hidden: bool = False


class RunView(BaseModel):
    id: int
    conversation_id: int
    trigger_id: int
    status: RunStatus
    reason: str
    attempts: int
    channel: Literal["simulator", "qq", "companion"] = "simulator"
    delivery: dict | None = None
    model: str | None
    provider_id: str | None
    usage: dict | None
    context_trace: dict | None
    identity: dict | None = None
    first_text_ms: int | None
    elapsed_ms: int | None
    error: str | None
    transitions: list[dict]
