from hashlib import sha256
import unicodedata
from sqlalchemy import select
from app.models.chat import Message, Outbox, ReplyRun, Room
from app.models.identity import Agent, AgentSession, Principal
from app.models.memory import MemoryEvidence, MemoryExposure, MemoryGrant, Preference


def fingerprint(kind, value):
    text = " ".join(unicodedata.normalize("NFKC", value).casefold().split())
    return sha256((kind + "\0" + text).encode()).hexdigest()


def owner_target(db, control, app_id):
    user = db.get(Principal, control.owner_id) if control.owner_id else None
    if not user or user.channel != "qq" or user.scope != "c2c" or user.account != app_id:
        return None
    return db.scalar(
        select(Room.id).filter_by(
            channel="qq",
            bot_id=app_id,
            kind="direct",
            direct_peer=user.subject,
            conversation_key=user.subject,
        )
    )


def current_grant(db, room_id, control):
    session = db.get(AgentSession, room_id)
    if not session or session.agent_id != control.id:
        return None
    return db.scalar(
        select(MemoryGrant).filter_by(
            room_id=room_id,
            workspace=session.workspace_id,
            principal=control.owner_id,
            role=control.role_id,
            generation=control.owner_generation,
            active=True,
        )
    )


def for_audit(db, audit):
    if not (audit.official_direct and audit.owner_match and audit.audience == "owner_direct"):
        return None
    ctrl = db.get_one(Agent, "fish")
    if (
        ctrl.owner_id != audit.principal_id
        or ctrl.owner_generation != audit.owner_generation
        or ctrl.role_id != audit.role_id
    ):
        return None
    return current_grant(db, audit.room_id, ctrl)


def valid_exposure(db, audit):
    rows = db.execute(
        select(MemoryExposure, Preference)
        .join(Preference, Preference.id == MemoryExposure.preference_id)
        .where(MemoryExposure.run_id == audit.run_id)
    ).all()
    if not rows:
        return True
    grant = for_audit(db, audit)
    return bool(
        grant
        and grant.permissions["recall"]
        and all(
            p.scope == grant.id
            and e.grant_revision == grant.revision
            and p.state in {"confirmed", "automatic"}
            and p.version == e.version
            for e, p in rows
        )
    )


def private_history(db, room_id, ids):
    if not ids:
        return set()
    # Exclude past evidence and answers influenced by memory, including explicit QQ reply chains.
    marked = select(MemoryExposure.run_id).union(select(MemoryEvidence.run_id))
    answers = set(
        db.scalars(
            select(Outbox.delivered_message_id).where(
                Outbox.run_id.in_(marked), Outbox.delivered_message_id.in_(ids)
            )
        )
    )
    answers.update(
        db.scalars(
            select(ReplyRun.trigger_id).where(
                ReplyRun.id.in_(select(MemoryEvidence.run_id)),
                ReplyRun.room_id == room_id,
                ReplyRun.trigger_id.in_(ids),
            )
        )
    )
    sources = select(Preference.source["message_id"].as_string()).where(
        Preference.source["room_id"].as_integer() == room_id
    )
    answers.update(
        db.scalars(
            select(Message.id).where(
                Message.id.in_(ids), Message.room_id == room_id, Message.external_id.in_(sources)
            )
        )
    )
    evidence_ids = select(Message.id).where(Message.room_id == room_id, Message.external_id.in_(sources))
    answers.update(
        db.scalars(
            select(Outbox.delivered_message_id)
            .join(ReplyRun, ReplyRun.id == Outbox.run_id)
            .where(ReplyRun.trigger_id.in_(evidence_ids), Outbox.delivered_message_id.in_(ids))
        )
    )
    return answers
