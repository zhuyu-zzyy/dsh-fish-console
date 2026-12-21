import AppKit
// Compile the original character art into standard icon sizes, leaving the source unchanged.
let src = NSImage(contentsOfFile: CommandLine.arguments[1])!
let dir = URL(fileURLWithPath: CommandLine.arguments[2])
for pt in [16,32,128,256,512] {
    for scale in [1,2] {
        let size = pt * scale
        let bitmap = NSBitmapImageRep(bitmapDataPlanes:nil,pixelsWide:size,pixelsHigh:size,bitsPerSample:8,
            samplesPerPixel:4,hasAlpha:true,isPlanar:false,colorSpaceName:.deviceRGB,bytesPerRow:0,bitsPerPixel:0)!
        NSGraphicsContext.saveGraphicsState()
        NSGraphicsContext.current = NSGraphicsContext(bitmapImageRep:bitmap)
        let tr = NSAffineTransform()
        tr.scale(by: CGFloat(size)/1024)
        tr.concat()
        let mask = NSBezierPath(roundedRect:NSRect(x:89,y:89,width:846,height:846),xRadius:193,yRadius:193)
        mask.addClip()
        NSGradient(starting:NSColor(red:0.78,green:0.96,blue:0.93,alpha:1),
                   ending:NSColor(red:0.38,green:0.67,blue:0.93,alpha:1))!.draw(in:mask,angle:-67)
        NSColor.white.withAlphaComponent(0.5).setFill()
        for (x,y,w) in [(160,572,70),(278,749,34),(173,485,20)] {
            NSBezierPath(ovalIn:NSRect(x:x,y:y,width:w,height:w)).fill()
        }
        NSGraphicsContext.current?.imageInterpolation = .high
        src.draw(in:NSRect(x:-10,y:-110,width:1160,height:1160),from:NSRect(origin:.zero,size:src.size),
                 operation:.sourceOver,fraction:1)
        NSGraphicsContext.restoreGraphicsState()
        let name = "icon_\(pt)x\(pt)" + (scale == 2 ? "@2x" : "") + ".png"
        try bitmap.representation(using:.png,properties:[:])!.write(to:dir.appendingPathComponent(name))
    }
}

