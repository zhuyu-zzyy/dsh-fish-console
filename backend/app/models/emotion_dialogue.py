from datetime import datetime
from sqlalchemy import DateTime, ForeignKey, JSON
from sqlalchemy.orm import Mapped, mapped_column
from app.models.chat import Base


class EmotionGrant(Base):
    __tablename__ = "fish_emotion_uses"
    stamp: Mapped[str] = mapped_column(primary_key=True)
    revision: Mapped[int]
    since: Mapped[datetime] = mapped_column(DateTime(timezone=True))
    uses: Mapped[dict] = mapped_column(JSON)


class EmotionPin(Base):
    __tablename__ = "fish_emotion_run_pins"
    run_id: Mapped[int] = mapped_column(ForeignKey("reply_runs.id"), primary_key=True)
    stamp: Mapped[str] = mapped_column(ForeignKey("fish_emotion_uses.stamp"))
    grant_revision: Mapped[int]
    engine_revision: Mapped[int]
    done: Mapped[bool]
    snapshot: Mapped[dict | None] = mapped_column(JSON(none_as_null=True))
    appraisal: Mapped[dict | None] = mapped_column(JSON(none_as_null=True))
