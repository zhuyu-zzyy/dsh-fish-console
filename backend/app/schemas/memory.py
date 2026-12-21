from typing import Literal
from pydantic import BaseModel, ConfigDict, Field, SecretStr, model_validator


class ArchiveError(ValueError):
    pass


Kind = Literal["hobby", "habit", "food", "communication", "milestone", "fact"]
State = Literal["candidate", "confirmed", "automatic", "deleted"]


class Input(BaseModel):
    model_config = ConfigDict(extra="forbid", str_strip_whitespace=True)


class Permissions(Input):
    extract: bool = False
    store: bool = False
    recall: bool = False
    automatic: bool = False
    facts: bool = False
    tokens: int = Field(384, ge=0, le=1024)

    @model_validator(mode="after")
    def auto_requires_intake(self):
        if self.facts and not (self.extract and self.store):
            raise ValueError("提交事实和里程碑候选需要同时允许提取和保存")
        if self.automatic and not (self.extract and self.store):
            raise ValueError("自动保存需要同时授权提取和写入")
        return self


class Consent(Input):
    room_id: int = Field(gt=0)
    revision: int = Field(ge=0)
    permissions: Permissions


class CreatePreference(Input):
    grant: str = Field(min_length=1, max_length=80)
    kind: Kind
    value: str = Field(min_length=1, max_length=200)


class EditPreference(Input):
    version: int = Field(ge=1)
    action: Literal["confirm", "edit", "delete"]
    kind: Kind | None = None
    value: str | None = Field(None, min_length=1, max_length=200)


class ExportRequest(Input):
    password: SecretStr = Field(min_length=8, max_length=256)


class BackupTimer(Input):
    revision: int = Field(ge=1)
    days: Literal[0, 1, 7]
    password: SecretStr | None = Field(None, min_length=8, max_length=256)


class RestoreRequest(Input):
    archive: str = Field(min_length=32, max_length=16777216, repr=False)
    password: SecretStr = Field(min_length=1, max_length=256)
    mode: Literal["merge", "full"] = "merge"
    preview: str | None = Field(None, pattern="^[a-f0-9]{64}$")
    choices: dict[str, Literal["local", "incoming"]] = Field(default_factory=dict, max_length=50000)
