param(
  [string]$CerPath = "certs/video-edit-dev.cer"
)

$ErrorActionPreference = "Stop"
$resolvedCerPath = (Resolve-Path $CerPath).Path

Import-Certificate -FilePath $resolvedCerPath -CertStoreLocation "Cert:\CurrentUser\Root" | Out-Null
Import-Certificate -FilePath $resolvedCerPath -CertStoreLocation "Cert:\CurrentUser\TrustedPublisher" | Out-Null

Write-Host "Certificate trusted for current user:"
Write-Host "  $resolvedCerPath"
Write-Host ""
Write-Host "If this is a target PC, reinstall the app with the latest signed setup."
