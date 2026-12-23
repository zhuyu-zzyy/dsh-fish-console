"""Backend contract for lib/avatar/scene-rules.json (checked at packaging)."""
from typing import Literal, get_args

Scene = Literal["auto", "main", "sleep"]
RENDER_SCENES = get_args(Scene)[1:]
