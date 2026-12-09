from app.crud import emotion_console, emotion_life, emotions, identity
from app.service.emotions import EmotionConflict


class LifeSettings:
    def __init__(self, sessions, clock):
        self.sessions, self.clock = sessions, clock

    def schedule(self, edit=None):
        with self.sessions.begin() as db:
            role = identity.agent(db).role_id
            emotion_console.policy(db, edit=edit is not None)
            rev, value = emotion_life.schedule(db, role)
            if edit is not None:
                if edit.role_id != role or edit.revision != rev:
                    raise EmotionConflict("角色或作息版本已变化，请刷新")
                if edit.schedule != value:
                    value, rev = edit.schedule, rev + 1
                    emotion_console.audit(db, role, None, self.clock(), "life_schedule",
                                          {"schedule": value.model_dump(), "revision": rev})
            return {"role_id": role, "revision": rev, "schedule": value}

    def sources(self, key, edit=None):
        with self.sessions.begin() as db:
            emotion_console.policy(db, edit=edit is not None)
            scope = (emotions.resolve_scope(db, int(key[4:])) if key.startswith("run-") and key[4:].isdecimal()
                     else emotion_console.select_scope(db, key))
            stamp = emotion_console.stamp(scope)
            rev, value, since = emotion_life.sources(db, scope)
            if edit is not None:
                if edit.stamp != stamp or edit.revision != rev:
                    raise EmotionConflict("作用域或授权已变化，请刷新")
                if scope.audience != "owner_direct" and any(edit.options.model_dump().values()):
                    raise PermissionError("记忆确认与回访答复仅接受已绑定的本人私聊")
                if value != edit.options:
                    value, rev, since = edit.options, rev + 1, self.clock()
                    emotion_console.audit(db, scope.role_id, None, since, "life_sources",
                                          {"stamp": stamp, "revision": rev, "options": value.model_dump()})
            return {"stamp": stamp, "revision": rev, "options": value, "since": since, "audience": scope.audience}
