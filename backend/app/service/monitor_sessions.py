from datetime import timedelta
import hmac
import re
import secrets

from app.crud import monitor_sessions
from app.utils.clock import now


REMEMBER_SECONDS = 30 * 24 * 60 * 60
SESSION_SECONDS = 12 * 60 * 60
LAUNCH_SECONDS = 60
REVEAL_SECONDS = 5 * 60


class MonitorSessions:
    def __init__(self, sessions, admin_token: str, settings_token: str = ""):
        self.sessions = sessions
        self.key = admin_token.encode()
        self.has_settings = bool(settings_token)
        self.local_key = hmac.digest(self.key, b"fish-local-console\0" + settings_token.encode(), "sha256")

    def _digest(self, value, purpose, binding=""):
        if purpose == "monitor":
            # Preserve read-only sessions created before launcher sign-in.
            return hmac.digest(self.key, b"fish-monitor-session\0" + value.encode(), "sha256").hex()
        payload = "\0".join((purpose, binding, value)).encode()
        return hmac.digest(self.local_key, payload, "sha256").hex()

    def _issue(self, db, purpose, seconds, binding=""):
        value = secrets.token_urlsafe(32)
        monitor_sessions.create(db, self._digest(value, purpose, binding), now() + timedelta(seconds=seconds))
        return value

    def _revoke(self, db, value, purpose, binding=""):
        if value and len(value) == 43:
            monitor_sessions.revoke(db, self._digest(value, purpose, binding))

    def _active(self, db, value, purpose, binding=""):
        return bool(value and len(value) == 43 and monitor_sessions.active(db, self._digest(value, purpose, binding)))

    def issue(self, remember: bool, previous: str | None = None) -> str:
        with self.sessions.begin() as db:
            self._revoke(db, previous, "monitor")
            return self._issue(db, "monitor", REMEMBER_SECONDS if remember else SESSION_SECONDS)

    def active(self, value: str | None) -> bool:
        if not value:
            return False
        with self.sessions() as db:
            return self._active(db, value, "monitor")

    def launch_ticket(self):
        """Called by the signed-in Mac user's launcher, directly on the local database."""
        with self.sessions.begin() as db:
            return self._issue(db, "launch", LAUNCH_SECONDS)

    def _manager_id(self, cookie, browser):
        value, sep, signature = (cookie or "").partition(".")
        if (not self.has_settings or not re.fullmatch("[0-9a-f]{64}", browser) or not sep
                or len(value) != 43 or not signature.isascii()):
            return None
        expected = self._digest(value, "browser", browser)
        return value if secrets.compare_digest(signature, expected) else None

    def redeem(self, ticket, previous_reader, previous_manager, browser):
        if self.has_settings and not re.fullmatch("[0-9a-f]{64}", browser):
            return None
        with self.sessions.begin() as db:
            if len(ticket) != 43 or not monitor_sessions.consume(db, self._digest(ticket, "launch")):
                return None
            self._revoke(db, previous_reader, "monitor")
            self._revoke(db, (previous_manager or "").partition(".")[0], "settings")
            reader = self._issue(db, "monitor", REMEMBER_SECONDS)
            manager = None
            if self.has_settings:
                value = self._issue(db, "settings", REMEMBER_SECONDS)
                manager = value + "." + self._digest(value, "browser", browser)
            return reader, manager

    def manages(self, cookie, browser):
        value = self._manager_id(cookie, browser)
        if not value:
            return False
        with self.sessions() as db:
            return self._active(db, value, "settings")

    def reveal(self, cookie, browser):
        manager = self._manager_id(cookie, browser)
        with self.sessions.begin() as db:
            if not self.has_settings or not self._active(db, manager, "settings"):
                return None
            return self._issue(db, "private-view", REVEAL_SECONDS, manager)

    def can_reveal(self, cookie, grant, browser):
        manager = self._manager_id(cookie, browser)
        if not manager or not grant:
            return False
        with self.sessions() as db:
            return self._active(db, manager, "settings") and self._active(db, grant, "private-view", manager)

    def hide(self, cookie, grant, browser):
        manager = self._manager_id(cookie, browser)
        if manager and grant:
            with self.sessions.begin() as db:
                self._revoke(db, grant, "private-view", manager)

    def revoke(self, value=None, manager=None):
        with self.sessions.begin() as db:
            self._revoke(db, value, "monitor")
            self._revoke(db, (manager or "").partition(".")[0], "settings")
