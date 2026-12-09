"""Source manifest shared by the native build and the paired recovery archive."""

from pathlib import Path

BACKEND = Path(__file__).resolve().parents[2]
AVATAR = BACKEND.parent / "lib/avatar"
MODULES = (
    "PURISM-LICENSE.txt",
    "actions.js",
    "controller.js",
    "core.js",
    "cues.js",
    "idle-rotation.js",
    "renderer.js",
    "expression-engine.js",
    "scenes.js",
    "speech-text.js",
    "voice.js",
    "purism.wasm",
    "desktop/FishPet.m",
    "desktop/pet.html",
    "desktop/pet.css",
    "desktop/pet.js",
    "desktop/independent.js",
    "desktop/right-peek.png",
)


def desktop_files():
    yield BACKEND / "desktop/Info.plist"
    for name in MODULES:
        yield AVATAR / name
    for folder in ("model", "scenes"):
        yield from sorted(
            p
            for p in (AVATAR / folder).rglob("*")
            if p.is_file() and p.suffix in {".png", ".moc3", ".json"}
        )
