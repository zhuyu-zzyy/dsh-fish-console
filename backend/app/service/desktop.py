"""Project live runtime events onto an explicitly selected desktop audience."""

from datetime import datetime
from time import monotonic
from sqlalchemy import select
from app.crud import companion_topics as links
from app.models.chat import ReplyRun, Outbox
from app.models.runtime import RuntimeEvent
from app.crud import desktop, identity, runtime, companionship
from app.schemas.desktop import PetOptions, stored_appearance
from app.utils.clock import now


class DesktopConflict(ValueError):
    pass


class Desktop:
    def __init__(self, sessions, app_id, window, expressions=None, *, chat=None):
        self.proactive_gate = None
        self.chat = chat
        self.expressions = expressions
        self.sessions, self.app_id, self.window = sessions, app_id, window

    def window_state(self):
        return self.window.status()

    def state(self):
        with self.sessions() as db:
            result = desktop.context(db, self.app_id)
        return {**result, "window": self.window_state()}

    def save(self, edit):
        with self.sessions.begin() as db:
            agent = identity.agent(db)
            row = desktop.preferences(db, edit=True)
            if edit.revision != row.revision:
                raise DesktopConflict("设置已变化，请重新读取")
            options = PetOptions.model_validate(stored_appearance(row.options)).model_dump()
            if hasattr(edit, "options"):
                old_source = options["source"]
                options = edit.options.model_dump()
                if options["source"] == "owner_qq":
                    if not desktop.context(db, self.app_id)["owner_room"]:
                        raise DesktopConflict("尚无已绑定的本人 QQ 私聊")
                    if (
                        old_source == "owner_qq"
                        and row.owner_generation != agent.owner_generation
                    ):
                        raise DesktopConflict(
                            "本人绑定已变化，请先切回陪伴主会话，再授权新的本人私聊"
                        )
                    row.owner_generation = agent.owner_generation
                else:
                    row.owner_generation = None
            elif hasattr(edit, "appearance"):
                options.update(edit.appearance.model_dump())
            else:
                if row.imported:
                    raise DesktopConflict("旧版桌宠偏好已经导入")
                row.imported = True
                if edit.position is not None:
                    row.initial_position = edit.position.model_dump()
                options.update(
                    edit.model_dump(exclude={"revision", "position"}, exclude_none=True)
                )
            row.options = options
            row.revision += 1
            return row.revision

    def caption(self, receipt):
        with self.sessions.begin() as db:
            ctx = desktop.context(db, self.app_id)
            if (ctx["owner_generation"] != receipt.owner_generation
                    or not links.pin(db, receipt.run_id)
                    or not desktop.permitted_run(db, receipt.run_id, ctx, local_input=True)):
                raise DesktopConflict("字幕所属会话已不可见")
            db.get_one(ReplyRun, receipt.run_id, with_for_update=True)
            out = db.get(Outbox, receipt.run_id)
            if not out or out.delivered_message_id != receipt.message_id:
                raise DesktopConflict("字幕消息不匹配")
            if not db.scalar(select(RuntimeEvent.id).filter_by(run_id=receipt.run_id, kind="desktop.captioned")):
                runtime.emit(db, receipt.run_id, "desktop.captioned", message_id=receipt.message_id, surface="pet")

    def live(self):
        return DesktopFeed(self)


class DesktopFeed:
    def __init__(self, service):
        self.service = service
        self.expression = service.expressions.connection() if service.expressions else None
        self.studio_only = bool(self.expression and not service.expressions.live)
        self.stamp = None
        self.after = 0
        self.runs = {}
        self.last_poll = monotonic()

    def collect(self):
        with self.service.sessions() as db:
            ctx = desktop.context(db, self.service.app_id)
            stamp = (
                ctx["revision"],
                ctx["role_id"],
                ctx["role_version"],
                ctx["agent_revision"],
                ctx["owner_generation"],
                ctx["selected_room"],
                ctx["active"],
                ctx["chat_enabled"],
            )
            current = monotonic()
            interrupted = current - self.last_poll > 5
            self.last_poll = current
            if stamp != self.stamp or interrupted:
                self.stamp = stamp
                self.after = desktop.latest(db)
                self.runs.clear()
                packets = [
                    {
                        "kind": "bind",
                        "revision": ctx["revision"],
                        "options": ctx["options"],
                        "name": ctx["name"],
                        "role_version": ctx["role_version"],
                        "initial_position": ctx["initial_position"],
                        "chat_enabled": bool(self.service.chat and ctx["chat_enabled"] and not self.studio_only),
                        "owner_generation": ctx["owner_generation"],
                        "chat_scope": [ctx["owner_generation"], ctx["role_id"], ctx["role_version"], ctx["home_room"]],
                    }
                ]
                return self.expression.collect(db, ctx, packets, True) if self.expression else packets
            packets = []
            for item in runtime.events(db, self.after, limit=100):
                self.after = item["id"]
                key, kind, data = item["run_id"], item["kind"], item["data"]
                # An OS suspend or a stalled client must not turn backlog into speech.
                if (now() - datetime.fromisoformat(item["at"])).total_seconds() > 5:
                    self.runs.pop(key, None)
                    continue
                if self.studio_only and (ctx['options']['source'] != 'home' or kind.startswith('companion.')):
                    continue
                if kind in {"companion.pet_start","companion.pet_text"}:
                    task=companionship.run_task(db,key)
                    if task and task.target=="pet" and task.state=="pet_pending" and ctx["active"] and task.room_id==ctx["owner_room"]:
                        if not companionship.allowed(db,task,companionship.policy(db)) and not (
                                self.service.proactive_gate and self.service.proactive_gate(db, task)):
                            event={"kind":"activity","id":item["id"],"at":item["at"],"run":key,"selected":True,"proactive":True,
                                   "state":"started" if kind=="companion.pet_start" else "completed"}
                            if kind=="companion.pet_text":
                                event.update(desktop.proactive_caption(db, key))
                            packets.append(event)
                    continue
                if kind == "agent.started" or (
                    kind == "task.state" and data.get("state") == "pending"
                ):
                    selected = desktop.permitted_run(db, key, ctx, local_input=not self.studio_only)
                    if not selected and not (
                        not self.studio_only and ctx["active"] and ctx["options"]["other_status"]
                    ):
                        continue
                    self.runs[key] = selected
                if key not in self.runs:
                    continue
                visible = self.runs[key]
                state = {
                    "agent.started": "started",
                    "model.requested": "model",
                    "tool.called": "tool",
                    "tool.completed": "tool_done",
                    "final.reply": "generated",
                }.get(kind)
                if kind == "task.state" and data.get("state") in {
                    "failed",
                    "cancelled",
                    "timed_out",
                }:
                    state = data["state"]
                delivered = kind == "reply.status" and data.get("status") in {
                    "qq_accepted",
                    "local_completed",
                }
                if delivered:
                    state = "completed"
                if kind == "reply.status" and data.get("status") in {
                    "failed",
                    "delivery_unknown",
                    "delivery_failed",
                }:
                    state = "failed"
                if not state:
                    continue
                event = {
                    "kind": "activity",
                    "id": item["id"],
                    "at": item["at"],
                    "run": key,
                    "state": state,
                    "selected": visible,
                }
                if delivered and visible and desktop.permitted_run(db, key, ctx, local_input=not self.studio_only):
                    value = desktop.delivered_text(db, key)
                    if value:
                        event["text"] = value
                        if links.pin(db, key):
                            event["message_id"] = db.get_one(Outbox, key).delivered_message_id
                if state in {"failed", "cancelled", "timed_out", "completed"}:
                    self.runs.pop(key, None)
                packets.append(event)
            return self.expression.collect(db, ctx, packets, False) if self.expression else packets
