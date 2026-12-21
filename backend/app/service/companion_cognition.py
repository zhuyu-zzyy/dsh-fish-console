"""Adapt existing preference heads and emotion snapshots to an explicitly selected use."""
from dataclasses import replace
from datetime import datetime, timedelta
import json

from sqlalchemy import select

from app.crud import cognition, companion_topics as topics, companionship, emotion_console, emotion_dialogue, emotions, identity, memory
from app.domain.conversation import MessageConflict
from app.context_engine.profiles import PROFILES
from app.models.chat import Message, ReplyRun
from app.models.cognition import CognitionConsent, CognitionUse
from app.models.companion_topics import TopicTurn
from app.models.emotion_console import EmotionCheckpoint
from app.models.emotion_dialogue import EmotionPin
from app.models.memory import Preference
from app.models.identity import AgentSession
from app.schemas.emotion import Scope
from app.service.owner_topics import selection
from app.service.preference_memory import ranked_materials
from app.utils.clock import now


def budget_preview(edit):
    return PROFILES[edit.purpose].describe(edit.input_limit)


class CognitionSettings:
    def __init__(self, sessions, app_id):
        self.sessions, self.app_id = sessions, app_id

    def read(self):
        with self.sessions.begin() as db:
            agent = identity.agent(db)
            scope = topics.binding(db, agent, self.app_id) if cognition.installed(db) else None
            if not scope:
                return {"scope": None, "targets": [], "memories": [], "topics": []}
            sharing = topics.grant(db, agent)
            grant = memory.current_grant(db, scope[2], agent)
            choices = []
            if grant and grant.permissions["recall"]:
                choices = [dict(id=p.id, version=p.version, kind=p.kind, value=p.value)
                           for p in db.scalars(select(Preference).filter_by(scope=grant.id, state="confirmed").where(memory.independent_evidence(db))
                                               .order_by(Preference.updated.desc()))]
            allowed = {r["id"]: r["version"] for r in choices}
            menu = topics.menu(db, sharing) if sharing else []
            names = ["greeting:qq"]
            if sharing:
                names += ["greeting:pet", *("topic:" + t["id"] for t in menu)]
            targets = []
            for target in names:
                row = db.get(CognitionConsent, (scope[0], target))
                effective = cognition.active(db, scope, target)
                selected = effective.memories if effective and cognition.source_grant(db, scope, effective) else {}
                targets.append({"target": target, "revision": row.revision if row else 0,
                    "memories": {k:v for k,v in selected.items() if allowed.get(k) == v},
                    "topic_id": effective.topic_id if effective else None,
                    "mood": bool(effective and effective.mood)})
            return {"scope": scope[3], "targets": targets, "memories": choices, "topics": [t["id"] for t in menu]}

    def save(self, edit):
        with self.sessions.begin() as db:
            agent = identity.agent(db, edit=True)
            scope = topics.binding(db, agent, self.app_id) if cognition.installed(db) else None
            if not scope or scope[3] != edit.scope:
                raise MessageConflict("主人绑定、角色或工作区已变化，请刷新")
            epoch = cognition.target_epoch(db, agent, edit.target, edit.topic_id)
            if epoch is None:
                raise MessageConflict("目标话题或跨渠道授权已失效")
            grant = memory.current_grant(db, scope[2], agent)
            if edit.memories:
                versions = dict(db.execute(select(Preference.id, Preference.version).filter_by(
                    scope=grant.id, state="confirmed").where(Preference.id.in_(edit.memories), memory.independent_evidence(db))).all()) if grant else {}
                if not grant or not grant.permissions["recall"] or not grant.permissions["tokens"] or versions != edit.memories:
                    raise MessageConflict("请选择已授权召回且版本相符的确认记忆")
            row = db.get(CognitionConsent, (scope[0], edit.target))
            if edit.revision != (row.revision if row else 0):
                raise MessageConflict("用途授权已改变，请刷新")
            values = dict(scope=scope[3], topic_epoch=epoch, memories=dict(edit.memories),
                          mood=edit.mood, topic_id=edit.topic_id,
                          memory_scope=grant.id if edit.memories else None,
                          memory_epoch=grant.revision if edit.memories else 0)
            if not row:
                if edit.memories or edit.mood or edit.topic_id:
                    db.add(CognitionConsent(conversation=scope[0], target=edit.target,
                                            revision=1, since=now(), **values))
            elif any(getattr(row, key) != value for key, value in values.items()):
                for key, value in values.items():
                    setattr(row, key, value)
                row.revision += 1
                row.since = now()
        return self.read()


def greeting_feeling(db, agent, scope, channel, context, consent):
    room = scope[1] if channel == "pet" else scope[2]
    destination = Scope(agent_id=agent.id, role_id=agent.role_id, room_id=room,
        workspace_id=db.get_one(AgentSession, room).workspace_id, audience="home" if channel=="pet" else "owner_direct",
        owner_generation=agent.owner_generation)
    stamp = emotion_console.stamp(destination)
    grant = emotion_dialogue.grant(db, stamp)
    if not grant or not cognition.expression_grant(db, stamp, grant.revision):
        return {}
    source = db.get(EmotionPin, context.run_id)
    if not source or not source.done or not source.snapshot:
        return {}
    return feeling_from(db, source, context.run_id, destination, stamp, grant.revision, consent.since)


def transferred_feeling(db, run, link, consent, destination):
    if not destination or not destination.done or not cognition.expression_grant(
            db, destination.stamp, destination.grant_revision):
        return {}
    current = db.get_one(Message, run.trigger_id)
    since = max(consent.since, now() - timedelta(minutes=30))
    # Select only a locally observed source snapshot from the same topic. A caption, assistant turn,
    # or previously transferred mood cannot publish an emotion event or become its own source.
    latest = db.execute(select(EmotionPin, ReplyRun.id).join(ReplyRun, ReplyRun.id == EmotionPin.run_id)
        .join(TopicTurn, TopicTurn.run_id == ReplyRun.id).join(Message, Message.id == ReplyRun.trigger_id)
        .where(TopicTurn.topic_id == link.topic_id, TopicTurn.channel != link.channel,
               TopicTurn.method != "late_reference", Message.role == "user", Message.id < current.id,
               Message.received_at >= since, Message.sent_at >= since, EmotionPin.done.is_(True),
               EmotionPin.snapshot.is_not(None), EmotionPin.engine_revision == destination.engine_revision)
        .order_by(Message.id.desc()).limit(1)).first()
    if not latest:
        return {}
    source, origin = latest
    return feeling_from(db, source, origin, emotions.resolve_scope(db, run.id), destination.stamp,
                        destination.grant_revision, since)


def feeling_from(db, source, origin, destination_scope, destination_stamp, destination_revision, since):
    try:
        src_state = emotions.state(db, emotions.resolve_scope(db, origin))
        dst_state = emotions.state(db, destination_scope)
    except PermissionError:
        return {}
    if not src_state:
        return {}
    snap_time = datetime.fromisoformat(source.snapshot["at"])
    if snap_time < max(since, now() - timedelta(minutes=30)):
        return {}
    if db.scalar(select(EmotionCheckpoint.id).where(EmotionCheckpoint.state_id == src_state.id,
                 EmotionCheckpoint.kind == "reset", EmotionCheckpoint.at >= snap_time).limit(1)):
        return {}
    def reference(stamp, revision, state):
        state_id = state.id if state else None
        return [stamp, revision, state_id, cognition.control_epoch(db, state_id)]
    feeling = {"mood": source.snapshot["mood"], "origin_run": origin, "engine": source.engine_revision,
               "source": reference(source.stamp, source.grant_revision, src_state),
               "destination": reference(destination_stamp, destination_revision, dst_state)}
    return feeling if cognition.valid_feeling(db, feeling) else {}


def enrich(db, run, turn, link, profile, number):
    if not (link or run.reason == "proactive") or not cognition.installed(db):
        return turn, None
    agent = identity.agent(db)
    scope = topics.binding(db, agent)
    if not scope:
        return turn, None
    job = None if link else companionship.run_task(db, run.id)
    target = "topic:" + link.topic_id if link else "greeting:" + job.target
    consent = cognition.active(db, scope, target)
    if not consent:
        return turn, None
    current = db.get_one(Message, run.trigger_id)
    if min(current.sent_at, current.received_at) < consent.since or (job and job.created < consent.since):
        return turn, None
    use = db.get(CognitionUse, run.id)
    if not use and number != 1:
        return turn, None
    context = None
    if job and consent.topic_id and (not use or use.context_id):
        context = cognition.topic_input(db, consent, current.id, message_id=use.context_id if use else None)
        if context:
            body = selection(db.scalar(select(Message.text).where(Message.id == context.id)))[2][:100]
            entry = json.dumps({"来源":"主人选定的问候话题","内容":body},ensure_ascii=False,separators=(",",":"))
            turn = replace(turn, topic_evidence=((context.id, entry),))
    authorized = use.memories if use else consent.memories
    rows = ()
    if authorized:
        grant = cognition.source_grant(db, scope, consent)
        if grant:
            # An ordinary greeting has no chat-history query. Use only the approved scheduler topic
            # and an explicitly booked title, never the owner's latest unrelated utterance.
            query = turn.current.text if not job else {
                "fish":"项目 开发 进度 小鱼 日常", "food":"饮食 美食", "music":"音乐", "drawing":"绘画"
            }[job.topic] + " " + job.note
            rows = ranked_materials(db, grant, turn, current, query, approved=authorized,
                                    token_cap=profile.limits(profile.input)["memory"])
    feeling = use.feeling if use else {}
    if not use and link and consent.mood:
        feeling = transferred_feeling(db, run, link, consent, db.get(EmotionPin, run.id))
    if not use and job and context and consent.mood:
        feeling = greeting_feeling(db, agent, scope, job.target, context, consent)
    if not use and (rows or feeling or context):
        db.add(CognitionUse(run_id=run.id, conversation=scope[0], target=target, revision=consent.revision,
                            memories={r.key:r.revision for r in rows}, context_id=context.id if context else None, feeling=feeling))
        db.flush()
    return replace(turn, materials=turn.materials + rows), feeling.get("mood")
