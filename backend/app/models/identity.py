"""Independent identity, room membership and immutable role revisions."""
from datetime import datetime

from sqlalchemy import DateTime, ForeignKey, ForeignKeyConstraint, JSON, UniqueConstraint
from sqlalchemy.orm import Mapped, mapped_column

from .chat import Base


class Role(Base):
    __tablename__ = "fish_roles"
    id: Mapped[str] = mapped_column(primary_key=True)
    revision: Mapped[int]


class RoleVersion(Base):
    __tablename__ = "fish_role_versions"
    role_id: Mapped[str] = mapped_column(ForeignKey("fish_roles.id"), primary_key=True)
    revision: Mapped[int] = mapped_column(primary_key=True)
    document: Mapped[dict] = mapped_column(JSON)
    origin: Mapped[str]
    created_at: Mapped[datetime] = mapped_column(DateTime(timezone=True))


class Workspace(Base):
    __tablename__ = "fish_workspaces"
    id: Mapped[str] = mapped_column(primary_key=True)
    name: Mapped[str]
    channel: Mapped[str]
    home_room_id: Mapped[int | None] = mapped_column(ForeignKey("rooms.id"), unique=True)
    enabled: Mapped[bool]


class Principal(Base):
    __tablename__ = "fish_principals"
    __table_args__ = (UniqueConstraint("channel", "account", "scope", "subject"),)
    id: Mapped[str] = mapped_column(primary_key=True)
    channel: Mapped[str]
    account: Mapped[str]
    scope: Mapped[str]
    subject: Mapped[str]


class Agent(Base):
    __tablename__ = "fish_agents"
    id: Mapped[str] = mapped_column(primary_key=True)
    name: Mapped[str]
    enabled: Mapped[bool]
    role_id: Mapped[str] = mapped_column(ForeignKey("fish_roles.id"))
    home_workspace_id: Mapped[str] = mapped_column(ForeignKey("fish_workspaces.id"))
    owner_id: Mapped[str | None] = mapped_column(ForeignKey("fish_principals.id"))
    owner_generation: Mapped[int]
    revision: Mapped[int]


class AgentSession(Base):
    __tablename__ = "fish_sessions"
    room_id: Mapped[int] = mapped_column(ForeignKey("rooms.id"), primary_key=True)
    workspace_id: Mapped[str] = mapped_column(ForeignKey("fish_workspaces.id"))
    agent_id: Mapped[str] = mapped_column(ForeignKey("fish_agents.id"))


class RunIdentity(Base):
    __tablename__ = "fish_run_identities"
    __table_args__ = (ForeignKeyConstraint(["role_id", "role_version"],
                                          ["fish_role_versions.role_id", "fish_role_versions.revision"]),)
    run_id: Mapped[int] = mapped_column(ForeignKey("reply_runs.id"), primary_key=True)
    room_id: Mapped[int] = mapped_column(ForeignKey("fish_sessions.room_id"))
    principal_id: Mapped[str] = mapped_column(ForeignKey("fish_principals.id"))
    role_id: Mapped[str]
    role_version: Mapped[int]
    official_direct: Mapped[bool]
    owner_generation: Mapped[int]
    owner_match: Mapped[bool]
    audience: Mapped[str]
    memory_decision: Mapped[str]
    model_result: Mapped[str]
    requests: Mapped[list] = mapped_column(JSON)


class Pairing(Base):
    __tablename__ = "fish_pairings"
    agent_id: Mapped[str] = mapped_column(ForeignKey("fish_agents.id"), primary_key=True)
    app_id: Mapped[str]
    digest: Mapped[str]
    expires_at: Mapped[datetime] = mapped_column(DateTime(timezone=True))


class LegacyImport(Base):
    __tablename__ = "fish_legacy_imports"
    source: Mapped[str] = mapped_column(primary_key=True)
    digest: Mapped[str]
    scope: Mapped[dict] = mapped_column(JSON)
