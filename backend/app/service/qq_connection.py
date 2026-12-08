import logging

from pydantic import ValidationError

from app.crud import qq
from app.domain.conversation import MessageConflict
from app.stores.qq import QQError
from app.stores.qq_gateway import GatewayError, listen
from app.utils.clock import now


log = logging.getLogger(__name__)


class QQListener:
    def __init__(self, sessions, client, chat, adapt):
        self.sessions, self.client = sessions, client
        self.chat, self.adapt = chat, adapt
        self.app_id = client.app_id
        self.self_id = None

    def state(self, state, error=None, **fields):
        with self.sessions.begin() as db:
            qq.record_state(db, self.app_id, state, error, **fields)

    def dispatch(self, frame):
        name = frame.get("t", "")
        data = frame.get("d") or {}
        fields = {"sequence": frame["s"]} if isinstance(frame.get("s"), int) else {}
        error = None
        with self.sessions.begin() as db:
            if name == "READY":
                session = data.get("session_id")
                if not session:
                    raise GatewayError("qq_ready_missing_session", reset=True)
                self.self_id = (data.get("user") or {}).get("id")
                fields.update(session_id=session, self_id=self.self_id)
            elif name != "RESUMED":
                try:
                    event = self.adapt(name, data, self.app_id, self.self_id)
                    if event:
                        with db.begin_nested():
                            self.chat.receive_qq(db, event)
                except (KeyError, ValueError, ValidationError, MessageConflict) as problem:
                    # Never log raw QQ dispatches: message_scene.ext may contain an auth token.
                    error = "qq_invalid_dispatch_" + type(problem).__name__
                    log.warning("QQ dispatch %s was not processed (%s)", name, error)
            fields.update(last_event=name, last_event_at=now())
            qq.record_state(db, self.app_id, "ready", error, **fields)

    def run(self, stop):
        while not stop.is_set():
            try:
                with qq.single_reader(self.sessions, self.app_id) as acquired:
                    if acquired:
                        self.connections(stop)
                        return
            except Exception as problem:
                log.warning("QQ reader unavailable (%s)", type(problem).__name__)
            stop.wait(3)

    def connections(self, stop):
        delay = 1
        try:
            while not stop.is_set():
                with self.sessions() as db:
                    checkpoint = qq.checkpoint(db, self.app_id)
                self.self_id = checkpoint[2]
                self.state("connecting")
                try:
                    listen(self.client, checkpoint, self.dispatch, lambda: self.state("ready"), stop)
                except (QQError, GatewayError, OSError, TimeoutError) as error:
                    code = str(error) if isinstance(error, (QQError, GatewayError)) else type(error).__name__
                    clear = {"session_id": None, "sequence": None} if getattr(error, "reset", False) else {}
                    self.state("reconnecting", code, **clear)
                    log.warning("QQ connection retry (%s)", code)
                    delay = 60 if getattr(error, "slow", False) else min(45, delay * 2)
                    stop.wait(delay)
        finally:
            self.state("stopped")
