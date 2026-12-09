"""Bounded, scoped stimulus adaptation. A quiet interval is never an event."""
from datetime import UTC
from math import exp, log

from app.schemas.emotion import Axes, EventKind

WINDOW = 4 * 3600
LIMIT = 48
TASKS = {EventKind.TASK_SUCCEEDED, EventKind.TOOL_FAILED}
POSITIVE = {EventKind.PRAISE, EventKind.KINDNESS, EventKind.FRIENDLY_CHAT, EventKind.EXCITING_NEWS}
NEGATIVE = {EventKind.TOOL_FAILED, EventKind.SETBACK, EventKind.FRUSTRATION, EventKind.SAD_NEWS}


def family(kind):
    if kind in POSITIVE:
        return "positive"
    if kind in NEGATIVE:
        return "negative"
    return kind


def gains(event, recent):
    stimulus = workload = 0.
    cooling = False
    when = event.occurred_at.astimezone(UTC)
    for kind, at in recent:
        age = (when - at.astimezone(UTC)).total_seconds()
        if not 0 <= age <= WINDOW:
            continue
        if kind == event.kind and age < 5:
            cooling = True
        if family(kind) == family(event.kind):
            stimulus += exp(-log(2) * age / 720)
        if kind in TASKS:
            workload += exp(-log(2) * age / 2700)
    emotional_gain = 0. if cooling else 1 / (1 + stimulus) ** 1.6
    return emotional_gain, 1 / (1 + workload) if event.kind in TASKS else 1.


def bounded_axes(current, direction, gain, baseline, radius):
    values = {}
    for axis in Axes.model_fields:
        old, center = getattr(current, axis), getattr(baseline, axis)
        dose = getattr(direction, axis) * gain
        limit = min(.94, center + radius) if dose >= 0 else max(-.94, center - radius)
        # Historical extreme anchors recover naturally, without a discontinuity on enable.
        headroom = max(0., (limit - old) if dose >= 0 else (old - limit))
        change = min(headroom, abs(dose) * min(1., headroom / max(.001, abs(limit - center))))
        values[axis] = old + (change if dose >= 0 else -change)
    return Axes(**values)
