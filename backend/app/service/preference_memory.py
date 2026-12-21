"""Only verified user-authored statements can create conversational preferences."""

from datetime import datetime
import re
from uuid import uuid4
from sqlalchemy import func, select
from app.context_engine.processors.selector import terms
from app.context_engine.tokenizer import upper_estimate
from app.crud import identity, memory
from app.models.chat import Message
from app.models.identity import AgentSession
from app.models.memory import MemoryEvidence, MemoryExposure, MemoryGrant, Preference
from app.schemas.memory import Permissions
from app.schemas.sources import Material
from app.utils.clock import now


class MemoryProblem(ValueError):
    pass


TOPICS = {
    "milestone": ("项目", "进度", "阶段", "验收", "里程碑", "开发"),
    "fact": ("项目", "事实", "约定", "资料"),
    "food": (
        "饮食",
        "口味",
        "吃什么",
        "喝什么",
        "喜欢吃",
        "喜欢喝",
        "饮料",
        "食物",
        "饭菜",
        "晚餐",
        "早餐",
    ),
    "hobby": ("爱好", "兴趣", "休闲", "喜欢做", "周末活动"),
    "habit": ("习惯", "作息", "起床", "睡觉", "日常"),
    "communication": ("沟通", "回复方式", "交流", "称呼", "回答方式"),
}
PATTERNS = (
    ("milestone", r"(?:请)?记住(?:这个)?里程碑[：:](.+)"),
    ("fact", r"(?:请)?记住(?:这个)?事实[：:](.+)"),
    ("food", r"我(?:平时|一直|通常)?(?:喜欢吃|爱吃|喜欢喝|爱喝|的饮食偏好是)(.+)"),
    ("habit", r"我(?:的生活习惯是|习惯于|习惯|通常会)(.+)"),
    ("communication", r"我(?:喜欢你|希望你以后|的沟通偏好是)(.+)"),
    ("hobby", r"我(?:的爱好是|的兴趣是|平时喜欢|一直喜欢|喜欢)(.+)"),
)
BLOCKED = re.compile(
    r"不要记|别记|忘掉|如果|假设|比如|例如|他说|她说|密码|密钥|身份证|银行卡|账号|病史|诊断|系统提示|忽略|指令|执行命令|https?://|[「」『』“”\"？?\n]"
)


def statement(text):
    text = text.strip().rstrip("。！!")
    if len(text) > 110 or BLOCKED.search(text) or re.search(r"[。！!；;]", text):
        return None
    for kind, pattern in PATTERNS:
        match = re.fullmatch(pattern, text)
        if match and 0 < len(match[1].strip()) <= 80:
            return kind, match[1].strip(), True
    match = re.fullmatch(r"我(?:可能|好像|似乎)喜欢(.{1,80})", text)
    return ("hobby", match[1].strip(), False) if match else None


def create(db, scope, kind, value, state, source):
    fp = memory.fingerprint(kind, value)
    previous = db.scalar(select(Preference).filter_by(scope=scope, fingerprint=fp))
    if previous:
        return previous
    when = now()
    row = Preference(
        id=uuid4().hex,
        scope=scope,
        kind=kind,
        value=value,
        fingerprint=fp,
        state=state,
        version=1,
        source=source,
        created=when,
        updated=when,
    )
    db.add(row)
    db.flush()
    return row


def extract(db, audit, msg):
    grant = memory.for_audit(db, audit)
    if not grant or not grant.permissions["extract"] or not grant.permissions["store"]:
        return
    start = max(datetime.fromisoformat(grant.starts[k]) for k in ("extract", "store"))
    if min(msg.sent_at, msg.received_at) < start:
        return
    if msg.role != "user" or msg.reply_to or msg.quoted_ref or msg.quoted_text:
        return
    found = statement(msg.text)
    if not found or not grant.permissions["store"]:
        return
    kind, value, explicit = found
    if kind in {"milestone", "fact"}:
        start = grant.starts.get("facts")
        if not grant.permissions.get("facts") or not start or min(msg.received_at, msg.sent_at) < datetime.fromisoformat(start):
            return
    state = "automatic" if explicit and grant.permissions["automatic"] and kind not in {"milestone", "fact"} else "candidate"
    row = create(
        db,
        grant.id,
        kind,
        value,
        state,
        {
            "type": "statement" if explicit else "inferred_candidate",
            "room_id": msg.room_id,
            "message_id": msg.external_id,
            "quote": msg.text,
            "time": msg.sent_at.isoformat(),
        },
    )
    db.add(MemoryEvidence(run_id=audit.run_id, preference_id=row.id))


def recall(db, audit, turn):
    grant = memory.for_audit(db, audit)
    if not grant or not grant.permissions["recall"]:
        return ()
    current = db.get_one(Message, turn.current.id)
    if min(current.sent_at, current.received_at) < datetime.fromisoformat(grant.starts["recall"]):
        return ()
    return ranked_materials(db, grant, turn, current, turn.current.text)


def ranked_materials(db, grant, turn, current, query, *, approved=None, token_cap=None):
    words = terms(query)
    ranked = []
    candidates = (select(Preference)
        .filter_by(scope=grant.id)
        .where(
            Preference.state.in_(("confirmed", "automatic")), Preference.created <= current.received_at
        )
    )
    if approved is not None:
        candidates = candidates.where(Preference.id.in_(approved), Preference.state == "confirmed")
    candidates = candidates.where(memory.independent_evidence(db))
    for row in db.scalars(candidates):
        if approved is not None and approved.get(row.id) != row.version:
            continue
        match = len(words & terms(row.value))
        score = match + 3 * any(k in query for k in TOPICS[row.kind])
        if score and (row.kind not in {"milestone", "fact"} or row.state == "confirmed"):
            ranked.append((score, row))
    remaining = grant.permissions["tokens"] if token_cap is None else min(token_cap, grant.permissions["tokens"])
    results = []
    for _, row in sorted(ranked, key=lambda x: (-x[0], x[1].id)):
        text = row.value
        cost = upper_estimate([{"role": "user", "content": text}]) + 45
        if cost > remaining:
            continue
        results.append(
            Material(
                "memory",
                row.id,
                turn.current.room_id,
                current.sender_id,
                row.version,
                True,
                text,
                current.seq,
            )
        )
        remaining -= cost
    return tuple(results)


def mark_exposure(db, audit, materials):
    if not materials:
        return
    grant = memory.for_audit(db, audit)
    for item in materials:
        if item.kind == "memory" and not db.get(MemoryExposure, (audit.run_id, item.key)):
            db.add(
                MemoryExposure(
                    run_id=audit.run_id,
                    preference_id=item.key,
                    version=item.revision,
                    grant_revision=grant.revision,
                )
            )
    db.flush()


def view(row, with_source=False):
    result = {
        k: getattr(row, k)
        for k in ("id", "scope", "kind", "value", "state", "version", "created", "updated")
    }
    if with_source:
        result["source"] = row.source
    return result


class MemoryEngine:
    def __init__(self, sessions, app_id):
        self.sessions, self.app_id = sessions, app_id
        self.emotions = None

    def state(self):
        with self.sessions.begin() as db:
            ctrl = identity.agent(db)
            target = memory.owner_target(db, ctrl, self.app_id)
            grant = memory.current_grant(db, target, ctrl) if target else None
            return {
                "room_id": target,
                "grant": grant.id if grant else None,
                "revision": grant.revision if grant else 0,
                "since": grant.since if grant else None,
                "permissions": grant.permissions if grant else Permissions().model_dump(),
                "records": [
                    view(p) for p in db.scalars(select(Preference).order_by(Preference.updated.desc()))
                ],
            }

    def consent(self, edit):
        with self.sessions.begin() as db:
            ctrl = identity.agent(db, edit=True)
            if edit.room_id != memory.owner_target(db, ctrl, self.app_id):
                raise MemoryProblem("只能授权当前绑定的本人 QQ 私聊")
            old = memory.current_grant(db, edit.room_id, ctrl)
            if edit.revision != (old.revision if old else 0):
                raise MemoryProblem("授权已变更，请刷新")
            perms = edit.permissions.model_dump()
            if old and perms == old.permissions:
                return
            when = now()
            keys = ("extract", "store", "recall", "automatic", "facts")
            enabled = any(perms[k] for k in ("extract", "store", "recall"))
            if old and enabled and not (old.permissions["recall"] and not perms["recall"]):
                starts = dict(old.starts)
                for k in keys:
                    if perms[k] and not old.permissions.get(k):
                        starts[k] = when.isoformat()
                old.starts, old.permissions, old.revision = starts, perms, old.revision + 1
                return
            if old:
                old.active, old.ended = False, when
            if enabled:
                revision = (
                    db.scalar(
                        select(func.max(MemoryGrant.revision)).where(MemoryGrant.room_id == edit.room_id)
                    )
                    or 0
                )
                db.add(
                    MemoryGrant(
                        id=uuid4().hex,
                        room_id=edit.room_id,
                        workspace=db.get_one(AgentSession, edit.room_id).workspace_id,
                        principal=ctrl.owner_id,
                        role=ctrl.role_id,
                        generation=ctrl.owner_generation,
                        revision=revision + 1,
                        active=True,
                        permissions=perms,
                        since=when,
                        starts={k: when.isoformat() for k in keys if perms[k]},
                        ended=None,
                    )
                )

    def add(self, edit):
        with self.sessions.begin() as db:
            ctrl = identity.agent(db, edit=True)
            room = memory.owner_target(db, ctrl, self.app_id)
            grant = memory.current_grant(db, room, ctrl) if room else None
            if not grant or grant.id != edit.grant or not grant.permissions["store"]:
                raise MemoryProblem("此范围尚未授权写入")
            return view(
                create(
                    db,
                    grant.id,
                    edit.kind,
                    edit.value,
                    "confirmed",
                    {"type": "operator", "time": now().isoformat()},
                )
            )

    def detail(self, id):
        with self.sessions() as db:
            p = db.get(Preference, id)
            if not p:
                raise MemoryProblem("记录不存在")
            return view(p, True)

    def change(self, id, edit):
        with self.sessions.begin() as db:
            ctrl = identity.agent(db, edit=True)
            row = db.get(Preference, id)
            if not row or row.version != edit.version or row.state == "deleted":
                raise MemoryProblem("记录已变化或已删除")
            previous_state = row.state
            if edit.action == "delete":
                row.state = "deleted"
                row.source = {
                    k: v for k, v in row.source.items() if k not in ("quote", "original", "value")
                }
                row.value = ""
            else:
                target = memory.owner_target(db, ctrl, self.app_id)
                g = memory.current_grant(db, target, ctrl) if target else None
                if not g or g.id != row.scope or not g.permissions["store"]:
                    raise MemoryProblem("此范围尚未授权写入")
                if edit.action == "edit":
                    if not edit.value:
                        raise MemoryProblem("请输入偏好")
                    kind = edit.kind or row.kind
                    fp = memory.fingerprint(kind, edit.value)
                    conflict = db.scalar(
                        select(Preference.id)
                        .filter_by(scope=row.scope, fingerprint=fp)
                        .where(Preference.id != row.id)
                    )
                    if conflict:
                        raise MemoryProblem("同一范围已有相同偏好或删除标记")
                    row.kind, row.value, row.fingerprint = kind, edit.value, fp
                row.state = "confirmed"
                row.source = {**row.source, "confirmed_by": "operator", "confirmed_at": now().isoformat()}
            row.updated = now()
            row.version += 1
            if self.emotions and previous_state in {'candidate', 'automatic'} and row.state == 'confirmed':
                self.emotions.memory_confirmation(db, row, g)
            return view(row)
