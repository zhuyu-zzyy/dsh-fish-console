"""Stateless replay of synthetic inputs. This module has no storage or external clients."""

from datetime import UTC, datetime, timedelta
from uuid import UUID

from app.emotion_engine import engine
from app.emotion_engine.appraisal import EFFECTS
from app.schemas.emotion import EmotionEvent, Expression, Personality

START = datetime(2000, 1, 1, tzinfo=UTC)


def simulate(request):
    state = engine.baseline(request.traits, START)
    recent = []  # The existing sequence input is limited to 32 events.

    def point(kind, minute):
        return {"kind": kind, "minute": minute, "snapshot": engine.describe(state, request.traits)}

    timeline = [point("baseline", 0)]
    for i, step in enumerate(request.steps):
        when = START + timedelta(minutes=step.minute)
        event = EmotionEvent(
            event_id=UUID(int=i + 1), occurred_at=when, kind=step.kind, intensity=step.intensity
        )
        state = engine.apply(state, request.traits, event, when, recent=recent)
        recent.append((event.kind, when))
        timeline.append(point(step.kind.value, step.minute))
    state = engine.project(state, request.traits, START + timedelta(minutes=request.until_minute))
    timeline.append(point("projection", request.until_minute))
    return {"source": "simulation", "timeline": timeline}


def previews():
    traits = Personality()
    base = engine.baseline(traits, START)
    items = [{"expression": Expression.NATURAL, "kind": None, "snapshot": engine.describe(base, traits)}]
    for i, kind in enumerate(EFFECTS, 1):
        event = EmotionEvent(event_id=UUID(int=i), occurred_at=START, kind=kind, intensity=0.85)
        result = engine.describe(engine.apply(base, traits, event, START, recent=[]), traits)
        items.append({"expression": result.expression, "kind": kind, "snapshot": result})
    return {"source": "simulation", "traits": traits, "items": items}
