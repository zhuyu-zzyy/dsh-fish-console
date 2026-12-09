from alembic import context
from sqlalchemy import create_engine

from app.core.config import configuration, database_url
from app.models.identity import Base
from app.models import companionship, delegation, desktop, emotion, emotion_console, memory, runtime  # register all tables


def run(conn):
    context.configure(connection=conn, target_metadata=Base.metadata)
    with context.begin_transaction():
        context.run_migrations()


provided = context.config.attributes.get("connection")
if provided is not None:
    run(provided)
else:
    engine = create_engine(database_url(configuration()), hide_parameters=True)
    try:
        with engine.connect() as connection:
            run(connection)
    finally:
        engine.dispose()
