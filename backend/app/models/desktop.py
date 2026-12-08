from sqlalchemy import ForeignKey, JSON
from sqlalchemy.orm import Mapped, mapped_column

from .chat import Base


class DesktopPreferences(Base):
    __tablename__ = "fish_desktop_preferences"
    agent_id: Mapped[str] = mapped_column(
        ForeignKey("fish_agents.id"), primary_key=True
    )
    revision: Mapped[int]
    options: Mapped[dict] = mapped_column(JSON)
    owner_generation: Mapped[int | None]
    imported: Mapped[bool]
    initial_position: Mapped[dict | None] = mapped_column(JSON)
