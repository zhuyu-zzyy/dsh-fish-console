"""Project one explicitly selected development audience and one temporary synthetic preview."""

from collections import deque
from datetime import timedelta
from secrets import token_urlsafe
from threading import RLock
from time import monotonic
from uuid import uuid4

from app.crud import desktop, emotions, emotion_dialogue
from app.crud import emotion_console as console
from app.crud import emotion_life
from app.emotion_engine import adaptation, engine, life
from app.service import life_lab
from app.models.chat import ReplyRun
from app.models.emotion import EmotionLog
from app.schemas.emotion_dialogue import Uses
from app.schemas.emotion import Anchor, EmotionEvent, Personality
from app.service.emotion_events import event_id
from app.service.emotions import EmotionConflict
from app.stores.expression_assets import inventory
from app.utils.clock import now


def face(snapshot):
    return {
        "mood": snapshot.mood,
        "energy": snapshot.energy,
        "reaction": snapshot.immediate.value,
        "strength": round(snapshot.intensity, 3),
    }


def life_face(anchor, traits, schedule=None):
    snapshot = engine.describe(anchor, traits, schedule)
    value = face(snapshot)
    if schedule and schedule.enabled:
        value["life"] = life.presentation(anchor, snapshot, schedule)
    return value


class PetExpressions:
    def __init__(self, sessions, *, live=False):
        self.sessions, self.live = sessions, live
        self.lock = RLock()
        self.epoch = self.sequence = self.run_counter = 0
        self.events = deque(maxlen=32)
        self.grant = self.preview = None

    def capabilities(self, assets):
        return inventory(assets)

    def selection(self, db):
        return desktop.context(db, "")

    def identity(self, db, ctx):
        if self.live:
            if not ctx["active"] or ctx["selected_room"] is None:
                return None, None
            if ctx["options"]["source"] == "owner_qq":
                _, scope = console.owner_scope(db, ctx["selected_room"])
            else:
                try:
                    scope = emotions.resolve_scope(db, None)
                except PermissionError:
                    scope = None
            if not scope or scope.room_id != ctx["selected_room"]:
                return None, None
            policy = console.policy(db)
            grant = emotion_dialogue.grant(db, console.stamp(scope)) if policy.enabled else None
            if not grant:
                return None, None
            uses = Uses.model_validate(grant.uses)
            if not (uses.pet and uses.saves):
                return None, None
            return scope, f"{grant.stamp}.{grant.revision}.{ctx['role_version']}.{policy.revision}"
        # The isolated studio may follow only its development home.
        if (
            not ctx["active"]
            or ctx["selected_room"] is None
            or ctx["options"]["source"] != "home"
        ):
            return None, None
        try:
            scope = emotions.resolve_scope(db, None)
        except PermissionError:
            return None, None
        if ctx["selected_room"] != scope.room_id:
            return None, None
        policy = console.policy(db)
        if not policy.enabled:
            return None, None
        return scope, f"{console.stamp(scope)}.{ctx['role_version']}.{policy.revision}"

    def drop(self):
        self.preview = None
        self.events.clear()
        self.epoch += 1

    def validate(self, stamp):
        while self.events and monotonic() - self.events[0]["wall"] > 5:
            self.events.popleft()
        if self.preview and (
            self.preview["stamp"] != stamp or monotonic() >= self.preview["expires"]
        ):
            self.drop()
        if self.grant and self.grant != stamp:
            self.grant = None
            self.epoch += 1

    def status(self):
        with self.sessions() as db, self.lock:
            _, stamp = self.identity(db, self.selection(db))
            self.validate(stamp)
            return {
                "scope": stamp,
                "following": bool(stamp and self.grant == stamp),
                "previewing": bool(self.preview),
            }

    def follow(self, edit):
        with self.sessions() as db, self.lock:
            _, stamp = self.identity(db, self.selection(db))
            if edit.enabled and (not stamp or edit.scope != stamp):
                raise PermissionError("当前选定的开发陪伴会话未授权")
            self.grant = stamp if edit.enabled else None
            self.drop()
            return {"following": bool(self.grant)}

    def put(self, kind, **fields):
        self.sequence += 1
        self.events.append(
            dict(seq=self.sequence, wall=monotonic(), kind=kind, **fields)
        )

    def checked(self, owner, lease):
        if (
            not self.preview
            or self.preview["owner"] != owner
            or self.preview["lease"] != lease
        ):
            raise EmotionConflict("预览已被停止、过期或由其他页面持有")
        return self.preview

    def projected(self, p):
        when = p["anchor"].at + timedelta(seconds=max(0.0, monotonic() - p["start"]))
        anchor = engine.project(p["anchor"], p["traits"], when)
        return anchor, life_face(anchor, p["traits"], p.get("schedule"))

    def apply(self, owner, edit):
        with self.sessions() as db, self.lock:
            scope, stamp = self.identity(db, self.selection(db))
            self.validate(stamp)
            if edit.action == "stop":
                if self.preview:
                    self.checked(owner, edit.lease)
                    self.drop()
                return {"stopped": True}
            if not stamp:
                raise PermissionError("请先启用开发引擎并选择陪伴主会话")
            if edit.lease or self.preview:
                p = self.checked(owner, edit.lease)
            else:
                profile = emotions.profile(db, scope.role_id)
                traits = (
                    Personality.model_validate(profile.traits)
                    if profile
                    else Personality()
                )
                self.drop()
                p = self.preview = {
                    "owner": owner,
                    "lease": token_urlsafe(24),
                    "stamp": stamp,
                    "traits": traits,
                    "anchor": engine.baseline(traits, now()),
                    "start": monotonic(),
                    "pose": None,
                    "recent": deque(maxlen=adaptation.LIMIT),
                    "pending": None,
                }
            p["expires"] = monotonic() + 600
            if p["pending"] is not None:
                self.put("activity", run=p["pending"], state="cancelled")
            p["pending"] = None
            anchor, _ = self.projected(p)
            when = anchor.at + timedelta(minutes=edit.minutes)
            anchor = engine.project(anchor, p["traits"], when)
            p["pose"] = None
            if edit.action == "life":
                anchor, p["traits"], p["schedule"], p["recent"] = life_lab.run(edit.experiment, pet=True)
                when = anchor.at
            elif edit.action == "pose":
                p["pose"] = {
                    "mood": "settled",
                    "energy": 68,
                    "reaction": edit.expression.value,
                    "strength": edit.intensity,
                }
            elif edit.action == "event":
                ev = EmotionEvent(
                    event_id=uuid4(),
                    occurred_at=when,
                    kind=edit.event,
                    intensity=edit.intensity,
                )
                anchor = engine.apply(anchor, p["traits"], ev, when, recent=p["recent"])
                p["recent"].append((ev.kind, when))
            elif edit.action == "reset":
                p["recent"].clear()
                p.pop("schedule", None)
                anchor = engine.baseline(p["traits"], when)
            p["anchor"], p["start"] = anchor, monotonic()
            value = p["pose"] or life_face(anchor, p["traits"], p.get("schedule"))
            self.put("reaction", value=value, pulse=edit.action in {"pose", "event"})
            return {
                "lease": p["lease"],
                "snapshot": value,
                "simulated_at": when,
                "mood_valence": anchor.mood.valence,
                "scope": "synthetic",
            }

    def begin_dialogue(self, owner, lease):
        with self.sessions() as db, self.lock:
            _, stamp = self.identity(db, self.selection(db))
            self.validate(stamp)
            p = self.checked(owner, lease)
            self.run_counter += 1
            run = -self.run_counter
            if p["pending"] is not None:
                self.put("activity", run=p["pending"], state="cancelled")
            p["pending"] = run
            p["expires"] = monotonic() + 600
            self.put("activity", run=run, state="started")
            self.put("activity", run=run, state="model")
            return run

    def end_dialogue(self, owner, lease, run, result, anchor=None, traits=None, recent=()):
        with self.sessions() as db, self.lock:
            _, stamp = self.identity(db, self.selection(db))
            self.validate(stamp)
            p = self.preview
            if not p or (p["owner"], p["lease"], p["pending"]) != (owner, lease, run):
                return
            p["pending"] = None
            if not result or not result.get("reply"):
                self.put("activity", run=run, state="failed")
                return
            snapshot = result["after"]
            p.pop('schedule', None)
            p.update(pose=None, anchor=anchor, traits=traits, start=monotonic(),
                     recent=deque(recent, maxlen=adaptation.LIMIT))
            self.put("reaction", run=run, value=face(snapshot), pulse=True)
            self.put("activity", run=run, state="completed", text=result["reply"])

    def connection(self):
        return ExpressionFeed(self)


class ExpressionFeed:
    def __init__(self, studio):
        self.studio = studio
        self.epoch = -1
        self.cursor = self.serial = 0
        self.value = self.revision = self.latest_run = None
        self.preview_run = None
        self.stamp = None
        self.next_projection = 0

    def packet(self, value, source, **flags):
        self.serial += 1
        self.value = value
        return {
            "kind": "expression",
            "seq": self.serial,
            "epoch": self.epoch,
            "source": source,
            "value": value,
            **flags,
        }

    def collect(self, db, ctx, packets, bind):
        studio = self.studio
        with studio.lock:
            scope, stamp = (
                studio.identity(db, ctx)
                if (studio.live or studio.grant or studio.preview)
                else (None, None)
            )
            studio.validate(stamp)
            boundary = bind or self.epoch != studio.epoch or (studio.live and stamp != self.stamp)
            self.stamp = stamp
            if boundary:
                self.epoch = studio.epoch
                self.preview_run = self.latest_run = self.revision = None
                self.next_projection = 0
            if bind:
                self.cursor = studio.sequence
            output = []
            # Only the selected audience can change this pet, even through nonverbal activity.
            normal = packets if studio.live else [p for p in packets if p["kind"] == "bind" or p.get("selected")]
            if studio.preview:
                output.extend(p for p in normal if p["kind"] == "bind")
                if boundary:
                    output.append(
                        self.packet(None, "none", boundary=True, clearInteraction=True)
                    )
                p = studio.preview
                rows = [
                    e
                    for e in studio.events
                    if e["seq"] > self.cursor and monotonic() - e["wall"] <= 5
                ]
                for e in rows:
                    run = e.get("run")
                    if e["kind"] == "activity" and e["state"] == "started":
                        self.preview_run = run
                    if run and self.preview_run != run:
                        continue
                    if e["kind"] == "reaction":
                        output.append(
                            self.packet(
                                e["value"], "simulation", pulse=e["pulse"], run=run
                            )
                        )
                    else:
                        self.serial += 1
                        output.append(
                            {
                                "kind": "activity",
                                "selected": True,
                                "state": e["state"],
                                "run": run,
                                "id": self.serial,
                                "at": now().isoformat(),
                                **({"text": e["text"]} if "text" in e else {}),
                            }
                        )
                        if e["state"] in {"completed", "failed", "cancelled"}:
                            self.preview_run = None
                self.cursor = studio.sequence
                value = p["pose"] or studio.projected(p)[1]
                if value != self.value and (
                    boundary or monotonic() >= self.next_projection
                ):
                    output.append(
                        self.packet(value, "simulation", sync=boundary, pulse=False)
                    )
                    self.next_projection = monotonic() + 1
                return output

            self.cursor = studio.sequence
            for packet in normal:
                if packet["kind"] == "activity":
                    self.serial += 1
                    packet = {**packet, "id": self.serial}
                    if packet["state"] == "started" and packet.get("selected"):
                        self.latest_run = packet["run"]
                output.append(packet)
            if not (studio.live or studio.grant) or not scope:
                if boundary or self.value is not None:
                    output.insert(
                        int(bind),
                        self.packet(
                            None, "none", boundary=True, clearInteraction=not bind
                        ),
                    )
                return output
            if boundary and not bind:
                output.insert(
                    0, self.packet(None, "none", boundary=True, clearInteraction=True)
                )
            state = emotions.state(db, scope)
            revision = state.revision if state else 0
            changed = revision != self.revision
            if not (changed or boundary or monotonic() >= self.next_projection):
                return output
            self.revision = revision
            self.next_projection = monotonic() + 1
            wall = now()
            schedule = emotion_life.schedule(db, scope.role_id, wall)[1]
            if not revision:
                if schedule.enabled:
                    profile = emotions.profile(db, scope.role_id)
                    traits = Personality.model_validate(profile.traits) if profile else Personality()
                    value = life_face(engine.baseline(traits, wall), traits, schedule)
                    if boundary or value != self.value:
                        output.insert(int(bind), self.packet(value, "live", sync=boundary, pulse=False))
                elif boundary or self.value:
                    output.insert(int(bind), self.packet(None, "none", boundary=True, clearInteraction=True))
                return output
            profile = emotions.profile(db, scope.role_id)
            traits = (
                Personality.model_validate(profile.traits) if profile else Personality()
            )
            anchor = engine.project(Anchor.model_validate(state.anchor), traits, wall)
            value = life_face(anchor, traits, schedule)
            ctrl = console.control(db, state.id)
            is_debug = bool(
                ctrl and ctrl.expression and ctrl.expires_at and ctrl.expires_at > now()
            )
            if is_debug:
                value = {**value, "reaction": ctrl.expression, "strength": 1.0}
            pulse = False
            cause = None
            if (
                changed
                and not boundary
                and not is_debug
                and self.latest_run
                and desktop.permitted_run(db, self.latest_run, ctx, local_input=studio.live)
            ):
                run = db.get_one(ReplyRun, self.latest_run)
                for source, ref in (("input", run.trigger_id), ("task", run.id)):
                    log = db.get(EmotionLog, (state.id, event_id(source, ref)))
                    if (
                        log
                        and log.revision == state.revision
                        and (now() - log.applied_at).total_seconds() < 5
                    ):
                        pulse, cause = True, run.id
                        break
            if boundary or changed or self.value != value:
                update = self.packet(
                    value,
                    "debug" if is_debug else "live",
                    run=cause,
                    pulse=pulse,
                    sync=boundary,
                    boundary=boundary,
                )
                # The matching reaction precedes that run's final caption, never a different run's.
                position = next(
                    (
                        i
                        for i, v in enumerate(output)
                        if cause
                        and v.get("run") == cause
                        and v.get("state") == "completed"
                    ),
                    len(output),
                )
                output.insert(position, update)
            return output
