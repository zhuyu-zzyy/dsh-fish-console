from sqlalchemy import select

from app.crud import companionship, identity, jobs, timeline, monitor, qq
from app.service.agent_settings import finish_pairing
from app.service.preference_memory import extract
from app.service.owner_topics import associate, selection
from app.crud import companion_topics
from app.service.companion_intake import on_desktop_message, on_owner_message
from app.domain.conversation import MessageConflict, reply_decision
from app.enums.chat import RunStatus
from app.models.chat import Message, ReplyRun, Room
from app.models.identity import Role, RoleVersion, RunIdentity, Workspace
from app.models.runtime import RuntimeTask
from app.schemas.chat import InboundMessage, Receipt
from app.schemas.qq import QQMessage
from app.utils.clock import now


class ChatService:
    def __init__(self, sessions, qq_app_id=""):
        self.sessions = sessions
        self.qq_app_id = qq_app_id
        self.emotions = None

    def receive(self, event: InboundMessage) -> Receipt:
        if event.message_id.startswith("fish-reply/"):
            raise MessageConflict("reserved_simulator_message_id")
        reserved = "绑定小鱼 " in event.text
        if reserved:
            event = event.model_copy(update={"text": "〔主人绑定请求〕"})
        with self.sessions.begin() as db:
            identity.agent(db)
            room = timeline.room_for_update(db, event)
            digest = timeline.fingerprint(event)
            duplicate = timeline.repeated(db, room, event, digest)
            if duplicate:
                return duplicate
            quoted = timeline.by_external(db, room.id, event.reply_to)
            return self._append(db, room, event, quoted, digest, control_request=reserved)

    def submit_task(self, task):
        with self.sessions.begin() as db:
            return self.submit_task_in(db, task)

    def receive_desktop(self, entry):
        with self.sessions.begin() as db:
            agent = identity.agent(db)
            home = db.get_one(Workspace, agent.home_workspace_id)
            role = db.get_one(Role, agent.role_id)
            if (entry.owner_generation != agent.owner_generation or not home.enabled or not agent.enabled
                    or not db.get_one(RoleVersion, (role.id, role.revision)).document["enabled"]):
                raise MessageConflict("desktop_identity_changed")
            room = db.get_one(Room, home.home_room_id)
            # Scheduler takes the policy lock before writing to the home room.
            policy = companionship.policy(db, lock=True)
            db.refresh(room, with_for_update=True)
            event = InboundMessage(bot_id=room.bot_id, kind="direct", conversation_key=room.conversation_key,
                message_id="desktop/" + entry.request_id, sender_id=f"desktop-owner/{agent.owner_generation}",
                display_name="本机主人", text=entry.text)
            digest = entry.intent()
            duplicate = timeline.repeated(db, room, event, digest)
            if duplicate:
                return duplicate
            if entry.topic_grant:
                grant = companion_topics.grant(db, agent)
                if not grant or entry.topic_grant != f"{grant.scope}:{grant.revision}":
                    raise MessageConflict("共享授权已变化，请重新选择话题")
            question = None
            if entry.reply_message_id is not None and selection(entry.text)[0]:
                raise MessageConflict("请选择一条问候或一个话题")
            if entry.reply_message_id is not None:
                question = companionship.desktop_question(db, agent, room.id, entry.reply_message_id)
                if not question or companionship.allowed(db, question[0], policy) not in (None, "quiet_hours"):
                    raise MessageConflict("desktop_question_unavailable")
            receipt = self._append(db, room, event, question[1] if question else None, digest, desktop_owner=True)
            on_desktop_message(db, agent, policy, db.get_one(Message, receipt.message_id), question)
            if question:
                associate(db, agent, db.get_one(RunIdentity, receipt.run_id), db.get_one(ReplyRun, receipt.run_id),
                          db.get_one(Message, receipt.message_id), question[1], desktop=True)
            return receipt

    def submit_task_in(self,db,task,*,proactive=False):
        agent = identity.agent(db)
        home = db.get_one(Workspace, agent.home_workspace_id)
        if not home.enabled or not agent.enabled:
            raise MessageConflict("companion_workspace_inactive")
        room = db.get_one(Room, home.home_room_id, with_for_update=True)
        event = InboundMessage(
            bot_id=room.bot_id, kind="direct", conversation_key=room.conversation_key,
            message_id=("outreach/" if proactive else "task/") + task.request_id,
            sender_id="companion-scheduler" if proactive else "settings-operator",
            display_name="本机任务", text=task.instruction,
        )
        digest = timeline.fingerprint(event)
        previous = timeline.repeated(db, room, event, digest)
        if previous:
            if db.get_one(RuntimeTask, previous.run_id).required_tool != task.required_tool:
                raise MessageConflict("task_requirement_conflict")
            return previous
        receipt = self._append(db, room, event, None, digest)
        if proactive:
            db.get_one(ReplyRun,receipt.run_id).reason="proactive"
        db.get_one(RuntimeTask, receipt.run_id).required_tool = task.required_tool
        return receipt

    def receive_qq(self, db, event: QQMessage):
        binding = "绑定小鱼 " in event.text
        # Keep the one-time proof out of messages, quoted previews, logs and model inputs.
        code = event.text.removeprefix("绑定小鱼 ").strip() if event.text.startswith("绑定小鱼 ") else ""
        if binding or (event.quoted_text and "绑定小鱼 " in event.quoted_text):
            event = event.model_copy(update={"text": "〔主人绑定请求〕" if binding else event.text, "quoted_text": None})
        control = identity.agent(db, edit=binding)
        room = timeline.room_for_update(db, event, "qq")
        quoted = qq.referenced(db, room.id, event.quoted_ref)
        previous = timeline.by_external(db, room.id, event.message_id)
        if previous is None and event.platform_ref:
            previous = qq.referenced(db, room.id, event.platform_ref)
        if previous:
            if previous.role != "user" or previous.sender_id != event.sender_id:
                raise MessageConflict("qq_message_identity_conflict")
            # Ingress is serialized by the room lock. Workers never claim a skipped run.
            run = db.scalars(select(ReplyRun).filter_by(trigger_id=previous.id)).one()
            new_quote = previous.reply_to is None and quoted is not None
            previous.platform_ref = previous.platform_ref or event.platform_ref
            previous.quoted_ref = previous.quoted_ref or event.quoted_ref
            previous.reply_to = previous.reply_to or (quoted.external_id if quoted else None)
            previous.quoted_text = previous.quoted_text or event.quoted_text
            previous.mentions = sorted(set(previous.mentions) | set(event.mentions))
            if (new_quote and not binding and run.reason != "owner_binding" and room.kind == "direct"
                    and event.c2c_user_openid == event.sender_id == room.direct_peer == room.conversation_key):
                audit = db.get(RunIdentity, run.id)
                if audit and audit.official_direct and audit.owner_match:
                    self._owner_activity(db, audit, previous, run, quote_update=True)
                    associate(db, control, audit, run, previous, quoted, late=True)
            respond, reason = reply_decision(event, quoted.role if quoted else None)
            if not binding and respond and run.status == RunStatus.SKIPPED and run.reason == "group_observed":
                run.reason, run.available_at = reason, now()
                jobs.transition(db, run, RunStatus.QUEUED)
            return Receipt(conversation_id=room.id, message_id=previous.id, run_id=run.id, status=run.status, duplicate=True)
        return self._append(db, room, event, quoted, None, control_request=binding,
                            pairing=(control, code) if binding else None, platform_ref=event.platform_ref,
                            quoted_ref=event.quoted_ref, quoted_text=event.quoted_text)

    def _append(self, db, room, event, quoted, digest, control_request=False, pairing=None, desktop_owner=False, **extra):
        respond, reason = reply_decision(event, quoted.role if quoted else None)
        if room.channel == "companion":
            reason = "desktop_chat" if desktop_owner else "local_task"
        if control_request:
            respond, reason = False, "owner_binding"
        status = RunStatus.QUEUED if respond else RunStatus.SKIPPED
        msg = timeline.append(db, room, external_id=event.message_id, role="user", sender_id=event.sender_id,
                              display_name=event.display_name, text=event.text, mentions=event.mentions,
                              reply_to=quoted.external_id if quoted else event.reply_to, input_hash=digest,
                              sent_at=event.sent_at or now(), **extra)
        run = ReplyRun(room_id=room.id, trigger_id=msg.id, status=status, reason=reason, available_at=now())
        db.add(run)
        db.flush()
        official = (room.channel == "qq" and room.kind == "direct" and event.c2c_user_openid == event.sender_id
                    and room.direct_peer == room.conversation_key == event.sender_id)
        audit = identity.identify(db, room, run, event, official, desktop_owner=desktop_owner)
        if pairing:
            finish_pairing(db, pairing[0], audit, room.bot_id, pairing[1])
        if official and audit.owner_match and not control_request:
            self._owner_activity(db, audit, msg, run)
        if not control_request and (desktop_owner or (official and audit.owner_match)):
            associate(db, identity.agent(db), audit, run, msg, quoted, desktop=desktop_owner)
        if official and not control_request and not companion_topics.pin(db, run.id):
            extract(db, audit, msg)
        jobs.transition(db, run, status)
        return Receipt(conversation_id=room.id, message_id=msg.id, run_id=run.id, status=status)

    def _owner_activity(self, db, audit, msg, run, *, quote_update=False):
        def on_answer():
            if self.emotions:
                self.emotions.optional_signal(db, run, "companion_answer", msg.id, msg.received_at)
        on_owner_message(db, audit, msg, on_answer, quote_update=quote_update)

    def qq_status(self):
        with self.sessions() as db:
            return qq.connection_view(db, self.qq_app_id)

    def rooms(self, after, limit, channel=None, *, private_content=True):
        with self.sessions() as db:
            return monitor.rooms(db, after, limit, channel, private_content=private_content)

    def messages(self, room_id, after, limit, *, private_content=True):
        with self.sessions() as db:
            return monitor.messages(db, room_id, after, limit, private_content=private_content)

    def run(self, run_id, *, private_content=True):
        with self.sessions() as db:
            return monitor.run(db, run_id, private_content=private_content)

    def events(self, after):
        with self.sessions() as db:
            return monitor.events(db, after)
