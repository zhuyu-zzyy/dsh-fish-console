"""Render the selected, versioned companion role for a verified audience."""
import re


def render_role(document, owner):
    name = document["self_name"]
    public_name = document["owner_name"] if owner else "对方"
    def expand(raw, address):
        return re.sub(r"\{\{(selfName|ownerName)\}\}", lambda m: name if m[1] == "selfName" else address, raw)
    parts = [f"你的名字是{name}。", expand(document["persona"], public_name)]
    if owner and document["private_enabled"]:
        address = document["private_name"] or public_name
        parts.extend([f"本轮是已绑定的本人私聊，称呼对方为{address}。", expand(document["private_persona"], address)])
    return "\n".join(parts)
