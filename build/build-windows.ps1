# Builds the Windows download: the folder dist\lever-tag holding
# LEVER_TAG.exe, what it needs, and README.txt.
# Run on Windows, from the repository's top folder:
#   powershell -ExecutionPolicy Bypass -File build\build-windows.ps1
# Needs Node.js 22. No certificate is used, on purpose.
$ErrorActionPreference = "Stop"

npm ci
if ($LASTEXITCODE -ne 0) { exit 1 }

$env:CSC_IDENTITY_AUTO_DISCOVERY = "false"
npx electron-builder --win --publish never
if ($LASTEXITCODE -ne 0) { exit 1 }

$out = Join-Path "dist" "lever-tag"
if (Test-Path $out) { Remove-Item -Recurse -Force $out }
Rename-Item -Path (Join-Path "dist" "win-unpacked") -NewName "lever-tag"
Copy-Item -Path (Join-Path "build" "README-windows.txt") -Destination (Join-Path $out "README.txt")
if (-not (Test-Path (Join-Path $out "LEVER_TAG.exe"))) { Write-Error "LEVER_TAG.exe was not built."; exit 1 }
Write-Output "Made dist\lever-tag"
