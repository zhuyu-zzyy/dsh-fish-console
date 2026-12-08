from uuid import uuid4

import pytest
from alembic import command
from alembic.config import Config
from sqlalchemy.engine import make_url
from sqlalchemy.schema import CreateSchema, DropSchema

from app.core.config import ROOT, Settings, configuration
from app.core.db import connect


@pytest.fixture
def database():
    url = configuration().get("FISH_TEST_DATABASE_URL")
    if not url:
        pytest.skip("Set FISH_TEST_DATABASE_URL for isolated PostgreSQL integration tests")
    schema = "fish_test_" + uuid4().hex
    control, _ = connect(url)
    with control.begin() as c:
        c.execute(CreateSchema(schema))
    scoped = make_url(url).update_query_dict({"options": "-csearch_path=" + schema}).render_as_string(hide_password=False)
    engine, sessions = connect(scoped)
    try:
        cfg = Config(str(ROOT / "alembic.ini"))
        with engine.begin() as conn:
            cfg.attributes["connection"] = conn
            command.upgrade(cfg, "head")
        yield Settings(scoped, "i" * 32, "a" * 32, ""), sessions
    finally:
        engine.dispose()
        with control.begin() as c:
            c.execute(DropSchema(schema, cascade=True))
        control.dispose()
