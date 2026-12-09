from typing import Annotated, Literal

from pydantic import Field, StrictBool, model_validator

from app.schemas.emotion import EventKind, Expression, Strength, Value


from app.schemas.emotion_life import LifeExperiment


class PreviewAction(Value):
    action: Literal["pose", "event", "advance", "reset", "stop", "life"]
    lease: Annotated[str, Field(min_length=16, max_length=80)] | None = None
    experiment: LifeExperiment | None = None
    expression: Expression | None = None
    event: EventKind | None = None
    intensity: Strength = 0.85
    minutes: Annotated[int, Field(strict=True, ge=0, le=1440)] = 0

    @model_validator(mode="after")
    def input_for_action(self):
        if (
            (self.action == "life") != (self.experiment is not None)
            or self.action == "pose"
            and self.expression is None
            or self.action == "event"
            and self.event is None
        ):
            raise ValueError("请指定预览的表现或事件")
        return self


class FollowSelection(Value):
    enabled: StrictBool
    scope: str


class WindowAppearance(Value):
    scene: Literal["main", "swing", "eat_rice", "sleep", "auto"]
    voice: StrictBool
    reduced: StrictBool
    revision: Annotated[int, Field(strict=True, ge=1)]
