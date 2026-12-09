"""Synthetic window with its own device credential, preferences and event cursor."""
from threading import RLock
from types import SimpleNamespace

from app.crud import identity
from app.crud import emotion_console as console
from app.schemas.desktop import PetOptions
from app.service.desktop import DesktopConflict
from app.service.pet_expression import PetExpressions


class PreviewExpressions(PetExpressions):
    def selection(self, db):
        return None

    def identity(self, db, ctx):
        agent = identity.agent(db)
        policy = console.policy(db)
        if not agent.enabled or not policy.enabled:
            return None, None
        return SimpleNamespace(role_id=agent.role_id), f"lab.{agent.role_id}.{agent.revision}.{policy.revision}"

    def status(self):
        return {**super().status(), "synthetic_only": True}

    def follow(self, edit):
        if edit.enabled:
            raise PermissionError("实验窗口仅接收合成事件")
        return {"following": False}


class PreviewDesktop:
    def __init__(self, studio, window):
        self.studio, self.window = studio, window
        self.options = PetOptions(scale=50)
        self.revision = 1
        self.lock = RLock()

    def state(self):
        with self.lock:
            return {"options":self.options.model_dump(), "revision":self.revision, "window":self.window_state()}

    def window_state(self):
        return self.window.status()

    def save(self, edit):
        with self.lock:
            if edit.revision != self.revision:
                raise DesktopConflict("预览设置已改变")
            self.options = PetOptions(**edit.appearance.model_dump())
            self.revision += 1
            return self.revision

    def live(self):
        return PreviewFeed(self)


class PreviewFeed:
    def __init__(self, service):
        self.service = service
        self.expression = service.studio.connection()
        self.revision = None

    def collect(self):
        pet = self.service
        with pet.lock, pet.studio.sessions() as db:
            bind = self.revision != pet.revision
            self.revision = pet.revision
            packets = [{"kind":"bind", "name":"小肥鱼 · 模拟", "revision":self.revision,
                        "options":pet.options.model_dump(), "initial_position":None}] if bind else []
            return self.expression.collect(db, None, packets, bind)
