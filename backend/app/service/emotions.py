"""Trusted, local entry points for stage one. There are no channel or model listeners."""
from dataclasses import dataclass

from app.crud import emotions, identity
from app.emotion_engine import engine
from app.models.emotion import EmotionLog
from app.schemas.emotion import Anchor, EmotionEvent, Personality, Snapshot
from app.utils.clock import now


class EmotionConflict(ValueError):
    pass


@dataclass(frozen=True)
class Reading:
    state: Snapshot
    revision: int
    profile_revision: int


@dataclass(frozen=True)
class Applied:
    reading: Reading
    applied: bool
    event_revision: int


@dataclass(frozen=True)
class RolePersonality:
    role_id: str
    revision: int
    traits: Personality


class EmotionService:
    def __init__(self, sessions, clock=now):
        self.sessions, self.clock = sessions, clock

    def current(self, *, run_id=None) -> Reading:
        with self.sessions.begin() as db:
            scope = emotions.resolve_scope(db, run_id)
            profile = emotions.profile(db, scope.role_id)
            traits = Personality.model_validate(profile.traits) if profile else Personality()
            saved = emotions.state(db, scope)
            at = self.clock()
            anchor = Anchor.model_validate(saved.anchor) if saved else engine.baseline(traits, at)
            view = engine.describe(engine.project(anchor, traits, at), traits)
            return Reading(view, saved.revision if saved else 0, profile.revision if profile else 1)

    def record(self, event: EmotionEvent, *, run_id=None) -> Applied:
        with self.sessions.begin() as db:
            scope = emotions.resolve_scope(db, run_id)
            profile = emotions.profile(db, scope.role_id, defaults=Personality().model_dump())
            traits = Personality.model_validate(profile.traits)
            initial = engine.baseline(traits, self.clock())
            saved = emotions.state(db, scope, initial=initial.model_dump(mode="json"))
            at = self.clock()
            previous = db.get(EmotionLog, (saved.id, event.event_id))
            anchor = Anchor.model_validate(saved.anchor)
            if previous:
                if (previous.kind, previous.intensity, previous.occurred_at) != (event.kind, event.intensity, event.occurred_at):
                    raise EmotionConflict("Event ID already used for different input")
                view = engine.describe(engine.project(anchor, traits, at), traits)
                return Applied(Reading(view, saved.revision, profile.revision), False, previous.revision)
            updated = engine.apply(anchor, traits, event, at)
            view = engine.describe(updated, traits)
            saved.anchor = updated.model_dump(mode="json")
            saved.revision += 1
            db.add(EmotionLog(state_id=saved.id, event_id=event.event_id, kind=event.kind.value,
                              intensity=event.intensity, occurred_at=event.occurred_at, applied_at=updated.at,
                              revision=saved.revision, profile_revision=profile.revision, outcome=view.model_dump(mode="json")))
            return Applied(Reading(view, saved.revision, profile.revision), True, saved.revision)

    def personality(self):
        with self.sessions.begin() as db:
            role = identity.agent(db).role_id
            profile = emotions.profile(db, role)
            if profile:
                return RolePersonality(role, profile.revision, Personality.model_validate(profile.traits))
            return RolePersonality(role, 1, Personality())

    def save_personality(self, traits: Personality, *, role_id: str, expected_revision: int):
        with self.sessions.begin() as db:
            if identity.agent(db).role_id != role_id:
                raise EmotionConflict("Active role changed")
            row = emotions.profile(db, role_id, defaults=Personality().model_dump(), edit=True)
            if row.revision != expected_revision:
                raise EmotionConflict("Personality revision changed")
            previous = Personality.model_validate(row.traits)
            if previous != traits:
                at = self.clock()
                for state in emotions.role_states(db, role_id):
                    current = engine.project(Anchor.model_validate(state.anchor), previous, at)
                    state.anchor = current.model_dump(mode="json")
                row.traits = traits.model_dump()
                row.revision += 1
            return row.revision

    def history(self, *, run_id=None, limit=20):
        if not 1 <= limit <= 100:
            raise ValueError("Choose between 1 and 100 events")
        with self.sessions.begin() as db:
            scope = emotions.resolve_scope(db, run_id)
            state = emotions.state(db, scope)
            if not state:
                return []
            return [{"kind": row.kind, "event_id": row.event_id, "occurred_at": row.occurred_at,
                     "revision": row.revision, "profile_revision": row.profile_revision, "state": Snapshot.model_validate(row.outcome)}
                    for row in emotions.history(db, state.id, limit)]
