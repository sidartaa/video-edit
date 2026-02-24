param(
  [string]$PublisherName = "Ferhat Şengönül",
  [string]$OutputDir = "certs",
  [string]$PfxName = "video-edit-dev.pfx",
  [string]$CerName = "video-edit-dev.cer",
  [string]$Password = $env:WIN_CSC_KEY_PASSWORD
)

$ErrorActionPreference = "Stop"

if ([string]::IsNullOrWhiteSpace($Password)) {
  throw "Password required. Pass -Password or set WIN_CSC_KEY_PASSWORD."
}

New-Item -ItemType Directory -Force -Path $OutputDir | Out-Null
$resolvedOutputDir = (Resolve-Path $OutputDir).Path
$pfxPath = Join-Path $resolvedOutputDir $PfxName
$cerPath = Join-Path $resolvedOutputDir $CerName
$subject = "CN=$PublisherName"

$cert = New-SelfSignedCertificate `
  -Type CodeSigningCert `
  -Subject $subject `
  -FriendlyName "Video Editor Pro Dev Sign" `
  -KeyExportPolicy Exportable `
  -HashAlgorithm SHA256 `
  -KeyLength 2048 `
  -CertStoreLocation "Cert:\CurrentUser\My" `
  -NotAfter (Get-Date).AddYears(3)

$securePassword = ConvertTo-SecureString -String $Password -AsPlainText -Force
Export-PfxCertificate -Cert $cert -FilePath $pfxPath -Password $securePassword | Out-Null
Export-Certificate -Cert $cert -FilePath $cerPath | Out-Null

Write-Host "Created signing certificate:"
Write-Host "  PFX: $pfxPath"
Write-Host "  CER: $cerPath"
Write-Host ""
Write-Host "Next:"
Write-Host "  1) npm run cert:trust            (on this machine)"
Write-Host "  2) npm run build:win:devsigned   (to produce self-signed installer)"
Write-Host "  3) Run cert:trust on target PCs if you use self-signed cert"
