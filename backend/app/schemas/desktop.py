from typing import Literal
from pydantic import BaseModel, ConfigDict, Field

Scene = Literal["auto", "main", "swing", "eat_rice", "sleep"]
Expression = Literal[
    "auto", "random", "neutral", "happy", "innocent", "content", "drowsy", "closed"
]
Source = Literal["home", "owner_qq"]
Action = Literal["open", "hide", "recall", "close", "stopSpeech"]


class Strict(BaseModel):
    model_config = ConfigDict(extra="forbid", strict=True)


class Appearance(Strict):
    auto_open: bool = False
    scale: int = Field(100, ge=20, le=100)
    scene: Scene = "auto"
    expression: Expression = "auto"
    reduced: bool = False
    voice: bool = False
    swing: int = Field(84, ge=5, le=3600)
    eat_rice: int = Field(36, ge=5, le=3600)


class PetOptions(Appearance):
    source: Source = "home"
    other_status: bool = False


class PetEdit(Strict):
    revision: int = Field(ge=1)
    options: PetOptions


class AppearanceEdit(Strict):
    revision: int = Field(ge=1)
    appearance: Appearance


class Position(Strict):
    x: float = Field(ge=-100000, le=100000, allow_inf_nan=False)
    y: float = Field(ge=-100000, le=100000, allow_inf_nan=False)
    docked: bool


class LegacyAppearance(Strict):
    scale: int | None = Field(None, ge=20, le=100)
    position: Position | None = None
    revision: int = Field(ge=1)
    auto_open: bool
    swing: int = Field(ge=5, le=3600)
    eat_rice: int = Field(ge=5, le=3600)
