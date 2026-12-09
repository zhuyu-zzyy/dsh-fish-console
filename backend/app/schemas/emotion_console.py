from typing import Annotated

from pydantic import Field, model_validator

from app.schemas.emotion import EventKind, Expression, Personality, Strength, Value

Revision = Annotated[int, Field(strict=True, ge=0)]


class EngineEdit(Value):
    revision: Revision
    enabled: Annotated[bool, Field(strict=True)]


class PersonalityEdit(Value):
    role_id: Annotated[str, Field(min_length=1, max_length=100)]
    revision: Revision
    traits: Personality

    @model_validator(mode="after")
    def complete_personality(self):
        if self.traits.model_fields_set != set(Personality.model_fields):
            raise ValueError("保存时须提供全部七项性格参数")
        return self


class ScopeEdit(Value):
    stamp: Annotated[str, Field(pattern="^[a-f0-9]{64}$")]
    version: Annotated[str, Field(pattern=r"^\d+\.\d+$")]


class DebugEdit(ScopeEdit):
    expression: Expression
    minutes: Annotated[int, Field(strict=True, ge=1, le=60)]


class ShareEdit(ScopeEdit):
    enabled: Annotated[bool, Field(strict=True)]


class SimulationStep(Value):
    minute: Annotated[int, Field(strict=True, ge=0, le=10080)]
    kind: EventKind
    intensity: Strength = 0.65


class Simulation(Value):
    traits: Personality = Personality()
    steps: Annotated[list[SimulationStep], Field(max_length=32)] = Field(default_factory=list)
    until_minute: Annotated[int, Field(strict=True, ge=0, le=10080)] = 0

    @model_validator(mode="after")
    def chronological(self):
        times = [step.minute for step in self.steps]
        if times != sorted(times) or (times and times[-1] > self.until_minute):
            raise ValueError("请按发生顺序排列事件，并将结束时间设在最后一个事件之后")
        return self
