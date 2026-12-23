"""Read the bundled model manifests. No external resource lookup."""

import json
from functools import lru_cache

from app.core.desktop_assets import SCENE_MODELS


@lru_cache(maxsize=1)
def inventory(root):
    scenes = {}
    for scene, stem in SCENE_MODELS.items():
        manifest = root / f"{stem}.model3.json"
        directory = manifest.parent
        refs = json.loads(manifest.read_bytes())["FileReferences"]
        info = json.loads((directory / refs["DisplayInfo"]).read_bytes())
        scenes[scene] = {
            "parameters": [p["Id"] for p in info["Parameters"]],
            "expressions": [e["Name"] for e in refs.get("Expressions", [])],
            "motions": list(refs.get("Motions", {})),
        }
    return scenes
