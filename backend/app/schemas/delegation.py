from dataclasses import dataclass
from pydantic import BaseModel, ConfigDict, Field


class StrictFields(BaseModel):
    model_config = ConfigDict(extra="forbid", strict=True)


@dataclass(frozen=True)
class ExternalCapability:
    name: str
    version: str
    description: str
    outputs: type[BaseModel]
    timeout: float = 8


class ExternalToolError(Exception):
    """Stable error code safe for an Agent Run and monitor."""


class GrantEdit(BaseModel):
    model_config = ConfigDict(extra="forbid", strict=True)
    enabled: bool
    revision: int = Field(ge=1)
