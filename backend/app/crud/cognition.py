"""Validate source, destination and purpose at egress. Reading a receipt does not grant access."""
from sqlalchemy import select, text
from app.crud import companion_topics as topics, emotion_dialogue, memory
from app.models.chat import Message, Outbox, ReplyRun
from app.models.cognition import CognitionConsent, CognitionUse
from app.models.companionship import CompanionTask
from app.models.companion_topics import CompanionTopic, TopicTurn
from app.models.emotion_console import EmotionPolicy, ScopeControl
from app.models.identity import Agent
from app.models.memory import Preference
from app.schemas.emotion_dialogue import Uses


def installed(db):
    if "cognition_ready" not in db.info:
        db.info["cognition_ready"] = bool(db.scalar(text(
            "select to_regclass(format('%I.fish_cognition_uses', current_schema())) is not null")))
    return db.info["cognition_ready"]


def target_epoch(db, agent, target, topic_id=None):
    if target == "greeting:qq" and not topic_id:
        return 0
    policy = topics.grant(db, agent)
    if not policy:
        return None
    if target == "greeting:pet" and not topic_id:
        return policy.revision
    topic = db.get(CompanionTopic, topic_id or target.removeprefix("topic:"))
    return policy.revision if topics.topic_current(topic, policy) else None


def active(db, scope, target):
    if not scope:
        return None
    consent = db.get(CognitionConsent, (scope[0], target))
    if not consent or consent.scope != scope[3]:
        return None
    if target_epoch(db, db.get_one(Agent, "fish"), target, consent.topic_id) != consent.topic_epoch:
        return None
    return consent


def source_grant(db, scope, consent):
    grant = memory.current_grant(db, scope[2], db.get_one(Agent, "fish"))
    if (grant and grant.id == consent.memory_scope and grant.revision == consent.memory_epoch
            and grant.permissions.get("recall") and grant.permissions.get("tokens", 0) > 0):
        return grant
    return None


def expression_grant(db, stamp, epoch):
    grant = emotion_dialogue.grant(db, stamp)
    if grant and grant.revision == epoch:
        uses = Uses.model_validate(grant.uses)
        return uses.expression and uses.saves
    return False


def control_epoch(db, state):
    row = db.get(ScopeControl, state, with_for_update={"read": True}) if state else None
    return row.revision if row else 0


def valid_feeling(db, feeling):
    engine = db.get_one(EmotionPolicy, 1, with_for_update={"read": True})
    if not engine.enabled or engine.revision != feeling["engine"]:
        return False
    for side in ("source", "destination"):
        stamp, epoch, state, control = feeling[side]
        if not expression_grant(db, stamp, epoch) or control_epoch(db, state) != control:
            return False
    return True


def topic_input(db, consent, before, *, message_id=None):
    stmt = (select(Message.id, Message.room_id, TopicTurn.channel, ReplyRun.id.label("run_id"))
        .select_from(TopicTurn).join(ReplyRun, ReplyRun.id == TopicTurn.run_id)
        .join(Message, Message.id == ReplyRun.trigger_id)
        .where(TopicTurn.topic_id == consent.topic_id, TopicTurn.method != "late_reference",
               Message.role == "user", Message.reply_to.is_(None), Message.quoted_ref.is_(None),
               Message.quoted_text.is_(None), Message.sent_at >= consent.since, Message.received_at >= consent.since))
    if before is not None:
        stmt = stmt.where(Message.id < before)
    if message_id is not None:
        stmt = stmt.where(Message.id == message_id)
    row = db.execute(stmt.order_by(Message.id.desc()).limit(1)).one_or_none()
    return row if row and not memory.private_history(db, row.room_id, [row.id]) else None


def valid_use(db, run_id):
    use = db.get(CognitionUse, run_id) if installed(db) else None
    if not use:
        return True
    scope = topics.binding(db, db.get_one(Agent, "fish"))
    consent = active(db, scope, use.target)
    if not consent or consent.conversation != use.conversation or consent.revision != use.revision:
        return False
    if use.context_id and not topic_input(db, consent, None, message_id=use.context_id):
        return False
    if use.memories:
        grant = source_grant(db, scope, consent)
        if not grant:
            return False
        versions = dict(db.execute(select(Preference.id, Preference.version).where(
            Preference.id.in_(use.memories), memory.independent_evidence(db), Preference.scope == grant.id, Preference.state == "confirmed")).all())
        if versions != use.memories or any(consent.memories.get(k) != v for k, v in versions.items()):
            return False
    return not use.feeling or (consent.mood and valid_feeling(db, use.feeling))


def private_ids(db, ids):
    if not ids or not installed(db):
        return set()
    marked = select(CognitionUse.run_id)
    results = set(db.scalars(select(Outbox.delivered_message_id).where(
        Outbox.run_id.in_(marked), Outbox.delivered_message_id.in_(ids))))
    # QQ proactive transport assigns a second, channel-local message ID to the same generated answer.
    outbound = select(CompanionTask.room_id, CompanionTask.receipt["outbound_id"].as_string().label("external")).where(
        CompanionTask.run_id.in_(marked), CompanionTask.target == "qq").subquery()
    results.update(db.scalars(select(Message.id).join(outbound, (Message.room_id == outbound.c.room_id)
                              & (Message.external_id == outbound.c.external)).where(Message.id.in_(ids))))
    return results
