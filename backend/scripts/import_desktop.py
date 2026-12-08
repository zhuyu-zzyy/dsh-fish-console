"""Preview or explicitly import only the selected legacy desktop preferences on this Mac."""

import argparse
import json
from pathlib import Path
import plistlib
import re
import sys

import httpx
from app.core.config import Settings
from app.schemas.desktop import LegacyAppearance


def selected(path):
    if path.stat().st_size > 256 * 1024:
        raise ValueError("偏好文件过大")
    return path.read_bytes()


def preferences(path, placement=None):
    raw = json.loads(selected(path))
    edit = {
        "auto_open": raw["desktopByDefault"],
        "swing": raw["rotation"]["swing"],
        "eat_rice": raw["rotation"]["eat_rice"],
    }
    if placement:
        defaults = plistlib.loads(selected(placement))
        if "DSHFishPetScale" in defaults:
            edit["scale"] = defaults["DSHFishPetScale"]
        docked = bool(defaults.get("DSHFishPetRightAnchor"))
        anchor = defaults.get("DSHFishPetRightAnchor" if docked else "DSHFishPetAnchor")
        if anchor is not None:
            match = re.fullmatch(
                r"\{\s*(-?\d+(?:\.\d+)?)\s*,\s*(-?\d+(?:\.\d+)?)\s*\}", anchor
            )
            if not match:
                raise ValueError("窗口偏好中的位置格式无效")
            edit["position"] = {
                "x": float(match[1]),
                "y": float(match[2]),
                "docked": docked,
            }
    return LegacyAppearance(revision=1, **edit).model_dump(
        exclude={"revision"}, exclude_none=True
    )


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument(
        "--file", required=True, type=Path, help="explicit desktop-pet.json"
    )
    parser.add_argument(
        "--window-plist",
        type=Path,
        help="optional explicitly exported macOS window preferences",
    )
    parser.add_argument(
        "--apply",
        action="store_true",
        help="save previewed fields through the independent settings API",
    )
    args = parser.parse_args()
    values = preferences(args.file, args.window_plist)
    print(json.dumps(values, ensure_ascii=False, indent=2))
    if args.apply:
        with httpx.Client(
            base_url="http://127.0.0.1:18764",
            trust_env=False,
            follow_redirects=False,
            headers={"Authorization": "Bearer " + Settings.load().settings_token},
        ) as client:
            state = client.get("/v1/settings/desktop").raise_for_status().json()
            client.post(
                "/v1/settings/desktop/import",
                json=dict(revision=state["revision"], **values),
            ).raise_for_status()
        print("已导入桌宠偏好")


if __name__ == "__main__":
    try:
        main()
    except (
        KeyError,
        ValueError,
        OSError,
        httpx.HTTPError,
        plistlib.InvalidFileException,
    ):
        sys.exit("未导入。请检查所选文件、设置权限及是否已导入。")
