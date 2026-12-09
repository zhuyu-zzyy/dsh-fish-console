"""Allowlisted files required to install, operate and test the standalone distribution."""
import tarfile

from app.core.config import ROOT
from app.core.desktop_assets import desktop_files
from app.core.memory_assets import codec_files


def source_files():
    repo = ROOT.parent
    yield from desktop_files()
    yield from codec_files()
    for name in ('avatar.test.js', 'idle-scenes.test.js'):
        yield repo / 'test' / name
    for path in ("README.md", "package.json", "legacy/dsh-console/inactive.mjs", "legacy/dsh-console/README.md",
                 "docs/standalone-operations.md", "启动小肥鱼.command"):
        yield repo / path
    for name in ("standalone-inventory.md", "standalone-acceptance.md", "standalone-legacy-tests.md",
                 "emotion-stage1.md", "emotion-stage2.md", "emotion-stage3.md", "emotion-stage4.md", "emotion-stage5.md", "emotion-release-acceptance.md"):
        document = repo / "docs" / name
        if document.is_file():
            yield document
    for name in ("alembic.ini", "pyproject.toml", "uv.lock", "README.md", ".env.example"):
        yield ROOT / name
    for name in ("plugin.mjs", "package.json"):
        yield ROOT / "integrations/dsh" / name
    for folder in ("app", "migrations", "scripts", "tests"):
        yield from sorted(p for p in (ROOT / folder).rglob("*")
                          if p.is_file() and p.suffix in {".py", ".html", ".mako", ".js", ".mjs", ".css"})


def package(path):
    with tarfile.open(path, "x:gz") as archive:
        for source in source_files():
            if source.is_symlink() or source.resolve() != source.absolute():
                raise ValueError("Unexpected source symlink")
            archive.add(source, arcname=source.relative_to(ROOT.parent), recursive=False)
