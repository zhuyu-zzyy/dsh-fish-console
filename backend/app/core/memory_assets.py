from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]


def codec_files():
    yield ROOT / "integrations/companion/screen.mjs"
    yield ROOT.parent / "lib/screen-capture.js"
    yield ROOT / "integrations/companion/reminder.mjs"
    yield ROOT.parent / "lib/proactive/reminders.js"
    yield ROOT / "integrations/memory/codec.mjs"
    for name in (
        "memory-backup/encryption.js",
        "memory-backup/format.js",
        "memory/grant-scope.js",
        "memory/companion-evidence.js",
        "memory/confirmation.js",
    ):
        yield ROOT.parent / "lib" / name
