"""Durable links to original rooms, messages and receipts. Callers hold the agent policy lock."""
from hashlib import sha256
import json
import secrets

from sqlalchemy import select, text

from app.models.chat import Message, Outbox, ReplyRun
from app.models.companion_topics import CompanionTopic, OwnerConversation, TopicTurn
from app.models.companionship import CompanionTask
from app.models.identity import Agent, AgentSession, Principal, Role, RoleVersion, Workspace
from app.models.runtime import ToolExecution
from app.utils.clock import now
from . import memory


def installed(db):
    if "companion_topics" not in db.info:
        db.info["companion_topics"] = bool(db.scalar(text(
            "select to_regclass(format('%I.fish_owner_conversations',current_schema())) is not null")))
    return db.info["companion_topics"]


def binding(db, control, app_id=None):
    if not control.owner_id or not control.enabled or not installed(db):
        return None
    owner = db.get_one(Principal, control.owner_id)
    room = memory.owner_target(db, control, owner.account if app_id is None else app_id)
    session = db.get(AgentSession, room) if room else None
    home = db.get_one(Workspace, control.home_workspace_id)
    role = db.get_one(Role, control.role_id)
    if not (session and session.agent_id == control.id and db.get_one(Workspace, session.workspace_id).enabled
            and home.enabled and home.home_room_id and db.get_one(RoleVersion, (role.id, role.revision)).document["enabled"]):
        return None
    members = [control.id, control.owner_id, control.owner_generation, home.id, home.home_room_id, room]
    conversation = sha256(json.dumps(members, separators=(",", ":")).encode()).hexdigest()
    policy = [conversation, role.id, role.revision, control.revision]
    stamp = sha256(json.dumps(policy, separators=(",", ":")).encode()).hexdigest()
    return conversation, home.home_room_id, room, stamp


def grant(db, control):
    scope = binding(db, control)
    value = db.get(OwnerConversation, scope[0]) if scope else None
    return value if value and value.enabled and value.scope == scope[3] else None


def link_for(db, run_id):
    return db.get(TopicTurn, run_id) if installed(db) else None


def pin(db, run_id):
    link = link_for(db, run_id)
    return link if link and link.method != "late_reference" else None


def topic_current(topic, policy):
    return policy and topic and policy.id == topic.conversation and policy.revision == topic.revision


def channel_for(audit, run, policy):
    if policy and audit.owner_generation == policy.generation:
        if audit.owner_match and audit.official_direct and audit.principal_id == policy.owner and run.room_id == policy.qq_room:
            return "qq"
        if run.reason == "desktop_chat" and run.room_id == policy.home_room and not audit.official_direct:
            return "pet"
    return None


def valid_pin(db, control, run, audit, link):
    policy = grant(db, control)
    return (topic_current(db.get_one(CompanionTopic, link.topic_id), policy)
            and channel_for(audit, run, policy) == link.channel)


def create(db, policy, origin, *, task=None, question=None):
    row = CompanionTopic(id=secrets.token_hex(6), conversation=policy.id, revision=policy.revision,
                         origin=origin, created=now(), task_id=task, question_id=question)
    db.add(row)
    db.flush()
    return row


def register_question(db, task, message_id):
    if not message_id or not installed(db):
        return
    policy = grant(db, db.get_one(Agent, "fish"))
    if (not policy or task.owner != policy.owner or task.generation != policy.generation
            or task.room_id != policy.qq_room or task.created < policy.since
            or (task.receipt or {}).get("result") != {"qq": "accepted", "pet": "captioned"}.get(task.target)):
        return
    msg = db.get(Message, message_id)
    if (not msg or msg.role != "assistant" or msg.room_id != (policy.qq_room if task.target == "qq" else policy.home_room)
            or db.scalar(select(CompanionTopic.id).filter_by(task_id=task.id))):
        return
    create(db, policy, task.target, task=task.id, question=msg.id)


def for_reference(db, message):
    if not message:
        return None
    original = db.scalar(select(CompanionTopic).filter_by(question_id=message.id))
    if original:
        return original
    stmt = (select(CompanionTopic).join(TopicTurn, TopicTurn.topic_id == CompanionTopic.id)
            .join(ReplyRun, ReplyRun.id == TopicTurn.run_id).outerjoin(Outbox, Outbox.run_id == TopicTurn.run_id)
            .where((ReplyRun.trigger_id == message.id) | ((Outbox.delivered_message_id == message.id)
                                                          & (TopicTurn.method != "late_reference"))))
    return db.scalar(stmt)


def restricted_ids(db, room, ids):
    if not ids or not installed(db):
        return set()
    pairs = (select(ReplyRun.trigger_id, Outbox.delivered_message_id).join(TopicTurn, TopicTurn.run_id == ReplyRun.id)
             .outerjoin(Outbox, Outbox.run_id == ReplyRun.id).where(ReplyRun.room_id == room,
             (ReplyRun.trigger_id.in_(ids) | Outbox.delivered_message_id.in_(ids))))
    return {key for pair in db.execute(pairs) for key in pair if key is not None}


def waiting_topic(db, policy, channel):
    candidates = db.scalars(select(CompanionTopic).join(CompanionTask, CompanionTask.id == CompanionTopic.task_id)
        .where(CompanionTopic.conversation == policy.id, CompanionTopic.revision == policy.revision,
               CompanionTopic.origin == channel, CompanionTask.state == "waiting").limit(2)).all()
    return candidates[0] if len(candidates) == 1 else None


def menu(db, policy):
    stmt = (select(CompanionTopic, CompanionTask.state).outerjoin(CompanionTask, CompanionTask.id == CompanionTopic.task_id)
            .where(CompanionTopic.conversation == policy.id, CompanionTopic.revision == policy.revision)
            .order_by((CompanionTask.state == "waiting").desc().nulls_last(), CompanionTopic.created.desc()).limit(40))
    return [dict(id=t.id, origin=t.origin, task_id=t.task_id, question_id=t.question_id, waiting=state == "waiting",
                 created=t.created.isoformat()) for t, state in db.execute(stmt)]


def evidence(db, link, before):
    topic = db.get_one(CompanionTopic, link.topic_id)
    # A model answer can follow its user's input in another channel after the current message arrived.
    # Use the input's fixed identifier as the cutoff for both halves of the prior exchange.
    pairs = (select(TopicTurn.channel, TopicTurn.method, ReplyRun.trigger_id, Outbox.delivered_message_id, ReplyRun.context_trace,
                    select(ToolExecution.call_id).where(ToolExecution.run_id == ReplyRun.id).exists())
             .join(ReplyRun, ReplyRun.id == TopicTurn.run_id).outerjoin(Outbox, Outbox.run_id == ReplyRun.id)
             .where(TopicTurn.topic_id == topic.id, ReplyRun.trigger_id < before)
             .order_by(ReplyRun.trigger_id.desc()).limit(6))
    ids = {}
    if topic.question_id and topic.question_id < before:
        ids[topic.question_id] = topic.origin
    for channel, method, incoming, outgoing, trace, used_tool in db.execute(pairs):
        ids[incoming] = channel
        if (method != "late_reference" and outgoing and outgoing < before and not used_tool
                and not (trace or {}).get("emotion_tokens_upper")):
            ids[outgoing] = channel
    if not ids:
        return []
    return [(m, ids[m.id]) for m in db.scalars(select(Message).where(Message.id.in_(ids)).order_by(Message.id))]

