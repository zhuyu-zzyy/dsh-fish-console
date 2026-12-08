from pydantic import BaseModel, ConfigDict, Field, field_validator


class Input(BaseModel):
    model_config = ConfigDict(extra="forbid", str_strip_whitespace=False)


class RoleContent(Input):
    label: str = Field(min_length=1, max_length=40)
    self_name: str = Field(min_length=1, max_length=32)
    owner_name: str = Field(max_length=32)
    persona: str = Field(min_length=1, max_length=12000)
    enabled: bool
    private_enabled: bool
    private_name: str = Field(max_length=32)
    private_persona: str = Field(max_length=12000)

    @field_validator("*")
    @classmethod
    def valid_text(cls, value):
        if isinstance(value, str) and "\x00" in value:
            raise ValueError("invalid character")
        return value


class Revision(Input):
    revision: int = Field(ge=1)


class RoleEdit(Revision):
    content: RoleContent


class AgentEdit(Revision):
    name: str = Field(min_length=1, max_length=40, pattern=r"^[^\x00-\x1f]+$")
    role_id: str = Field(min_length=1, max_length=100)
    enabled: bool


class HomeEdit(Revision):
    name: str = Field(min_length=1, max_length=120, pattern=r"^[^\x00-\x1f]+$")
    enabled: bool
