from datetime import UTC, datetime, timedelta
from uuid import uuid4

import pytest
from pydantic import ValidationError

from app.emotion_engine import engine
from app.emotion_engine.appraisal import EFFECTS
from app.schemas.emotion import Axes, EmotionEvent, EventKind, Expression, Personality

START = datetime(2026, 1, 1, tzinfo=UTC)
TRAITS = Personality()


def event(kind, at=START, intensity=.85, **fields):
    return EmotionEvent(event_id=uuid4(), occurred_at=at, kind=kind, intensity=intensity, **fields)


def test_sixteen_expressions_are_derived_from_shared_axes():
    base = engine.baseline(TRAITS, START)
    found = {engine.describe(base, TRAITS).immediate}
    for kind, effect in EFFECTS.items():
        state = engine.apply(base, TRAITS, event(kind), START)
        view = engine.describe(state, TRAITS)
        assert view.immediate == effect.expression
        found.add(view.immediate)
    assert found == set(Expression) and len(found) == 16


def test_fast_reaction_slow_mood_and_independent_energy_half_lives():
    base = engine.baseline(TRAITS, START)
    proud = engine.apply(base, TRAITS, event(EventKind.TASK_SUCCEEDED), START)
    assert proud.mood.valence > base.mood.valence and proud.energy < base.energy
    assert engine.describe(proud, TRAITS).mood == "cheerful"
    after = engine.apply(proud, TRAITS, event(EventKind.USER_DIFFICULTY), START)
    assert after.mood.valence > 0 and after.impulse.warmth > 0
    for key in Axes.model_fields:
        short = engine.project(proud, TRAITS, START + timedelta(seconds=engine.instant_half(proud, TRAITS)))
        assert getattr(short.impulse, key) == pytest.approx(getattr(proud.impulse, key) / 2)
    middle = engine.project(proud, TRAITS, START + timedelta(seconds=engine.mood_half(TRAITS)))
    assert middle.mood.valence == pytest.approx((base.mood.valence + proud.mood.valence) / 2)
    assert engine.describe(middle, TRAITS).immediate == Expression.NATURAL
    rested = engine.project(proud, TRAITS, START + timedelta(seconds=engine.ENERGY_HALF))
    assert rested.energy == pytest.approx((base.energy + proud.energy) / 2)
    far = engine.project(after, TRAITS, START + timedelta(days=100))
    assert far.mood.valence == pytest.approx(base.mood.valence) and far.energy == pytest.approx(base.energy)
    assert engine.describe(far, TRAITS).immediate == Expression.NATURAL


def test_late_events_age_from_occurrence_and_reads_do_not_accumulate_decay():
    base = engine.baseline(TRAITS, START)
    e = event(EventKind.DISCOVERY)
    end = START + timedelta(minutes=10)
    stepped = engine.project(engine.apply(base, TRAITS, e, START), TRAITS, end)
    late = engine.apply(base, TRAITS, e, end)
    for key in Axes.model_fields:
        assert getattr(late.impulse, key) == pytest.approx(getattr(stepped.impulse, key))
        assert getattr(late.mood, key) == pytest.approx(getattr(stepped.mood, key))
    assert late.energy == pytest.approx(stepped.energy)
    five = engine.project(stepped, TRAITS, end + timedelta(minutes=5))
    ten = engine.project(five, TRAITS, end + timedelta(minutes=10))
    direct = engine.project(stepped, TRAITS, end + timedelta(minutes=10))
    assert ten.mood.valence == pytest.approx(direct.mood.valence)
    assert engine.project(ten, TRAITS, START) == ten
    with pytest.raises(ValueError, match="Future"):
        engine.apply(base, TRAITS, event(EventKind.PRAISE, end), START)


def test_traits_change_reactions_and_derivations_stay_bounded():
    bold = Personality(shyness=0, expressiveness=0)
    shy = engine.describe(engine.apply(engine.baseline(TRAITS, START), TRAITS, event(EventKind.PRAISE), START), TRAITS)
    plain = engine.describe(engine.apply(engine.baseline(bold, START), bold, event(EventKind.PRAISE), START), bold)
    assert shy.immediate == Expression.SHY and plain.immediate == Expression.HAPPY and plain.intensity == 0
    extreme = Personality(sensitivity=100, stability=0, curiosity=100)
    anchor = engine.baseline(extreme, START)
    for _ in range(100):
        anchor = engine.apply(anchor, extreme, event(EventKind.FRUSTRATION, intensity=1), START)
    view = engine.describe(anchor, extreme)
    assert anchor.impulse.valence == -1 and anchor.mood.valence == -1 and anchor.energy == 0
    assert 0 <= view.intensity <= 1 and all(0 <= v <= 100 for v in (view.pleasure, view.activity, view.calmness, view.curiosity))


@pytest.mark.parametrize("changes", [
    {"text": "unaccepted"}, {"reason": "unaccepted"}, {"kind": "arbitrary"},
    {"intensity": float("nan")}, {"intensity": 1.01}, {"occurred_at": START.replace(tzinfo=None)},
])
def test_event_contract_rejects_free_text_and_invalid_values(changes):
    data = event(EventKind.DISCOVERY).model_dump() | changes
    with pytest.raises(ValidationError):
        EmotionEvent.model_validate(data)
