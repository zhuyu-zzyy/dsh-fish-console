import importlib.util
import json
import plistlib
from app.core.config import ROOT


def test_preview_accepts_only_specified_legacy_fields(tmp_path):
    spec = importlib.util.spec_from_file_location(
        "import_desktop", ROOT / "scripts/import_desktop.py"
    )
    importer = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(importer)
    old = tmp_path / "desktop-pet.json"
    old.write_text(
        json.dumps(
            {
                "desktopByDefault": True,
                "rotation": {"swing": 80, "eat_rice": 30},
                "lastSessionId": "private-fixture",
                "voice": True,
            }
        )
    )
    pos = tmp_path / "window.plist"
    pos.write_bytes(
        plistlib.dumps(
            {
                "DSHFishPetScale": 65,
                "DSHFishPetRightAnchor": "{1300, -52.5}",
                "other": "ignore",
            }
        )
    )
    assert importer.preferences(old, pos) == {
        "auto_open": True,
        "swing": 80,
        "eat_rice": 30,
        "scale": 65,
        "position": {"x": 1300.0, "y": -52.5, "docked": True},
    }
