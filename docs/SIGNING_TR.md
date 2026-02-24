# Windows Imzalama Rehberi

Tum Windows bilgisayarlarda guvenli dagitim icin hedef akisin:

1. Gercek code-signing sertifikasi (CA/EV) kullan
2. `npm run build:win:signed` ile imzali kurulum uret

## Uretim (tum bilgisayarlar)

PowerShell ac:

```powershell
$env:WIN_CSC_LINK = "C:\sertifikalar\publisher-cert.pfx"
$env:WIN_CSC_KEY_PASSWORD = "GucluBirSifre"
npm run build:win:signed
```

Cikti:
- `dist/Video Editor Pro Setup 1.0.0.exe`

Not:
- `WIN_CSC_LINK` local `.pfx` dosya yolu olmalidir.
- Bu akista script, sistemdeki `signtool.exe` yolunu otomatik bulur.

## Gelistirme/Test (self-signed, tum PC icin onerilmez)

Self-signed yalnizca test/arkadas ortami icin pratiktir.

```powershell
$env:WIN_CSC_KEY_PASSWORD = "GucluBirSifre"
npm run cert:create
npm run build:win:devsigned -- -Password "GucluBirSifre"
```

Hedef PC'de self-signed sertifikayi guvenilir yapmak icin:

```powershell
npm run cert:trust
```

## Onemli

- Self-signed sertifika, varsayilan olarak her Windows PC tarafindan guvenilmez.
- "Unknown Publisher" yazisinin genelde kalkmasi icin gercek (CA) sertifika gerekir.
- SmartScreen itibari icin en stabil cozum EV sertifikadir.
