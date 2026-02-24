param(
  [string]$PfxPath = $env:WIN_CSC_LINK,
  [string]$Password = $env:WIN_CSC_KEY_PASSWORD,
  [string]$SignToolPath = $env:SIGNTOOL_PATH
)

$ErrorActionPreference = "Stop"

if ([string]::IsNullOrWhiteSpace($PfxPath)) {
  throw "PfxPath required. Set WIN_CSC_LINK or pass -PfxPath."
}

if ([string]::IsNullOrWhiteSpace($Password)) {
  throw "Password required. Set WIN_CSC_KEY_PASSWORD or pass -Password."
}

$resolvedPfxPath = (Resolve-Path $PfxPath).Path

if ([string]::IsNullOrWhiteSpace($SignToolPath)) {
  $kitsRoot = "C:\Program Files (x86)\Windows Kits\10\bin"
  $signToolCandidate = Get-ChildItem -Path $kitsRoot -Filter signtool.exe -Recurse -ErrorAction SilentlyContinue |
    Where-Object { $_.FullName -match "\\x64\\signtool\.exe$" } |
    Sort-Object FullName -Descending |
    Select-Object -First 1

  if ($null -eq $signToolCandidate) {
    $signToolCandidate = Get-ChildItem -Path $kitsRoot -Filter signtool.exe -Recurse -ErrorAction SilentlyContinue |
      Sort-Object FullName -Descending |
      Select-Object -First 1
  }

  if ($null -eq $signToolCandidate) {
    throw "signtool.exe not found. Install Windows SDK and retry."
  }

  $SignToolPath = $signToolCandidate.FullName
}

if (-not (Test-Path $SignToolPath)) {
  throw "Invalid signtool path: $SignToolPath"
}

$env:WIN_CSC_LINK = $resolvedPfxPath
$env:WIN_CSC_KEY_PASSWORD = $Password
$env:CSC_IDENTITY_AUTO_DISCOVERY = "false"
$env:SIGNTOOL_PATH = (Resolve-Path $SignToolPath).Path

Write-Host "Using certificate: $resolvedPfxPath"
Write-Host "Using signtool: $($env:SIGNTOOL_PATH)"

npm run build
if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }

npx electron-builder --win
exit $LASTEXITCODE
