from datetime import timedelta
import hmac
import secrets

from app.crud import monitor_sessions
from app.utils.clock import now


REMEMBER_SECONDS = 30 * 24 * 60 * 60
SESSION_SECONDS = 12 * 60 * 60


class MonitorSessions:
    def __init__(self, sessions, admin_token: str):
        self.sessions = sessions
        self.key = admin_token.encode()

    def _digest(self, value: str) -> str:
        return hmac.digest(self.key, b"fish-monitor-session\0" + value.encode(), "sha256").hex()

    def issue(self, remember: bool, previous: str | None = None) -> str:
        value = secrets.token_urlsafe(32)
        lifetime = REMEMBER_SECONDS if remember else SESSION_SECONDS
        with self.sessions.begin() as db:
            if previous and len(previous) == 43:
                monitor_sessions.revoke(db, self._digest(previous))
            monitor_sessions.create(db, self._digest(value), now() + timedelta(seconds=lifetime))
        return value

    def active(self, value: str | None) -> bool:
        if not value or len(value) != 43:
            return False
        with self.sessions() as db:
            return monitor_sessions.active(db, self._digest(value))

    def revoke(self, value: str | None):
        if value and len(value) == 43:
            with self.sessions.begin() as db:
                monitor_sessions.revoke(db, self._digest(value))
