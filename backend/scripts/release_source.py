"""Allowlisted files required to install, operate and test the standalone distribution."""
import tarfile
from typing import get_args

from app.core.desktop_assets import BACKEND as ROOT, SCENE_MODES, SCENE_MODELS, desktop_files
from app.enums.desktop import Scene, RENDER_SCENES
from app.core.memory_assets import codec_files


def tree(folder, suffixes):
    for file in sorted(folder.rglob("*")):
        parts = file.relative_to(folder).parts
        if any(part.startswith(".") or part in {"__pycache__", "node_modules"} for part in parts):
            continue
        if file.suffix in suffixes and file.is_file():
            yield file


def app_files():
    """The same Core goes into the app and the isolated source regression."""
    if (tuple(row["id"] for row in SCENE_MODES) != get_args(Scene)
            or tuple(SCENE_MODELS) != RENDER_SCENES):
        raise ValueError("桌宠模型清单与场景接口不一致")
    yield from codec_files()
    yield from (p for p in desktop_files() if p.suffix not in {".m", ".plist"})
    for folder in ("app", "macapp", "migrations"):
        yield from tree(ROOT / folder, {".py", ".css", ".html", ".js", ".mako", ".mjs"})
    for name in ("scripts/desktop_pet.py", "alembic.ini", "pyproject.toml", "uv.lock"):
        yield ROOT / name


def source_files():
    repo = ROOT.parent
    yield from app_files()
    yield repo / "lib/avatar/desktop/FishPet.m"
    yield ROOT / "desktop/Info.plist"
    yield from tree(repo / "apps/macos/Sources", {".swift"})
    yield from tree(repo / "packaging/macos", {".py", ".swift"})
    yield from tree(repo / "packaging/macos/vendor-licenses", {".txt"})
    yield from tree(repo / "tests/cross_platform", {".py", ".mjs"})
    yield from tree(repo / "tests/macos", {".py", ".swift", ".cjs"})
    yield repo / "docs/desktop-scene-removal.md"
    for doc in ("architecture.md", "control-center.md", "pet-interaction.md"):
        yield repo / "docs/macos-app" / doc
    for name in ("avatar.test.js", "idle-scenes.test.js"):
        yield repo / "test" / name
    for path in ("README.md", "package.json", "legacy/dsh-console/inactive.mjs", "legacy/dsh-console/README.md",
                 "docs/standalone-operations.md", "启动小肥鱼.command"):
        yield repo / path
    for name in ("README.md", ".env.example", "integrations/dsh/plugin.mjs", "integrations/dsh/package.json"):
        yield ROOT / name
    yield from (p for p in tree(ROOT / "scripts", {".py"}) if p.name != "desktop_pet.py")
    yield from tree(ROOT / "tests", {".py", ".html", ".js", ".mjs", ".css"})


def package(path):
    with tarfile.open(path, "x:gz") as archive:
        for source in source_files():
            if source.is_symlink() or source.resolve() != source.absolute():
                raise ValueError("Unexpected source symlink")
            archive.add(source, arcname=source.relative_to(ROOT.parent), recursive=False)
