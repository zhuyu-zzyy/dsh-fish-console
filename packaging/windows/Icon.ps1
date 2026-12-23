param([Parameter(Mandatory)][string]$Work)
$ErrorActionPreference='Stop'
Add-Type -AssemblyName System.Drawing
$path = (Resolve-Path "$PSScriptRoot\..\..\lib\avatar\desktop\right-peek.png").Path
$source = [Drawing.Image]::FromFile($path)
$writer = [IO.BinaryWriter]::new([IO.File]::Create("$Work\fish.ico"))
try {
    $sizes = @(16,24,32,48,64,128,256)
    $writer.Write([uint16]0)
    $writer.Write([uint16]1)
    $writer.Write([uint16]$sizes.Count)
    $offset = 6+16*$sizes.Count
    $frames = [Collections.Generic.List[byte[]]]::new()
    foreach ($n in $sizes) {
        $bmp = [Drawing.Bitmap]::new($n,$n)
        $graphics = [Drawing.Graphics]::FromImage($bmp)
        $graphics.InterpolationMode=[Drawing.Drawing2D.InterpolationMode]::HighQualityBicubic
        $graphics.DrawImage($source,0,0,$n,$n)
        $mem=[IO.MemoryStream]::new()
        $bmp.Save($mem,[Drawing.Imaging.ImageFormat]::Png)
        $frames.Add($mem.ToArray())
        $writer.Write([byte]($n%256))
        $writer.Write([byte]($n%256))
        $writer.Write([uint16]0)
        $writer.Write([uint16]1)
        $writer.Write([uint16]32)
        $writer.Write([uint32]$mem.Length)
        $writer.Write([uint32]$offset)
        $offset+=$mem.Length
        $mem.Dispose()
        $graphics.Dispose()
        $bmp.Dispose()
    }
    foreach($bytes in $frames){$writer.Write($bytes)}
} finally {
    $source.Dispose()
    $writer.Dispose()
}

