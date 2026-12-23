"""Source manifest shared by the native build and the paired recovery archive."""

import json
import os
from pathlib import Path

BACKEND = Path(__file__).resolve().parents[2]
AVATAR = BACKEND.parent / "lib/avatar"
MODULES = (
    "PURISM-LICENSE.txt",
    "actions.js",
    "controller.js",
    "core.js",
    "cues.js",
    "scene-rules.json",
    "scene-rules.js",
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
    "desktop/local-chat.js",
    "desktop/right-peek.png",
)


RULES = AVATAR / "scene-rules.json"
# The headless backend can also be installed without any avatar files.
SCENE_MODES = json.loads(RULES.read_bytes()) if RULES.is_file() else []
SCENE_MODELS = {row["id"]: row["model"] for row in SCENE_MODES if "model" in row}
MODELS = tuple(SCENE_MODELS.values())


def model_assets():
    """Follow the renderable manifests and their transitive dependencies."""
    seen = set()
    for model in MODELS:
        manifest = Path(os.path.normpath(AVATAR / f"{model}.model3.json"))
        if manifest.resolve() != manifest or not manifest.is_relative_to(AVATAR):
            raise ValueError("Unexpected Live2D manifest")
        yield manifest
        if not manifest.is_file():  # The server can also be installed without Live2D.
            continue
        refs = json.loads(manifest.read_text(encoding="utf-8"))["FileReferences"]
        names = [refs["Moc"], *refs["Textures"], refs["DisplayInfo"]]
        if "Physics" in refs:
            names.append(refs["Physics"])
        names.extend(item["File"] for item in refs.get("Expressions", []))
        names.extend(item["File"] for group in refs.get("Motions", {}).values() for item in group)
        for name in names:
            path = Path(os.path.normpath(manifest.parent / name))
            if (not path.is_relative_to(AVATAR) or path.resolve() != path
                    or path.suffix not in {".png", ".moc3", ".json"}):
                raise ValueError("Unexpected Live2D asset")
            if path not in seen:
                seen.add(path)
                yield path


def desktop_files():
    yield BACKEND / "desktop/Info.plist"
    for name in MODULES:
        yield AVATAR / name
    yield from model_assets()
