"""Project a stored anchor to any later instant, and apply bounded, dated events."""
from datetime import datetime
from math import sqrt

from app.schemas.emotion import Anchor, Axes, EmotionEvent, Expression, Personality, Snapshot
from .appraisal import EFFECTS, appraise


def seconds(end: datetime, start: datetime) -> float:
    if end.utcoffset() is None or start.utcoffset() is None:
        raise ValueError("Time zone required")
    return max(0., (end - start).total_seconds())


def retained(age, half_life):
    return 2.0 ** (-age / half_life)


def baseline(traits: Personality, at: datetime) -> Anchor:
    mood = Axes(valence=(traits.optimism - 50) / 100, arousal=-.12, agency=.15,
                warmth=.25, novelty=(traits.curiosity - 50) / 100)
    return Anchor(at=at, mood=mood, energy=.68)


def combined(a: Axes, b: Axes, a_weight: float, b_weight: float) -> Axes:
    return Axes(**{key: max(-1., min(1., getattr(a, key) * a_weight + getattr(b, key) * b_weight))
                   for key in Axes.model_fields})


def mood_half(traits):
    return (200 - traits.recovery) * 60


def instant_half(anchor, traits):
    return anchor.impulse_half_seconds * (1.4 - traits.recovery / 200)


ENERGY_HALF = 3 * 3600


def project(anchor: Anchor, traits: Personality, at: datetime) -> Anchor:
    age = seconds(at, anchor.at)
    if age == 0:
        return anchor
    base = baseline(traits, at)
    remaining = retained(age, mood_half(traits))
    return Anchor(at=at, mood=combined(anchor.mood, base.mood, remaining, 1 - remaining),
                  impulse=combined(anchor.impulse, Axes(), retained(age, instant_half(anchor, traits)), 0),
                  energy=base.energy + (anchor.energy - base.energy) * retained(age, ENERGY_HALF),
                  impulse_half_seconds=anchor.impulse_half_seconds)


def magnitude(axes: Axes):
    return sqrt(sum(value * value for value in axes.model_dump().values()))


def apply(anchor: Anchor, traits: Personality, event: EmotionEvent, at: datetime) -> Anchor:
    if event.occurred_at > at:
        raise ValueError("Future event")
    state = project(anchor, traits, at)
    e = appraise(event.kind, traits)
    strength = event.intensity * (.45 + traits.sensitivity / 100) * (1.15 - traits.stability / 200)
    strength *= 1 + .12 * state.mood.valence * e.direction.valence
    if e.expression == Expression.CURIOUS:
        strength *= .65 + traits.curiosity / 130
    # A delayed delivery contributes only what would still be felt at the current anchor.
    late = seconds(state.at, event.occurred_at)
    half = e.half_seconds * (1.4 - traits.recovery / 200)
    impulse_gain = strength * retained(late, half)
    previous = magnitude(state.impulse)
    added = impulse_gain * magnitude(e.direction)
    blended_half = state.impulse_half_seconds
    if previous + added > 0:
        blended_half = (previous * blended_half + added * e.half_seconds) / (previous + added)
    return Anchor(at=state.at, mood=combined(state.mood, e.direction, 1., .13 * strength * retained(late, mood_half(traits))),
                  impulse=combined(state.impulse, e.direction, 1., impulse_gain),
                  energy=max(0., min(1., state.energy + e.energy_change * strength * retained(late, ENERGY_HALF))),
                  impulse_half_seconds=blended_half)


def describe(state: Anchor, traits: Personality) -> Snapshot:
    impulse = state.impulse
    size = magnitude(impulse)
    immediate = Expression.NATURAL
    if size >= .10:
        def similarity(e):
            dot = sum(getattr(impulse, k) * getattr(e.direction, k) for k in Axes.model_fields)
            return dot / magnitude(e.direction)
        immediate = max(EFFECTS.values(), key=similarity).expression
    long = state.mood
    if long.valence < -.18:
        mood, resting = "subdued", Expression.SAD
    elif long.arousal > .35:
        mood, resting = "lively", Expression.EXCITED
    elif long.valence > .34:
        mood, resting = "cheerful", Expression.HAPPY
    elif long.arousal < -.3:
        mood, resting = "quiet", Expression.CALM
    else:
        mood, resting = "settled", Expression.NATURAL
    if state.energy < .28:
        resting = Expression.SLEEPY
    elif state.energy < .43:
        resting = Expression.LAZY
    shown = combined(long, impulse, 1., .35)
    def percent(signed):
        return round((signed + 1) * 50)
    return Snapshot(at=state.at, mood=mood, immediate=immediate,
                    expression=immediate if immediate != Expression.NATURAL and traits.expressiveness else resting,
                    intensity=min(1., size * traits.expressiveness / 100),
                    pleasure=percent(shown.valence), activity=percent(shown.arousal),
                    calmness=percent((shown.agency - shown.arousal) / 2),
                    energy=round(state.energy * 100), curiosity=percent(shown.novelty))
