# Makes a small preview picture (thumbnail) for the Marketing Studio lists.
# Used by worker.mjs: powershell -NoProfile -ExecutionPolicy Bypass -File thumb.ps1 -In big.png -Out small.png -Max 360
# PNG keeps the transparent background; JPG gets a white background.
param([Parameter(Mandatory=$true)][string]$In, [Parameter(Mandatory=$true)][string]$Out, [int]$Max = 360)
$ErrorActionPreference = "Stop"
Add-Type -AssemblyName System.Drawing
$src = [System.Drawing.Image]::FromFile($In)
try {
  # phone photos: turn the picture the right way up (EXIF orientation)
  $o = 0
  try { $o = [int]$src.GetPropertyItem(0x0112).Value[0] } catch {}
  switch ($o) {
    3 { $src.RotateFlip([System.Drawing.RotateFlipType]::Rotate180FlipNone) }
    6 { $src.RotateFlip([System.Drawing.RotateFlipType]::Rotate90FlipNone) }
    8 { $src.RotateFlip([System.Drawing.RotateFlipType]::Rotate270FlipNone) }
  }
  $r = [Math]::Min(1.0, [Math]::Min($Max / $src.Width, $Max / $src.Height))
  $w = [Math]::Max(1, [int][Math]::Round($src.Width * $r))
  $h = [Math]::Max(1, [int][Math]::Round($src.Height * $r))
  $isJpg = $Out -match '\.jpe?g$'
  $fmt = if ($isJpg) { [System.Drawing.Imaging.PixelFormat]::Format24bppRgb } else { [System.Drawing.Imaging.PixelFormat]::Format32bppArgb }
  $bmp = New-Object System.Drawing.Bitmap $w, $h, $fmt
  $g = [System.Drawing.Graphics]::FromImage($bmp)
  $g.InterpolationMode = [System.Drawing.Drawing2D.InterpolationMode]::HighQualityBicubic
  $g.SmoothingMode = [System.Drawing.Drawing2D.SmoothingMode]::HighQuality
  $g.PixelOffsetMode = [System.Drawing.Drawing2D.PixelOffsetMode]::HighQuality
  $g.CompositingQuality = [System.Drawing.Drawing2D.CompositingQuality]::HighQuality
  if ($isJpg) { $g.Clear([System.Drawing.Color]::White) } else { $g.Clear([System.Drawing.Color]::Transparent) }
  $g.DrawImage($src, 0, 0, $w, $h)
  $g.Dispose()
  if ($isJpg) {
    $enc = [System.Drawing.Imaging.ImageCodecInfo]::GetImageEncoders() | Where-Object { $_.MimeType -eq "image/jpeg" }
    $ps = New-Object System.Drawing.Imaging.EncoderParameters 1
    $ps.Param[0] = New-Object System.Drawing.Imaging.EncoderParameter ([System.Drawing.Imaging.Encoder]::Quality), ([long]82)
    $bmp.Save($Out, $enc, $ps)
  } else {
    $bmp.Save($Out, [System.Drawing.Imaging.ImageFormat]::Png)
  }
  $bmp.Dispose()
} finally { $src.Dispose() }
