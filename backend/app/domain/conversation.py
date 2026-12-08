from app.enums.chat import RoomKind
from app.schemas.chat import InboundMessage


class MessageConflict(ValueError):
    pass


def reply_decision(event: InboundMessage, quoted_role: str | None) -> tuple[bool, str]:
    if event.sender_id == event.bot_id:
        return False, "self_echo"
    if event.kind == RoomKind.DIRECT:
        return True, "direct_message"
    if quoted_role == "assistant":
        return True, "reply_to_companion"
    if event.bot_id in event.mentions:
        return True, "mentioned"
    return False, "group_observed"
