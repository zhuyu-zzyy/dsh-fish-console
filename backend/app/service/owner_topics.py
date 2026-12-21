"""Explicit sharing between the verified QQ owner and the authenticated local desktop."""
from dataclasses import replace
import json
import re

from app.crud import cognition, companion_topics as links, companionship, context, identity, memory
from app.domain.conversation import MessageConflict
from app.models.chat import Message
from app.models.companion_topics import CompanionTopic, OwnerConversation, TopicTurn
from app.models.companionship import CompanionTask
from app.schemas.sources import Material, Turn
from app.utils.clock import now


def selection(value):
    new = re.fullmatch(r"新建话题\s+(.+)", value.strip(), re.S)
    if new:
        return "new", None, new[1].strip()
    waiting = re.fullmatch(r"继续(桌宠|QQ)问候\s+(.+)", value.strip(), re.S)
    if waiting:
        return "waiting", ("pet" if waiting[1] == "桌宠" else "qq"), waiting[2].strip()
    match = re.fullmatch(r"续聊\s+([0-9a-f]{12})\s+(.+)", value.strip(), re.S)
    if match:
        return "select", match[1], match[2].strip()
    return None, None, value


class TopicSettings:
    def __init__(self, sessions, app_id):
        self.sessions, self.app_id = sessions, app_id

    def view(self, db, scope):
        row = db.get(OwnerConversation, scope[0]) if scope else None
        enabled = bool(row and row.enabled and row.scope == scope[3])
        return {"available": bool(scope), "scope": scope[3] if scope else None, "conversation": scope[0] if scope else None,
                "revision": row.revision if row else 0, "enabled": enabled,
                "topics": links.menu(db, row) if enabled else []}

    def read(self):
        with self.sessions() as db:
            agent = identity.agent(db)
            return self.view(db, links.binding(db, agent, self.app_id))

    def save(self, edit):
        with self.sessions.begin() as db:
            agent = identity.agent(db, edit=True)
            scope = links.binding(db, agent, self.app_id)
            if not scope or (scope[0], scope[3]) != (edit.conversation, edit.scope):
                raise MessageConflict("主人绑定或陪伴工作区已变化，请刷新")
            row = db.get(OwnerConversation, scope[0])
            if (row.revision if row else 0) != edit.revision:
                raise MessageConflict("授权已经变化，请刷新")
            if not row:
                row = OwnerConversation(id=scope[0], scope=scope[3], owner=agent.owner_id, generation=agent.owner_generation,
                                        home_room=scope[1], qq_room=scope[2], since=now(), enabled=False, revision=0)
                db.add(row)
            if row.enabled != edit.enabled or row.scope != scope[3]:
                row.scope = scope[3]
                row.enabled, row.since, row.revision = edit.enabled, now(), row.revision + 1
            db.flush()
            return self.view(db, scope)


def associate(db, control, audit, run, msg, original, *, desktop=False, late=False):
    if not (desktop or (audit.owner_match and audit.official_direct)) or not links.installed(db):
        return
    method, handle, _ = selection(msg.text)
    if not method and not original:
        return
    # Match, native ingress, scheduler ACK and the other channel serialize on the same task policy.
    policy = companionship.policy(db, lock=True)
    grant = links.grant(db, control)
    channel = links.channel_for(audit, run, grant)
    if not channel or msg.received_at < grant.since or msg.sent_at < grant.since:
        if desktop and method:
            raise MessageConflict("共享话题授权无效，请刷新后重新选择")
        return
    if links.link_for(db, run.id):
        return
    ref = links.for_reference(db, original)
    if not links.topic_current(ref, grant):
        ref = None
    if method == "new":
        if late:
            return
        topic = links.create(db, grant, channel)
    elif method in ("select", "waiting"):
        topic = links.waiting_topic(db, grant, handle) if method == "waiting" else db.get(CompanionTopic, handle)
        if not links.topic_current(topic, grant) or (original and (not ref or ref.id != topic.id)):
            if desktop:
                raise MessageConflict("所选话题已失效，或与所引用的问候不一致")
            return
    elif ref:
        topic, method = ref, "reference"
    else:
        return
    task = db.get_one(CompanionTask, topic.task_id, with_for_update=True, populate_existing=True) if topic.task_id else None
    can_answer = (task and task.state == "waiting" and task.owner == grant.owner and task.generation == grant.generation
                  and task.dispatched and msg.received_at >= task.dispatched
                  and msg.sent_at >= task.dispatched.replace(microsecond=0)
                  and companionship.allowed(db, task, policy) in (None, "quiet_hours")
                  and not companionship.expire_if_due(db, task, now()))
    if method == "waiting" and not can_answer:
        return
    # Late QQ metadata can link the owner input. Its independently generated answer may contain private context.
    db.add(TopicTurn(run_id=run.id, topic_id=topic.id, channel=channel, method="late_reference" if late else method))
    if can_answer:
        companionship.set_state(db, task, "answered", reply_message_id=msg.id, reply_channel=channel)


def authorized_turn(db, run, link):
    current = context.line(db.get_one(Message, run.trigger_id))
    current = replace(current, text=selection(current.text)[2], reply_to=None, quoted_text=None)
    topic = db.get_one(CompanionTopic, link.topic_id)
    rows = links.evidence(db, link, current.id)
    ids = {m.id for m, _ in rows}
    withheld = cognition.private_ids(db, ids)
    for room_id in {m.room_id for m, _ in rows}:
        withheld.update(memory.private_history(db, room_id, {m.id for m, _ in rows if m.room_id == room_id}))
    rows = [(m, channel) for m, channel in rows if m.id not in withheld]
    rows.sort(key=lambda row: (row[0].id == topic.question_id, row[0].id), reverse=True)
    entries, remaining = [], 1800
    for msg, channel in rows:
        if remaining <= 0 or len(entries) >= 8:
            break
        body = selection(msg.text)[2] if msg.role == "user" else msg.text
        body = body[:min(640, remaining)]
        remaining -= len(body)
        entries.append((msg.id, json.dumps({"渠道": "本人QQ" if channel == "qq" else "本机桌宠",
                        "发言方": "主人" if msg.role == "user" else "小鱼", "内容": body}, ensure_ascii=False)))
    materials = ()
    if topic.task_id:
        job = db.get_one(CompanionTask, topic.task_id)
        state = json.dumps({"kind": job.kind, "topic": job.topic, "state": job.state}, separators=(",", ":"))
        materials = (Material("task_state", "selected_companion_task", current.room_id, current.sender_id,
                              1, True, state, current.seq),)
    return Turn("direct", current, (), materials, tuple(sorted(entries)))

