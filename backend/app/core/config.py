import os
from dataclasses import dataclass, field
from pathlib import Path
from urllib.parse import urlsplit

from dotenv import dotenv_values


ROOT = Path(__file__).resolve().parents[2]


def configuration() -> dict:
    return {**dotenv_values(ROOT / ".runtime" / "local.env"), **dotenv_values(ROOT / ".env"), **os.environ}


def database_url(values: dict) -> str:
    url = values.get("FISH_DATABASE_URL", "")
    if not url.startswith("postgresql+psycopg://"):
        raise ValueError("FISH_DATABASE_URL must be a postgresql+psycopg URL")
    return url


@dataclass(frozen=True)
class Settings:
    database_url: str = field(repr=False)
    ingest_token: str = field(repr=False)
    admin_token: str = field(repr=False)
    api_key: str = field(repr=False)
    base_url: str = "https://llm-gateway.lingjing-os.cn/v1"
    model: str = "kimi-k3"
    qq_app_id: str = ""
    qq_app_secret: str = field(default="", repr=False)
    settings_token: str = field(default="", repr=False)
    dsh_directory: Path = ROOT / ".runtime" / "dsh-executor"
    pet_directory: Path = ROOT / ".runtime" / "desktop"

    def __post_init__(self):
        if self.settings_token and (len(self.settings_token) < 24 or self.settings_token in (self.admin_token, self.ingest_token)):
            raise ValueError("FISH_SETTINGS_TOKEN must be a separate secret of at least 24 characters")

    @classmethod
    def load(cls):
        values = configuration()
        ingest, admin = (values.get(k, "") for k in ("FISH_INGEST_TOKEN", "FISH_ADMIN_TOKEN"))
        if min(len(ingest), len(admin)) < 20 or ingest == admin:
            raise ValueError("Set distinct FISH_INGEST_TOKEN and FISH_ADMIN_TOKEN of at least 20 characters")
        base = (values.get("LLM_API_BASE") or cls.base_url).rstrip("/")
        url = urlsplit(base)
        if url.scheme != "https" or not url.hostname or url.username or url.password or url.query or url.fragment:
            raise ValueError("LLM_API_BASE must be an HTTPS base URL without credentials or query")
        key = values.get("LLM_API_KEY") or ""
        if not key and url.hostname in {"api.moonshot.cn", "api.moonshot.ai"}:
            key = values.get("MOONSHOT_API_KEY") or values.get("KIMI_API_KEY") or ""
        app_id, secret = values.get("QQ_APP_ID") or "", values.get("QQ_APP_SECRET") or ""
        if bool(app_id) != bool(secret):
            raise ValueError("Configure QQ_APP_ID and QQ_APP_SECRET together")
        settings_token = values.get("FISH_SETTINGS_TOKEN") or ""
        key_file = ROOT / ".runtime" / "settings-token"
        if not settings_token and key_file.is_file():
            if key_file.stat().st_mode & 0o077:
                raise ValueError("Settings token file must be private (0600)")
            settings_token = key_file.read_text().strip()
        return cls(database_url(values), ingest, admin, key, base, qq_app_id=app_id, qq_app_secret=secret,
                   settings_token=settings_token, dsh_directory=Path(values.get("FISH_DSH_DIRECTORY") or cls.dsh_directory),
                   pet_directory=Path(values.get("FISH_PET_DIRECTORY") or cls.pet_directory))
