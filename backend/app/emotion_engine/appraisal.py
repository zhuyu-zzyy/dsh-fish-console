"""Numerical directions distinguish momentary expressions even at the same pleasantness."""
from dataclasses import dataclass

from app.schemas.emotion import Axes, EventKind, Expression, Personality


@dataclass(frozen=True)
class Effect:
    expression: Expression
    direction: Axes
    half_seconds: int
    energy_change: float


def effect(label, coordinates, half_seconds, energy):
    return Effect(label, Axes(**dict(zip(Axes.model_fields, coordinates, strict=True))), half_seconds, energy)


# The direction describes valence, arousal, agency, warmth and novelty, in that order.
EFFECTS = {
    EventKind.FRIENDLY_CHAT: effect(Expression.HAPPY, (.85, .35, .35, .4, .05), 100, .02),
    EventKind.KINDNESS: effect(Expression.GENTLE, (.65, -.35, .12, 1, .02), 150, .02),
    EventKind.RELAXATION: effect(Expression.CALM, (.4, -.82, .4, .15, -.12), 190, .05),
    EventKind.EXCITING_NEWS: effect(Expression.EXCITED, (.88, 1, .52, .05, .5), 90, .06),
    EventKind.PRAISE: effect(Expression.SHY, (.62, .38, -.75, .55, .12), 65, .01),
    EventKind.UNEXPECTED_NEWS: effect(Expression.SURPRISED, (.12, 1, -.45, .02, 1), 45, -.02),
    EventKind.DISCOVERY: effect(Expression.CURIOUS, (.4, .45, .3, .05, 1), 115, -.03),
    EventKind.TASK_SUCCEEDED: effect(Expression.PROUD, (.82, .28, 1, .02, .08), 135, -.06),
    EventKind.USER_DIFFICULTY: effect(Expression.WORRIED, (-.58, .58, -.48, 1, .12), 128, -.035),
    EventKind.SAD_NEWS: effect(Expression.SAD, (-1, -.58, -.65, .55, -.05), 180, -.06),
    EventKind.TOOL_FAILED: effect(Expression.DISAPPOINTED, (-.72, -.32, -.4, -.22, -.04), 105, -.045),
    EventKind.FRUSTRATION: effect(Expression.ANGRY, (-.9, .88, .75, -.62, .08), 85, -.065),
    EventKind.SETBACK: effect(Expression.RESIGNED, (-.48, -.45, -.88, -.4, -.45), 95, -.025),
    EventKind.NIGHT_REST: effect(Expression.SLEEPY, (.02, -1, -.54, .05, -.4), 205, -.14),
    EventKind.QUIET_BREAK: effect(Expression.LAZY, (.32, -.92, -.48, .38, -.25), 165, .035),
}


def appraise(kind: EventKind, traits: Personality) -> Effect:
    selected = EFFECTS[kind]
    if kind == EventKind.PRAISE and traits.shyness < 45:
        return EFFECTS[EventKind.FRIENDLY_CHAT]
    return selected
