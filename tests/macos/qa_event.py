"""Exercise a test profile action via the authenticated native menu protocol."""
from windows import *
import re
parser=argparse.ArgumentParser()
parser.add_argument("base",type=Path)
parser.add_argument("op")
parser.add_argument("--dir",default="actual")
o=parser.parse_args()
profile=(o.base.parent/o.dir/"profile.txt").read_text()
assert re.fullmatch("FishCheck-[A-F0-9-]{36}",profile)
root, sd, win=setup(o.base/"小肥鱼.app", profile)
menu(root,sd,o.op)
if o.op=="quit":
    wait_for(lambda:state(root).get("stopped"))
    print("退出完成",profile)

