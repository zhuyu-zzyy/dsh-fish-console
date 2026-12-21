"""Small local views over the existing identity, chat, billing and memory records."""
from datetime import datetime, time, timedelta
from app.crud import mac_center


class MacCenter:
    def __init__(self, sessions, app_id):
        self.sessions = sessions
        self.app_id = app_id

    def binding(self):
        with self.sessions() as db:
            return mac_center.binding(db, self.app_id)

    def today(self):
        # Use both local midnights; the day may have 23 or 25 hours.
        today = datetime.now().date()
        start = datetime.combine(today, time.min).astimezone()
        end = datetime.combine(today + timedelta(days=1), time.min).astimezone()
        with self.sessions() as db:
            return {"date": today, **mac_center.totals(db, start, end)}

    def recent(self, recalled):
        with self.sessions() as db:
            return [dict(r) for r in mac_center.recent_runs(db, recalled=recalled)]

    def rooms(self, scope, after, limit):
        with self.sessions() as db:
            return [
                {**r, "conversation_key": f"会话 #{r['id']}"}
                for r in mac_center.rooms(db, self.app_id, scope, after, limit)
            ]
