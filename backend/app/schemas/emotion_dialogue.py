"""Closed contracts for semantic advice, data-use consent and synthetic dialogue."""
from typing import Annotated, Literal

from pydantic import Field, StrictBool, model_validator
from app.schemas.emotion import Strength, Value

Situation = Literal["praise", "kindness", "routine", "rest", "surprise", "discovery", "good_news",
                    "difficulty", "sad_news", "misunderstanding", "none"]
Preset = Literal["natural", "joy", "shy", "surprise", "concern", "subdued", "disappointed", "calm"]


class Advice(Value):
    situation: Situation
    intensity: Strength
    confidence: Strength


class Uses(Value):
    derive: StrictBool = False
    # Older, explicitly granted documents combined analysis with persistence.
    persist: StrictBool | None = None
    pet: StrictBool = False
    semantic: StrictBool = False

    @property
    def saves(self):
        return (self.derive or self.expression) if self.persist is None else self.persist
    expression: StrictBool = False

    @model_validator(mode="after")
    def semantic_requires_derivation(self):
        if self.semantic and not self.derive:
            raise ValueError("启用语义评估前须允许分析当前消息")
        return self


class ConsentEdit(Uses):
    revision: Annotated[int, Field(strict=True, ge=0)]
    stamp: Annotated[str, Field(pattern="^[a-f0-9]{64}$")]


class LabStart(Value):
    preset: Preset = "natural"


class LabMessage(Value):
    pet_lease: Annotated[str, Field(min_length=16, max_length=80)] | None = None
    pet_side: Literal["primary", "comparison"] = "primary"
    text: Annotated[str, Field(min_length=1, max_length=320)]
    consent: StrictBool
    semantic: StrictBool = True
    compare: Preset | None = None
    turn: Annotated[int, Field(strict=True, ge=0, le=12)]
