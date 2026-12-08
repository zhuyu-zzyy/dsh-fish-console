"""Adapt official QQ dispatch payloads into the internal message contract."""
from datetime import UTC, datetime

from app.enums.chat import RoomKind
from app.schemas.qq import QQMessage


MESSAGE_EVENTS = {"C2C_MESSAGE_CREATE", "GROUP_AT_MESSAGE_CREATE", "GROUP_MESSAGE_CREATE"}


def message(event: str, d: dict, app_id: str, self_id: str | None) -> QQMessage | None:
    if event not in MESSAGE_EVENTS:
        return None
    group = event != "C2C_MESSAGE_CREATE"
    author = d.get("author") or {}
    sender = author.get("member_openid" if group else "user_openid") or author.get("id")
    if not sender:
        raise ValueError("qq_sender_missing")
    if author.get("bot") or sender in (self_id, app_id):
        return None
    mentions = []
    for m in d.get("mentions") or []:
        if not isinstance(m, dict):
            continue
        target = m.get("member_openid") or m.get("id")
        if m.get("is_you") or (target and target in (self_id, app_id)):
            target = app_id
        if target:
            mentions.append(target)
    if event == "GROUP_AT_MESSAGE_CREATE" and app_id not in mentions:
        mentions.append(app_id)

    ext = {}
    for part in (d.get("message_scene") or {}).get("ext") or []:
        if isinstance(part, str):
            key, sep, value = part.partition("=")
            if sep and key in {"msg_idx", "ref_msg_idx"} and value:
                ext[key] = value
    quoted = ext.get("ref_msg_idx") or (d.get("message_reference") or {}).get("message_id")
    elements = d.get("msg_elements") or []
    excerpt = None
    if d.get("message_type") == 103 or quoted:
        for element in elements:
            if not isinstance(element, dict) or not isinstance(element.get("content"), str):
                continue
            if element.get("msg_idx") == quoted or (len(elements) == 1 and not element.get("msg_idx")):
                excerpt = element["content"][:1500].replace("\x00", "")
                break
    content = d.get("content")
    if not isinstance(content, str) or not content.strip():
        return None
    timestamp = d.get("timestamp")
    if isinstance(timestamp, (int, float)):
        timestamp = datetime.fromtimestamp(timestamp, UTC)
    return QQMessage(bot_id=app_id, kind=RoomKind.GROUP if group else RoomKind.DIRECT,
                     conversation_key=d["group_openid"] if group else sender,
                     message_id=d["id"], sender_id=sender, c2c_user_openid=None if group else author.get("user_openid"),
                     display_name=author.get("member_nickname") or author.get("username") or sender,
                     text=content, mentions=mentions, sent_at=timestamp,
                     platform_ref=ext.get("msg_idx"), quoted_ref=quoted, quoted_text=excerpt)
