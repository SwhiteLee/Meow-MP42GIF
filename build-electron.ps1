param(
    [string]$Ffmpeg = "C:\ffmpeg\bin\ffmpeg.exe",
    [string]$Ffprobe = "",
    [string]$FFmpegNoticeDirectory = "",
    [string]$ElectronZip = "",
    [switch]$Unpacked
)

$ErrorActionPreference = "Stop"
$root = $PSScriptRoot
$Ffmpeg = (Resolve-Path -LiteralPath $Ffmpeg).Path
if (-not $Ffprobe) { $Ffprobe = Join-Path (Split-Path -Parent $Ffmpeg) "ffprobe.exe" }
$Ffprobe = (Resolve-Path -LiteralPath $Ffprobe).Path
if (-not $FFmpegNoticeDirectory) { $FFmpegNoticeDirectory = Split-Path -Parent (Split-Path -Parent $Ffmpeg) }
$license = Join-Path $FFmpegNoticeDirectory "LICENSE"
$notice = Join-Path $FFmpegNoticeDirectory "README.txt"
foreach ($file in @($Ffmpeg, $Ffprobe, $license, $notice)) {
    if (-not (Test-Path -LiteralPath $file -PathType Leaf)) { throw "Required file missing: $file" }
}

Push-Location -LiteralPath $root
try {
    $builder = Join-Path $root "node_modules\electron-builder\cli.js"
    if (-not (Test-Path -LiteralPath $builder -PathType Leaf)) { throw "Run npm ci before building." }
    if ($ElectronZip) {
        $ElectronZip = (Resolve-Path -LiteralPath $ElectronZip).Path
        $pkg = Get-Content -Raw -LiteralPath (Join-Path $root "package.json") | ConvertFrom-Json
        $checksums = Get-Content -Raw -LiteralPath (Join-Path $root "node_modules\electron\checksums.json") | ConvertFrom-Json
        $key = "electron-v$($pkg.devDependencies.electron)-win32-x64.zip"
        $expected = $checksums.$key
        if (-not $expected -or (Get-FileHash -LiteralPath $ElectronZip -Algorithm SHA256).Hash -ne $expected) {
            throw "Local Electron ZIP does not match the dependency checksum: $key"
        }
    }
    python -c "import PyInstaller"
    if ($LASTEXITCODE -ne 0) { throw "Install PyInstaller in the build Python environment." }

    Write-Host "Building the local conversion worker..."
    $dist = Join-Path $root "build\worker"
    $work = Join-Path $root "build\pyinstaller"
    New-Item -Path $work -ItemType Directory -Force | Out-Null
    python -m PyInstaller --noconfirm --onedir --console --name mp42gif-engine --distpath $dist --workpath $work --specpath $work --paths (Join-Path $root "engine") (Join-Path $root "engine\worker.py")
    if ($LASTEXITCODE -ne 0) { throw "PyInstaller build failed." }

    $engine = Join-Path $dist "mp42gif-engine"
    Copy-Item -LiteralPath $Ffmpeg -Destination (Join-Path $engine "ffmpeg.exe") -Force
    Copy-Item -LiteralPath $Ffprobe -Destination (Join-Path $engine "ffprobe.exe") -Force
    Copy-Item -LiteralPath $license -Destination (Join-Path $engine "FFmpeg-LICENSE.txt") -Force
    Copy-Item -LiteralPath $notice -Destination (Join-Path $engine "FFmpeg-README.txt") -Force

    Write-Host "Packaging Electron for Windows x64..."
    $options = if ($Unpacked) { @("--dir", "--x64") } else { @("--win", "--x64") }
    if ($ElectronZip) { $options += "-c.electronDist=$ElectronZip" }
    node $builder @options
    if ($LASTEXITCODE -ne 0) { throw "Electron packaging failed." }
} finally {
    Pop-Location
}
