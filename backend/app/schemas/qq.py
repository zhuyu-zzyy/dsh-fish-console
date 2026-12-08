from dataclasses import dataclass
from typing import Annotated

from pydantic import StringConstraints

from app.enums.chat import RoomKind
from app.schemas.chat import InboundMessage


QQIdentifier = Annotated[str, StringConstraints(min_length=1, max_length=1024, pattern=r"^[^\x00-\x1f\x7f]+$")]


class QQMessage(InboundMessage):
    message_id: QQIdentifier
    c2c_user_openid: QQIdentifier | None = None
    platform_ref: QQIdentifier | None = None
    quoted_ref: QQIdentifier | None = None
    quoted_text: str | None = None


@dataclass(frozen=True)
class Delivery:
    run_id: int
    lease: str
    app_id: str
    kind: RoomKind
    target: str
    trigger: str
    reference: str | None
    text: str


@dataclass(frozen=True)
class PlatformReceipt:
    id: str
    reference: str | None
    trace_id: str | None
    http_status: int
