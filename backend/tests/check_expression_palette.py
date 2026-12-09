"""Capture the native model with the same neutral face and reduced motion on each build."""
import sys
from time import sleep
from check_expression_native import Studio, capture, until

def main(label):
    assert label in ("before","after")
    s=Studio()
    try:
        s.request("/window/recall","POST")
        until(s.window,lambda w:w.get("connected") and w.get("geometry",{}).get("docked") is False)
        s.appearance("main",reduced=True)
        s.action("pose",expression="natural",intensity=0)
        s.frame(scene="main",reaction="natural",reduced=True)
        sleep(.65)
        capture(s.window(),"complexion-"+label)
        print("captured native neutral / "+label)
    finally:
        s.close()
if __name__=="__main__":
    main(sys.argv[1])
