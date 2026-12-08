import asyncio
import logging
from contextlib import asynccontextmanager
from threading import Event, Thread

from fastapi import FastAPI
from sqlalchemy import text

from app.api.desktop import desktop_routes
from app.api.companionship import companion_routes
from app.api.memory import memory_routes
from app.api.delegations import delegation_routes
from app.api.routes import routes, settings_auth
from app.api.runtime import runtime_routes
from app.api.settings import settings_routes
from app.api.qq_events import message as qq_message
from app.core.config import Settings
from app.core.db import connect
from app.core.version import SERVICE_SCHEMAS, build_id, release_version
from app.service.chat import ChatService
from app.service.companion_scheduler import CompanionScheduler
from app.service.perception import Perception
from app.stores.mac_screen import LocalScreen
from app.service.preference_memory import MemoryEngine
from app.service.memory_backup import MemoryArchives
from app.service.desktop import Desktop
from app.stores.pet_window import PetWindow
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


def create_app(settings: Settings | None = None, *, model=None, start_worker=True, external_adapter=None) -> FastAPI:
    settings = settings or Settings.load()
    engine, sessions = connect(settings.database_url)
    gateway = model or Kimi(settings.base_url, settings.api_key, settings.model)
    qq_client = QQClient(settings.qq_app_id, settings.qq_app_secret) if settings.qq_app_id else None
    chat = ChatService(sessions, settings.qq_app_id)
    delegated = Delegations(sessions, external_adapter or DshAdapter(settings.dsh_directory))
    registry = ToolRegistry(external=(delegated.tool,))
    replies = ReplyService(sessions, gateway, qq_client,registry=registry,delegations=delegated)

    archives = MemoryArchives(sessions)
    window = PetWindow(settings.pet_directory)
    scheduler = CompanionScheduler(sessions,chat,qq_client,window,settings.qq_app_id)
    perception = Perception(sessions,settings.qq_app_id,LocalScreen(),gateway)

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
                app.state.schema_revision = revision
            if start_worker:
                for thread in threads:
                    thread.start()
            yield
        finally:
            stop.set()
            for thread in threads:
                if thread.is_alive():
                    await asyncio.to_thread(thread.join)
            if qq_client:
                qq_client.close()
            perception.clear()
            gateway.close()
            engine.dispose()

    app = FastAPI(title="小肥鱼陪伴服务", version=release_version(), lifespan=lifespan)
    app.state.build = build_id()
    monitors = MonitorSessions(sessions, settings.admin_token, settings.settings_token)
    edit_settings = settings_auth(settings.settings_token, monitors)
    app.include_router(routes(chat, settings.ingest_token, settings.admin_token, monitors, settings.settings_token))
    tasks = RuntimeTasks(sessions, registry, gateway, delegated)
    app.include_router(delegation_routes(delegated,edit_settings))
    app.include_router(memory_routes(MemoryEngine(sessions,settings.qq_app_id),archives,edit_settings))
    app.include_router(companion_routes(scheduler,perception,edit_settings,settings.admin_token,monitors))
    app.include_router(desktop_routes(Desktop(sessions,settings.qq_app_id,window),edit_settings))
    app.include_router(runtime_routes(chat, tasks, settings.admin_token, monitors, edit_settings))
    app.include_router(settings_routes(AgentSettings(sessions, settings.qq_app_id), edit_settings))
    return app
