"""Read the four fixed, bundled model manifests. No external resource lookup."""

import json
from functools import lru_cache


@lru_cache(maxsize=1)
def inventory(root):
    scenes = {}
    for scene in ("main", "swing", "eat_rice", "sleep"):
        directory = root / "model" if scene == "main" else root / "scenes" / scene
        name = "fish" if scene == "main" else scene
        refs = json.loads((directory / (name + ".model3.json")).read_bytes())[
            "FileReferences"
        ]
        info = json.loads((directory / refs["DisplayInfo"]).read_bytes())
        scenes[scene] = {
            "parameters": [p["Id"] for p in info["Parameters"]],
            "expressions": [e["Name"] for e in refs.get("Expressions", [])],
            "motions": list(refs.get("Motions", {})),
        }
    return scenes
