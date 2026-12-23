import asyncio
import logging
from contextlib import asynccontextmanager
from threading import Event, Thread

from fastapi import FastAPI
from sqlalchemy import text

from app.api.pet_expression import pet_expression_routes
from app.service.pet_expression import PetExpressions
from app.service.pet_preview import PreviewDesktop, PreviewExpressions
from app.api.desktop import desktop_routes
from app.api.emotions import emotion_routes
from app.api.emotion_dialogue import dialogue_routes
from app.service.emotion_events import EmotionEvents
from app.service.dialogue_lab import DialogueLab
from app.core.desktop_assets import AVATAR
from app.service.emotion_console import EmotionConsole
from app.api.companionship import companion_routes
from app.api.memory import memory_routes
from app.api.delegations import delegation_routes
from app.api.routes import bearer, routes, settings_auth
from app.api.runtime import runtime_routes
from app.api.settings import settings_routes
from app.api.qq_events import message as qq_message
from app.core.config import Settings
from app.core.db import connect
from app.core.version import SERVICE_SCHEMAS, build_id, release_version
from app.service.chat import ChatService
from app.service.companion_scheduler import CompanionScheduler
from app.service.perception import Perception
from app.service.preference_memory import MemoryEngine
from app.service.memory_backup import MemoryArchives
from app.service.desktop import Desktop
from app.service.delegations import Delegations
from app.skills.tools import ToolRegistry
from app.stores.dsh_adapter import DshAdapter
from app.service.agent_settings import AgentSettings
from app.service.monitor_sessions import MonitorSessions
from app.service.replies import ReplyService
from app.service.runtime_tasks import RuntimeTasks
from app.service.qq_connection import QQListener
from app.stores.kimi import Kimi
from app.stores.qq import QQClient


def worker(replies, stop: Event):
    log = logging.getLogger(__name__)
    while not stop.is_set():
        try:
            if not replies.step():
                stop.wait(.25)
        except Exception as error:
            log.error("Reply worker iteration failed (%s)", type(error).__name__)
            stop.wait(1)


def create_app(settings: Settings | None = None, *, model=None, start_worker=True, external_adapter=None, pet_studio=False,
               local_maintenance=False, qq_factory=None, window_factory=None, screen=None) -> FastAPI:
    if window_factory is None:
        from app.stores.pet_window import PetWindow
        window_factory = PetWindow
    if screen is None:
        from app.stores.mac_screen import LocalScreen
        screen = LocalScreen()
    settings = settings or Settings.load()
    if pet_studio and (start_worker or settings.qq_app_id or settings.qq_app_secret):
        raise ValueError('开发桌宠需要关闭工作线程和 QQ 渠道')
    engine, sessions = connect(settings.database_url)
    gateway = model or Kimi(settings.base_url, settings.api_key, settings.model)
    qq_client = (qq_factory or QQClient)(settings.qq_app_id, settings.qq_app_secret) if settings.qq_app_id else None
    chat = ChatService(sessions, settings.qq_app_id)
    delegated = Delegations(sessions, external_adapter or DshAdapter(settings.dsh_directory))
    registry = ToolRegistry(external=(delegated.tool,))
    replies = ReplyService(sessions, gateway, qq_client,registry=registry,delegations=delegated)

    archives = MemoryArchives(sessions)
    preferences = MemoryEngine(sessions, settings.qq_app_id)
    window = window_factory(settings.pet_directory)
    studio = PetExpressions(sessions) if pet_studio else None
    desktop = Desktop(sessions, settings.qq_app_id, window, expressions=studio, chat=None if pet_studio else chat)
    scheduler = CompanionScheduler(sessions,chat,qq_client,window,settings.qq_app_id)
    perception = Perception(sessions,settings.qq_app_id,screen,gateway)

    @asynccontextmanager
    async def lifespan(app):
        stop = Event()
        threads = [Thread(target=worker, args=(replies, stop), name=f"fish-replies-{i}", daemon=True) for i in range(2)]
        threads.append(Thread(target=archives.worker, args=(stop,), name="fish-memory-backups", daemon=True))
        threads.append(Thread(target=scheduler.worker, args=(stop,), name="fish-companion", daemon=True))
        if qq_client:
            listener = QQListener(sessions, qq_client, chat, qq_message)
            threads.append(Thread(target=listener.run, args=(stop,), name="fish-qq", daemon=True))
        try:
            with engine.connect() as conn:
                revision = conn.scalar(text("SELECT version_num FROM alembic_version"))
                if revision not in SERVICE_SCHEMAS:
                    raise RuntimeError("Run alembic upgrade head before starting the service")
                if start_worker and revision != "0015_companion_cognition":
                    raise RuntimeError("请先升级第五阶段独立数据库，或使用与当前数据库对应的冻结版本")
                sessions.configure(info={"routing_ready": revision in {"0014_companion_routing", "0015_companion_cognition"}})
                app.state.schema_revision = revision
            if revision in {"0011_emotion_console", "0012_emotion_dialogue", "0013_companion_topics", "0014_companion_routing", "0015_companion_cognition"} and not getattr(app.state, "emotion_routes", False):
                console = EmotionConsole(sessions, environment=getattr(app.state, "emotion_environment", "production"))
                console.pet_lab_available = revision in {'0012_emotion_dialogue', '0013_companion_topics', '0014_companion_routing', '0015_companion_cognition'}
                console.pet_lab_preview = not pet_studio
                console.dialogue_available = revision in {"0012_emotion_dialogue", "0013_companion_topics", "0014_companion_routing", "0015_companion_cognition"}
                app.include_router(emotion_routes(console, bearer(settings.admin_token, monitors), edit_settings,
                                                  AVATAR / "desktop/right-peek.png"))
                app.state.emotion_routes = True
                app.openapi_schema = None
            if revision in {"0012_emotion_dialogue", "0013_companion_topics", "0014_companion_routing", "0015_companion_cognition"} and replies.runtime.emotions is None:
                replies.runtime.emotions = EmotionEvents(sessions)
                chat.emotions = preferences.emotions = replies.runtime.emotions
                lab_studio = studio or PreviewExpressions(sessions)
                lab_desktop = desktop
                if not studio:
                    desktop.expressions = PetExpressions(sessions, live=True)
                    preview_name = 'rc1-preview' if settings.pet_directory.name == 'rc1' else 'emotion-preview'
                    lab_desktop = PreviewDesktop(lab_studio, window_factory(settings.pet_directory.parent / preview_name))
                    app.include_router(desktop_routes(lab_desktop, edit_settings, preview=True))
                app.state.dialogue_lab = DialogueLab(sessions, gateway, lab_studio, public_persona=not pet_studio)
                app.include_router(pet_expression_routes(lab_studio, lab_desktop, edit_settings, AVATAR, preview=not pet_studio))
                app.include_router(dialogue_routes(replies.runtime.emotions, app.state.dialogue_lab, edit_settings))
                app.openapi_schema = None
            if revision in {"0014_companion_routing", "0015_companion_cognition"}:
                replies.runtime.proactive_gate = desktop.proactive_gate = scheduler.routing.gate
            for thread in threads:
                if start_worker or (local_maintenance and thread.name == "fish-memory-backups"):
                    thread.start()
            yield
        finally:
            stop.set()
            for thread in threads:
                if thread.is_alive():
                    await asyncio.to_thread(thread.join)
            if qq_client:
                qq_client.close()
            if getattr(app.state, 'dialogue_lab', None):
                app.state.dialogue_lab.shutdown()
            perception.clear()
            gateway.close()
            engine.dispose()

    app = FastAPI(title="小肥鱼陪伴服务", version=release_version(), lifespan=lifespan)
    app.state.build = build_id()
    # The native composition root uses the same services and identity checks as HTTP clients.
    app.state.desktop_service = desktop
    app.state.companion_service = scheduler
    app.state.database_sessions = sessions
    monitors = MonitorSessions(sessions, settings.admin_token, settings.settings_token)
    edit_settings = settings_auth(settings.settings_token, monitors)
    app.state.monitor_sessions = monitors
    app.state.edit_settings = edit_settings
    app.include_router(routes(chat, settings.ingest_token, settings.admin_token, monitors, settings.settings_token))
    tasks = RuntimeTasks(sessions, registry, gateway, delegated)
    app.include_router(delegation_routes(delegated,edit_settings))
    app.include_router(memory_routes(preferences,archives,edit_settings))
    app.include_router(companion_routes(scheduler,perception,edit_settings,settings.admin_token,monitors))
    app.include_router(desktop_routes(desktop,edit_settings))
    app.include_router(runtime_routes(chat, tasks, settings.admin_token, monitors, edit_settings))
    app.include_router(settings_routes(AgentSettings(sessions, settings.qq_app_id), edit_settings))
    return app
