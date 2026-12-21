from typing import Literal
from zoneinfo import ZoneInfo, ZoneInfoNotFoundError
from pydantic import BaseModel, ConfigDict, Field, field_validator, model_validator

Target = Literal["pet", "qq"]
Topic = Literal["fish", "drawing", "music", "food"]
DEFAULT_WAIT_MINUTES = 30


class Input(BaseModel):
    model_config = ConfigDict(extra="forbid")


class CompanionOptions(Input):
    enabled: bool = False
    target: Literal["pet", "qq", "smart"] = "pet"
    mac_activity: bool = False
    smart_qq: bool = False
    do_not_disturb: bool = False
    recent_minutes: int = Field(5, ge=1, le=60)
    busy_minutes: int = Field(60, ge=1, le=1440)
    timezone: str = "Asia/Shanghai"
    start: str = Field("09:00", pattern=r"^([01]\d|2[0-3]):[0-5]\d$")
    end: str = Field("21:00", pattern=r"^([01]\d|2[0-3]):[0-5]\d$")
    idle: bool = False
    idle_minutes: int = Field(30, ge=5, le=1440)
    wait_minutes: int = Field(DEFAULT_WAIT_MINUTES, ge=1, le=1440)
    cooldown: int = Field(60, ge=1, le=10080)
    per_day: int = Field(2, ge=1, le=10)
    topics: list[Topic] = Field(default_factory=lambda: ["fish"], min_length=1, max_length=4)

    @field_validator("timezone")
    @classmethod
    def zone(cls, v):
        try:
            ZoneInfo(v)
        except (ValueError, ZoneInfoNotFoundError):
            raise ValueError("未知时区") from None
        return v


class CompanionEdit(Input):
    revision: int = Field(ge=1)
    options: CompanionOptions


class Trial(Input):
    revision: int = Field(ge=1)
    target: Target
    request_id: str = Field(pattern="^[a-zA-Z0-9_-]{12,80}$")


class ScreenOptions(Input):
    enabled: bool = False
    paused: bool = True
    room_id: int | None = Field(None, gt=0)
    purpose: Literal["local_preview", "owner_screen_assistance"] = "local_preview"
    external: bool = False
    x: int = Field(0, ge=0, le=16384)
    y: int = Field(0, ge=0, le=16384)
    width: int = Field(320, ge=32, le=1600)
    height: int = Field(240, ge=32, le=1200)
    ttl: int = Field(30, ge=5, le=120)

    @model_validator(mode="after")
    def check_grants(self):
        if (self.enabled and not self.room_id) or (
            self.external and (not self.enabled or self.purpose != "owner_screen_assistance")
        ):
            raise ValueError("需要选定本人会话和图像外发用途")
        return self


class ScreenEdit(Input):
    revision: int = Field(ge=1)
    options: ScreenOptions


class ScreenAction(Input):
    revision: int = Field(ge=1)
    room_id: int = Field(gt=0)


class ScreenAnalysis(ScreenAction):
    preview_id: str = Field(pattern="^[a-f0-9]{32}$")
    confirm: Literal[True]
