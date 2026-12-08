"""Internal emotion contracts. Event payloads contain a code and a strength only."""
from datetime import datetime
from enum import StrEnum
from typing import Annotated, Literal
from uuid import UUID

from pydantic import AwareDatetime, BaseModel, ConfigDict, Field, field_validator

Percent = Annotated[int, Field(strict=True, ge=0, le=100)]
Strength = Annotated[float, Field(strict=True, ge=0, le=1, allow_inf_nan=False)]
Signed = Annotated[float, Field(strict=True, ge=-1, le=1, allow_inf_nan=False)]


class Value(BaseModel):
    model_config = ConfigDict(frozen=True, extra="forbid", validate_default=True)


class Personality(Value):
    sensitivity: Percent = 65
    optimism: Percent = 80
    stability: Percent = 75
    expressiveness: Percent = 85
    curiosity: Percent = 70
    shyness: Percent = 60
    recovery: Percent = 80


class Expression(StrEnum):
    HAPPY = "happy"
    GENTLE = "gentle"
    CALM = "calm"
    EXCITED = "excited"
    SHY = "shy"
    SURPRISED = "surprised"
    CURIOUS = "curious"
    PROUD = "proud"
    WORRIED = "worried"
    SAD = "sad"
    DISAPPOINTED = "disappointed"
    ANGRY = "angry"
    RESIGNED = "resigned"
    SLEEPY = "sleepy"
    LAZY = "lazy"
    NATURAL = "natural"


class EventKind(StrEnum):
    PRAISE = "praise"
    KINDNESS = "kindness"
    FRIENDLY_CHAT = "friendly_chat"
    RELAXATION = "relaxation"
    EXCITING_NEWS = "exciting_news"
    UNEXPECTED_NEWS = "unexpected_news"
    DISCOVERY = "discovery"
    TASK_SUCCEEDED = "task_succeeded"
    USER_DIFFICULTY = "user_difficulty"
    SAD_NEWS = "sad_news"
    TOOL_FAILED = "tool_failed"
    FRUSTRATION = "frustration"
    SETBACK = "setback"
    NIGHT_REST = "night_rest"
    QUIET_BREAK = "quiet_break"


class EmotionEvent(Value):
    event_id: UUID
    kind: EventKind
    intensity: Strength = 0.65
    occurred_at: AwareDatetime

    @field_validator("occurred_at", mode="before")
    @classmethod
    def explicit_timestamp(cls, value):
        if not isinstance(value, (str, datetime)):
            raise ValueError("An explicit timestamp with a time zone is required")
        return value


class Axes(Value):
    # Pleasantness, activation, perceived control, affiliation and novelty.
    valence: Signed = 0
    arousal: Signed = 0
    agency: Signed = 0
    warmth: Signed = 0
    novelty: Signed = 0


class Anchor(Value):
    at: AwareDatetime
    mood: Axes
    impulse: Axes = Axes()
    energy: Strength
    impulse_half_seconds: Annotated[float, Field(gt=0, le=3600, allow_inf_nan=False)] = 90


class Snapshot(Value):
    at: AwareDatetime
    mood: Literal["cheerful", "quiet", "lively", "subdued", "settled"]
    immediate: Expression
    expression: Expression
    intensity: Strength
    pleasure: Percent
    activity: Percent
    calmness: Percent
    energy: Percent
    curiosity: Percent


class Scope(Value):
    agent_id: str
    role_id: str
    workspace_id: str
    room_id: int
    audience: Literal["home", "owner_direct", "direct", "group"]
    owner_generation: int
