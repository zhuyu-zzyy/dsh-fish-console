from hashlib import sha256
from typing import Annotated, Literal
from pydantic import BaseModel, ConfigDict, Field, StringConstraints, model_validator

from app.enums.desktop import Scene

Expression = Literal["auto", "random", "closed"]


def stored_appearance(data):
    """Read legacy settings without rewriting their source or relaxing live edits."""
    if not isinstance(data, dict):
        return data
    values = {k: v for k, v in data.items() if k not in {"swing", "eat_rice", "rotation"}}
    if values.get("scene") in ("swing", "eat_rice"):
        values["scene"] = "main"
    if values.get("expression") in ("neutral", "happy", "innocent", "content", "drowsy"):
        values["expression"] = "auto"
    return values


Source = Literal["home", "owner_qq"]
Action = Literal["open", "hide", "recall", "close", "stopSpeech"]


class Strict(BaseModel):
    model_config = ConfigDict(extra="forbid", strict=True)


class DesktopMessage(Strict):
    request_id: str = Field(pattern=r"^[a-f0-9]{32}$", min_length=32, max_length=32)
    owner_generation: int = Field(ge=0)
    text: Annotated[str, StringConstraints(strip_whitespace=True, min_length=1, max_length=4000, pattern=r"^[^\x00]+$")]
    reply_message_id: int | None = Field(default=None, ge=1, le=2**63-1)

    topic_grant: str | None = Field(default=None, pattern=r"^[0-9a-f]{64}:[0-9]{1,10}$")

    def intent(self):
        # Retried a2 submissions must retain their original digest.
        fields = {"topic_grant"} if self.topic_grant is None else set()
        return sha256(self.model_dump_json(exclude=fields).encode()).hexdigest()


class TopicSharingEdit(Strict):
    scope: str = Field(pattern=r"^[0-9a-f]{64}$")
    conversation: str = Field(pattern=r"^[0-9a-f]{64}$")
    revision: int = Field(ge=0)
    enabled: bool


class CaptionReceipt(Strict):
    run_id: int = Field(gt=0)
    message_id: int = Field(gt=0)
    owner_generation: int = Field(ge=0)


class Appearance(Strict):
    auto_open: bool = False
    scale: int = Field(100, ge=20, le=100)
    scene: Scene = "auto"
    expression: Expression = "auto"
    reduced: bool = False
    voice: bool = False

    @model_validator(mode="after")
    def compatible_expression(self):
        if self.scene == "main" and self.expression == "closed":
            self.expression = "auto"
        return self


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

    # Only this import endpoint may consume an old payload with timer fields.
    @model_validator(mode="before")
    @classmethod
    def legacy_timers(cls, values):
        return stored_appearance(values)
