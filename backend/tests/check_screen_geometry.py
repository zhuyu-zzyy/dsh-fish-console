"""Exercise the AppKit screen selection and clamping functions with deterministic display frames."""
import os
from pathlib import Path
import subprocess
import tempfile

from app.core.desktop_assets import AVATAR


def main():
    source=(AVATAR/"desktop/FishPet.m").read_text()
    functions=source[source.index("static NSScreen *screenForFrame"):source.index("@interface PetApp")]
    fixture=r'''
#import <AppKit/AppKit.h>
#include <assert.h>
@interface Display : NSObject
@property NSRect visibleFrame;
+ (NSArray *)screens;
+ (Display *)mainScreen;
@end
static NSArray *displays;
@implementation Display
+ (NSArray *)screens { return displays; }
+ (Display *)mainScreen { return displays[0]; }
@end
#define NSScreen Display
'''
    cases=r'''
int main(void) {
 @autoreleasepool {
   Display *main=[Display new], *left=[Display new];
   main.visibleFrame=NSMakeRect(0,24,1500,940);
   left.visibleFrame=NSMakeRect(-1680,0,1680,1050);
   displays=@[main,left];
   assert(screenForFrame(NSMakeRect(-260,40,252,352))==left);
   assert(screenForFrame(NSMakeRect(-190,60,252,352))==left);
   assert(screenForFrame(NSMakeRect(-30,60,252,352))==main);
   assert(screenForFrame(NSMakeRect(-1,42,1,80))==left);
   assert(screenForFrame(NSMakeRect(1499,42,1,80))==main);
   displays=@[main];
   NSRect old=NSMakeRect(-1200,640,252,352);
   assert(screenForFrame(old)==main);
   NSRect moved=fitFrame(old, main.visibleFrame);
   assert(NSContainsRect(main.visibleFrame,moved) && NSMinX(moved)==0);
 }
}
'''
    with tempfile.TemporaryDirectory(dir=os.environ.get("TMPDIR")) as tmp:
        folder=Path(tmp)
        (folder/"geometry.m").write_text(fixture+functions+cases)
        subprocess.run(["/usr/bin/xcrun","clang","-fobjc-arc","-framework","AppKit",str(folder/"geometry.m"),"-o",str(folder/"check")],check=True)
        subprocess.run([folder/"check"],check=True)
        print("Six AppKit geometry checks passed for two displays and a removed display.")


if __name__=="__main__":
    main()
