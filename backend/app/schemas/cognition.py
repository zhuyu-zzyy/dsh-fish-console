from typing import Literal
from pydantic import BaseModel, ConfigDict, Field, model_validator


class ConsentChange(BaseModel):
    model_config = ConfigDict(extra="forbid", strict=True)
    scope: str = Field(pattern=r"^[0-9a-f]{64}$")
    target: str = Field(pattern=r"^(greeting:(pet|qq)|topic:[0-9a-f]{12})$")
    revision: int = Field(ge=0)
    memories: dict[str, int] = Field(max_length=8)
    mood: bool = False
    topic_id: str | None = Field(None, pattern=r"^[0-9a-f]{12}$")

    @model_validator(mode="after")
    def validate_selection(self):
        topic_target = self.target.startswith("topic:")
        if (any(v < 1 for v in self.memories.values()) or (self.mood and not (topic_target or self.topic_id))
                or (topic_target and self.topic_id)):
            raise ValueError("请选择当前版本的记忆，持续心情仅适用于选定的话题")
        return self


class BudgetPreview(BaseModel):
    model_config = ConfigDict(extra="forbid")
    purpose: Literal["greeting", "chat", "group", "task", "topic"]
    input_limit: int = Field(ge=256, le=16384)
