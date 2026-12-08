from sqlalchemy import select

from app.crud import jobs, timeline, monitor, qq
from app.domain.conversation import MessageConflict, reply_decision
from app.enums.chat import RunStatus
from app.models.chat import ReplyRun
from app.schemas.chat import InboundMessage, Receipt
from app.schemas.qq import QQMessage
from app.utils.clock import now


class ChatService:
    def __init__(self, sessions, qq_app_id=""):
        self.sessions = sessions
        self.qq_app_id = qq_app_id

    def receive(self, event: InboundMessage) -> Receipt:
        if event.message_id.startswith("fish-reply/"):
            raise MessageConflict("reserved_simulator_message_id")
        with self.sessions.begin() as db:
            room = timeline.room_for_update(db, event)
            digest = timeline.fingerprint(event)
            duplicate = timeline.repeated(db, room, event, digest)
            if duplicate:
                return duplicate
            quoted = timeline.by_external(db, room.id, event.reply_to)
            return self._append(db, room, event, quoted, digest)

    def receive_qq(self, db, event: QQMessage):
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
            previous.platform_ref = previous.platform_ref or event.platform_ref
            previous.quoted_ref = previous.quoted_ref or event.quoted_ref
            previous.reply_to = previous.reply_to or (quoted.external_id if quoted else None)
            previous.quoted_text = previous.quoted_text or event.quoted_text
            previous.mentions = sorted(set(previous.mentions) | set(event.mentions))
            respond, reason = reply_decision(event, quoted.role if quoted else None)
            if respond and run.status == RunStatus.SKIPPED and run.reason == "group_observed":
                run.reason, run.available_at = reason, now()
                jobs.transition(db, run, RunStatus.QUEUED)
            return Receipt(conversation_id=room.id, message_id=previous.id, run_id=run.id, status=run.status, duplicate=True)
        return self._append(db, room, event, quoted, None, platform_ref=event.platform_ref,
                            quoted_ref=event.quoted_ref, quoted_text=event.quoted_text)

    def _append(self, db, room, event, quoted, digest, **extra):
        respond, reason = reply_decision(event, quoted.role if quoted else None)
        status = RunStatus.QUEUED if respond else RunStatus.SKIPPED
        msg = timeline.append(db, room, external_id=event.message_id, role="user", sender_id=event.sender_id,
                              display_name=event.display_name, text=event.text, mentions=event.mentions,
                              reply_to=quoted.external_id if quoted else event.reply_to, input_hash=digest,
                              sent_at=event.sent_at or now(), **extra)
        run = ReplyRun(room_id=room.id, trigger_id=msg.id, status=status, reason=reason, available_at=now())
        db.add(run)
        db.flush()
        jobs.transition(db, run, status)
        return Receipt(conversation_id=room.id, message_id=msg.id, run_id=run.id, status=status)

    def qq_status(self):
        with self.sessions() as db:
            return qq.connection_view(db, self.qq_app_id)

    def rooms(self, after, limit, channel=None):
        with self.sessions() as db:
            return monitor.rooms(db, after, limit, channel)

    def messages(self, room_id, after, limit):
        with self.sessions() as db:
            return monitor.messages(db, room_id, after, limit)

    def run(self, run_id):
        with self.sessions() as db:
            return monitor.run(db, run_id)

    def events(self, after):
        with self.sessions() as db:
            return monitor.events(db, after)
