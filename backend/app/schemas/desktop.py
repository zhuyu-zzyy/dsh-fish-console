from hashlib import sha256
from typing import Annotated, Literal
from pydantic import BaseModel, ConfigDict, Field, StringConstraints

Scene = Literal["auto", "main", "swing", "eat_rice", "sleep"]
Expression = Literal[
    "auto", "random", "neutral", "happy", "innocent", "content", "drowsy", "closed"
]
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
