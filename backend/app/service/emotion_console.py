"""Scoped views and administrative actions. Presentation overrides never mutate the engine's axes."""

from datetime import timedelta

from app.crud import emotion_console as store, emotions, identity
from app.emotion_engine import engine, life
from app.schemas.emotion import Anchor, Personality, Snapshot
from app.service.emotions import EmotionConflict, EmotionService
from app.utils.clock import now
from app.crud import emotion_life
from app.service.life_settings import LifeSettings


def parameters(row):
    return Personality.model_validate(row.traits) if row else Personality()


def event_summary(row):
    return {
        "source": "event",
        "kind": row.kind,
        "intensity": row.intensity,
        "occurred_at": row.occurred_at,
        "applied_at": row.applied_at,
        "revision": row.revision,
        "profile_revision": row.profile_revision,
        "snapshot": Snapshot.model_validate(row.outcome),
    }


def version(state, ctrl):
    return f"{state.revision if state else 0}.{ctrl.revision if ctrl else 0}"


def window(start, end, wall):
    end = min(end, wall) if end else wall
    start = start or end - timedelta(hours=24)
    if start >= end or end - start > timedelta(days=31):
        raise ValueError("请选择 31 天以内的有效时间范围")
    return start, end


class EmotionConsole:
    def __init__(self, sessions, clock=now, environment="stored"):
        self.sessions, self.clock, self.environment = sessions, clock, environment
        self.engine_service = EmotionService(sessions, clock)
        self.life = LifeSettings(sessions, clock)

    def overview(self, public=False):
        with self.sessions.begin() as db:
            agent = identity.agent(db)
            policy = store.policy(db)
            result = {
                "enabled": policy.enabled,
                "environment": self.environment,
                "scopes": store.choices(db, public),
            }
            if not public:
                profile = emotions.profile(db, agent.role_id)
                result.update(
                    pet_lab_available=getattr(self, 'pet_lab_available', False),
                    pet_lab_preview=getattr(self, 'pet_lab_preview', False),
                    dialogue_available=getattr(self, 'dialogue_available', False),
                    role_id=agent.role_id,
                    policy_revision=policy.revision,
                    traits=parameters(profile),
                    defaults=Personality(),
                    profile_revision=profile.revision if profile else 1,
                )
            return result

    def state(self, key, public=False):
        with self.sessions.begin() as db:
            identity.agent(db)
            policy = store.policy(db)
            scope = store.select_scope(db, key, public)
            profile = emotions.profile(db, scope.role_id)
            saved = emotions.state(db, scope)
            ctrl = store.control(db, saved.id) if saved else None
            traits = parameters(profile)
            wall = self.clock()
            effective = store.at_time(policy, wall)
            schedule = emotion_life.schedule(db, scope.role_id, effective)[1]
            projected = None
            snap = None
            if saved and saved.revision:
                projected = engine.project(
                    Anchor.model_validate(saved.anchor), traits, store.at_time(policy, wall)
                )
                snap = engine.describe(projected, traits, schedule)
            if public:
                summary = None
                if snap:
                    energy = "low" if snap.energy < 35 else "high" if snap.energy >= 70 else "normal"
                    summary = {"mood": snap.mood, "expression": snap.expression, "energy_band": energy}
                return {"key": key, "enabled": policy.enabled, "summary": summary}
            debug = None
            if ctrl and ctrl.expression and ctrl.expires_at > wall:
                debug = {"expression": ctrl.expression, "expires_at": ctrl.expires_at}
            recent = [event_summary(row) for row in emotions.history(db, saved.id, 4)] if snap else []
            phase, base_energy = life.rhythm(projected.at if projected else effective, schedule)
            return {
                "key": key,
                "life": {"phase": phase, "base_energy": round(base_energy * 100), "timezone": schedule.timezone},
                "scope": scope,
                "stamp": store.stamp(scope),
                "version": version(saved, ctrl),
                "recent_events": recent,
                "profile_revision": profile.revision if profile else 1,
                "state_revision": saved.revision if saved else 0,
                "enabled": policy.enabled,
                "shared": bool(ctrl and ctrl.share_summary),
                "as_of": wall,
                "snapshot": snap,
                "axes": {"mood": projected.mood, "impulse": projected.impulse} if snap else None,
                "anchor_at": saved.anchor["at"] if snap else None,
                "stored_anchor": saved.anchor if snap else None,
                "override": debug,
                "decay": {
                    "impulse_seconds": engine.instant_half(projected, traits),
                    "mood_seconds": engine.mood_half(traits),
                    "energy_seconds": engine.ENERGY_HALF,
                }
                if snap
                else None,
            }

    def history(self, key, start=None, end=None, limit=100):
        with self.sessions.begin() as db:
            identity.agent(db)
            store.policy(db)
            scope = store.select_scope(db, key)
            state = emotions.state(db, scope)
            start, end = window(start, end, self.clock())
            result = {"start": start, "end": end, "events": [], "curve": [], "truncated": False}
            if not state or state.revision == 0:
                return result
            logs = store.events_between(db, state.id, start, end, limit)
            result["truncated"] = len(logs) > limit
            result["events"] = [event_summary(row) for row in logs[:limit]]
            times = [start + (end - start) * i / 48 for i in range(49)]
            schedules = emotion_life.schedule_history(db, scope.role_id, end)
            for wall, saved_at, raw, values, paused, last_event in store.sample_anchors(db, state.id, times):
                data = None
                if raw and (not last_event or saved_at >= last_event):
                    anchor = Anchor.model_validate(raw)
                    traits = Personality.model_validate(values)
                    value = anchor if paused else engine.project(anchor, traits, wall)
                    schedule = next((s for effective, s in schedules if effective <= value.at), None)
                    snap = engine.describe(value, traits, schedule)
                    data = {"pleasure": snap.pleasure, "energy": snap.energy}
                result["curve"].append(
                    {"at": wall, "source": "paused" if paused else "projection", "value": data}
                )
            return result

    def set_enabled(self, edit):
        with self.sessions.begin() as db:
            agent = identity.agent(db)
            policy = store.policy(db, edit=True)
            if policy.revision != edit.revision:
                raise EmotionConflict("开关已由其他页面修改，请刷新")
            if policy.enabled != edit.enabled:
                wall = self.clock()
                for state, profile in store.controls_and_states(db):
                    traits = parameters(profile)
                    anchor = engine.project(
                        Anchor.model_validate(state.anchor), traits, store.at_time(policy, wall)
                    )
                    anchor = anchor.model_copy(update={"at": max(wall, anchor.at)})
                    state.anchor = anchor.model_dump(mode="json")
                    store.checkpoint(
                        db,
                        state,
                        anchor,
                        traits,
                        wall,
                        not edit.enabled,
                        "resume" if edit.enabled else "pause",
                    )
                policy.enabled, policy.changed_at = edit.enabled, wall
                policy.revision += 1
                store.audit(db, agent.role_id, None, wall, "engine", {"enabled": edit.enabled})
            return {"enabled": policy.enabled, "revision": policy.revision}

    def change_scope(self, key, edit, action):
        with self.sessions.begin() as db:
            identity.agent(db)
            policy = store.policy(db)
            scope = store.select_scope(db, key)
            if store.stamp(scope) != edit.stamp:
                raise EmotionConflict("会话归属已变化，请重新选择范围")
            if action == "share" and scope.audience != "group":
                raise PermissionError("仅群聊概览可授权给只读监控")
            wall = self.clock()
            profile = emotions.profile(db, scope.role_id, defaults=Personality().model_dump())
            traits = parameters(profile)
            base = engine.baseline(traits, store.at_time(policy, wall))
            state = emotions.state(db, scope, initial=base.model_dump(mode="json"))
            ctrl = store.control(db, state.id, edit=True)
            if edit.version != version(state, ctrl):
                raise EmotionConflict("状态已经变化，请刷新后再操作")
            details = {}
            if action == "reset":
                state.anchor = base.model_dump(mode="json")
                state.revision += 1
                ctrl.expression = ctrl.expires_at = None
                store.checkpoint(db, state, base, traits, wall, not policy.enabled, "reset")
            elif action == "override":
                ctrl.expression = edit.expression.value
                ctrl.expires_at = wall + timedelta(minutes=edit.minutes)
                details = {"expression": ctrl.expression, "minutes": edit.minutes}
            elif action == "cancel_override":
                ctrl.expression = ctrl.expires_at = None
            elif action == "share":
                ctrl.share_summary = edit.enabled
                details = {"enabled": edit.enabled}
            else:
                raise ValueError("未知管理操作")
            ctrl.revision += 1
            store.audit(db, scope.role_id, state.id, wall, action, details)
            return {"version": version(state, ctrl)}

    def audit(self, key=None, start=None, end=None):
        with self.sessions.begin() as db:
            agent = identity.agent(db)
            state_id = None
            if key is not None:
                scope = store.select_scope(db, key)
                state = emotions.state(db, scope)
                if state is None:
                    return []
                state_id = state.id
            start, end = window(start, end, self.clock())
            return [
                {"at": row.at, "action": row.action, "actor": row.actor, "change": row.change}
                for row in store.audits(db, agent.role_id, state_id, start, end)
            ]
