"""Use a full, unobtrusive development window for visual checks, then return it to its saved position."""
import os
import plistlib
import subprocess
import sys
from pathlib import Path

from app.core.config import ROOT
from app.stores.pet_window import PetWindow
from check_expression_native import Studio, until


def main():
    directory=ROOT/".runtime/pet5"
    window=PetWindow(directory)
    studio=Studio()
    original=window.status()
    geometry=directory/"geometry.plist"
    saved=geometry.read_bytes() if geometry.exists() else None
    def close():
        if window.status().get("opened"):
            window.request("close")
        until(lambda:(directory/"window.sock").exists(),lambda present:not present)
    def write(data):
        tmp=geometry.with_suffix(".qa.tmp")
        tmp.write_bytes(data)
        os.chmod(tmp,0o600)
        tmp.replace(geometry)
    try:
        close()
        # The edge peek intentionally has no animated canvas. A separate saved geometry is used
        # for this test session so the user's usual edge position is restored afterwards.
        write(plistlib.dumps({"DSHFishPetAnchor":"{160, 52}","DSHFishPetScale":100,"VisualTestWindow":1}))
        scripts=("check_expression_native.py","check_expression_matrix.py","check_expression_browser.py")
        for script in (scripts[-1:] if "--dialogue" in sys.argv else scripts):
            subprocess.run([sys.executable,"-B",str(Path(__file__).with_name(script))],check=True)
    finally:
        close()
        if saved is None:
            geometry.unlink(missing_ok=True)
        else:
            write(saved)
        if original.get("opened"):
            studio.request("/window/open","POST")
            if not original.get("visible"):
                studio.request("/window/hide","POST")
        studio.close()

if __name__=="__main__":
    main()
