#Requires -RunAsAdministrator
# UYARI: BU DOSYA UTF-8 BOM ILE KAYDEDILMELIDIR - BOM'u silmeyin (bkz.
# apps/print-agent/installer/update-agents.ps1). Bilerek ASCII-only yazildi.
<#
.SYNOPSIS
  Kurulu Caller ID koprusunu yeni surume gecirir; hata halinde otomatik geri alir.

.DESCRIPTION
  Servisi durdurur, kurulu klasoru yedekler, yeni program dosyalarini ustune
  kopyalar ve servisi baslatir. Kurulu appsettings.json (kopru anahtari, tenant,
  cihaz kimligi) ile cid.dll klasorlerine DOKUNMAZ. Servis kaydi degismez.

  Yedek klasoru kopru anahtarini icerir: yalniz bu bilgisayarda kalir, tasinmaz.

.PARAMETER NewDir
  Yeni "dotnet publish" ciktisi (icinde CallerBridge.exe). -Rollback yoksa zorunlu.

.PARAMETER DryRun
  Hicbir seye dokunmaz; yalniz on kontrolleri ve plani yazar.

.PARAMETER Rollback
  En son yedegi geri yukler ve servisi baslatir.

.EXAMPLE
  .\update-bridge.ps1 -NewDir C:\Kurulum\caller-bridge -DryRun
#>
[CmdletBinding()]
param(
  [string]$NewDir,
  [string]$InstallDir = 'C:\restoran-pos\caller-bridge',
  [string]$ServiceName = 'restoran-pos-caller-bridge',
  [int]$StableSeconds = 15,
  [switch]$DryRun,
  [switch]$Rollback
)

$ErrorActionPreference = 'Stop'
$exePath = Join-Path $InstallDir 'CallerBridge.exe'
$settingsPath = Join-Path $InstallDir 'appsettings.json'

function Write-Step {
  param([string]$Message)
  Write-Host "[update-bridge] $Message"
}

function Get-ServicePid {
  return (Get-CimInstance Win32_Service -Filter "Name='$ServiceName'").ProcessId
}

function Get-BridgeProcess {
  return Get-Process -Name 'CallerBridge' -ErrorAction SilentlyContinue |
    Where-Object { $_.Path -eq $exePath }
}

function Stop-Bridge {
  Write-Step "durduruluyor: $ServiceName"
  Stop-Service -Name $ServiceName -Force -ErrorAction Stop
  # Servis "Stopped" olduktan sonra surec kisa sure daha yasayip dosyalari kilitleyebilir.
  $deadline = (Get-Date).AddSeconds(20)
  while ((Get-BridgeProcess) -and (Get-Date) -lt $deadline) { Start-Sleep -Milliseconds 500 }
  if (Get-BridgeProcess) { throw 'program 20 sn icinde kapanmadi' }
}

# "Running" tek basina yetmez: acilista dusen programi Windows 5 sn'de bir yeniden
# baslatir ve servis kisa sureligine Running gorunur. Ayni surec ayakta kalmali.
function Start-BridgeVerified {
  Write-Step "baslatiliyor: $ServiceName"
  Start-Service -Name $ServiceName -ErrorAction Stop
  Start-Sleep -Seconds 2
  $first = Get-ServicePid
  Start-Sleep -Seconds $StableSeconds
  $status = (Get-Service -Name $ServiceName).Status
  $last = Get-ServicePid
  if ($status -ne 'Running' -or -not $first -or $first -ne $last) {
    Write-Step "HATA: servis ayakta kalmadi (durum: $status, surec: $first -> $last)"
    return $false
  }
  return $true
}

# Program dosyalari: ayar, gunluk ve cihaz surucusu haric her sey.
function Get-ProgramItem {
  param([string]$From)
  return Get-ChildItem -LiteralPath $From -Force |
    Where-Object { $_.Name -notlike 'appsettings*' -and $_.Name -ne 'logs' -and $_.Name -notlike 'cidshow_*' }
}

function Copy-Program {
  param([string]$From)
  Get-ProgramItem -From $From |
    ForEach-Object { Copy-Item -LiteralPath $_.FullName -Destination $InstallDir -Recurse -Force }
}

function Test-SameFile {
  param([string]$A, [string]$B)
  if (-not (Test-Path -LiteralPath $A) -or -not (Test-Path -LiteralPath $B)) { return $false }
  return (Get-FileHash -LiteralPath $A -Algorithm SHA256).Hash -eq (Get-FileHash -LiteralPath $B -Algorithm SHA256).Hash
}

# Yeni surumun butun dosyalari kurulu mu (yarim kalmis bir kopyalama "ayni" sayilmaz).
function Test-AlreadyInstalled {
  $root = (Get-Item -LiteralPath $NewDir).FullName.TrimEnd('\')
  $files = Get-ProgramItem -From $root | ForEach-Object {
    if ($_.PSIsContainer) { Get-ChildItem -LiteralPath $_.FullName -Recurse -File -Force } else { $_ }
  }
  foreach ($f in $files) {
    if (-not (Test-SameFile $f.FullName (Join-Path $InstallDir $f.FullName.Substring($root.Length + 1)))) { return $false }
  }
  return $true
}

# Acilista dusen programi Windows 5 sn sonra kendisi baslatir ve dosyalari yeniden
# kilitleyebilir: kopyalama duserse servis tekrar durdurulup yeniden denenir.
function Copy-ProgramWithRetry {
  param([string]$From)
  for ($attempt = 1; ; $attempt++) {
    try { Stop-Bridge; Copy-Program -From $From; return }
    catch {
      if ($attempt -ge 4) { throw }
      Write-Step "kopyalama denemesi $attempt basarisiz, yeniden denenecek: $($_.Exception.Message)"
      Start-Sleep -Seconds 3
    }
  }
}

function Get-LatestBackup {
  $parent = Split-Path $InstallDir
  $leaf = Split-Path $InstallDir -Leaf
  return Get-ChildItem -LiteralPath $parent -Directory |
    Where-Object { $_.Name -like "$leaf.yedek-*" } | Sort-Object Name | Select-Object -Last 1
}

function Invoke-Rollback {
  param([string]$From)
  Write-Step "GERI ALMA: $From"
  # Kopyalama dusse bile servis baslatilmaya calisilir: kopru kapali birakilmaz.
  $copied = $true
  try { Copy-ProgramWithRetry -From $From }
  catch { Write-Step "HATA: eski dosyalar geri kopyalanamadi: $($_.Exception.Message)"; $copied = $false }
  $running = $false
  try { $running = Start-BridgeVerified }
  catch { Write-Step "HATA: $($_.Exception.Message)" }
  if ($copied -and $running) {
    Write-Step 'GERI ALMA TAMAM - kopru eski surumle calisiyor.'
    return
  }
  Write-Step 'GERI ALMA TAMAMLANAMADI - MUDAHALE GEREKIYOR.'
  exit 2
}

# --- On kontroller ----------------------------------------------------------
if (-not (Get-Service -Name $ServiceName -ErrorAction SilentlyContinue)) {
  throw "[update-bridge] servis bulunamadi: $ServiceName - once install-service.ps1 ile kurun."
}
if (-not (Test-Path -LiteralPath $exePath)) { throw "[update-bridge] kurulu program bulunamadi: $exePath" }
$servicePath = "$((Get-CimInstance Win32_Service -Filter "Name='$ServiceName'").PathName)".Trim().Trim('"')
if ($servicePath -ne $exePath) {
  throw "[update-bridge] servis baska bir programi calistiriyor: $servicePath (beklenen $exePath)"
}

if ($Rollback) {
  $latest = Get-LatestBackup
  if (-not $latest) { throw '[update-bridge] geri alinamaz: yedek klasoru yok.' }
  if ($DryRun) { Write-Step "DRY-RUN: geri yuklenecek yedek: $($latest.FullName)"; return }
  Invoke-Rollback -From $latest.FullName
  return
}

if (-not $NewDir) { throw '[update-bridge] -NewDir zorunlu (ya da -Rollback kullanin).' }
$newExe = Join-Path $NewDir 'CallerBridge.exe'
if (-not (Test-Path -LiteralPath $newExe)) { throw "[update-bridge] yeni program bulunamadi: $newExe" }
if (-not (Test-Path -LiteralPath (Join-Path $NewDir 'CallerBridge.dll'))) {
  throw '[update-bridge] CallerBridge.dll yok - klasor eksik kopyalanmis.'
}
if (-not (Test-Path -LiteralPath $settingsPath)) { throw "[update-bridge] kurulu ayar dosyasi yok: $settingsPath" }
$bridge = (Get-Content -LiteralPath $settingsPath -Raw | ConvertFrom-Json).Bridge
if (-not $bridge.DeviceHardwareId) {
  Write-Step 'UYARI: DeviceHardwareId bos - USB kopmasi algilanmaz (ADR-016 12. madde).'
}
if (-not (Test-Path -LiteralPath (Join-Path $InstallDir 'cidshow_x64\cid.dll'))) {
  Write-Step 'UYARI: cidshow_x64\cid.dll yok - cihaz acilamaz.'
}
if (Test-AlreadyInstalled) {
  # Ikinci calistirma: yeni surumun yedegi alinirsa -Rollback eskiye donemezdi.
  Write-Step 'yeni surum zaten kurulu - kopyalama yapilmayacak.'
  if ($DryRun) { Write-Step 'DRY-RUN: hicbir sey yapilmadi.'; return }
  if (Start-BridgeVerified) { Write-Step 'TAMAM - kopru calisiyor.'; return }
  Write-Step 'HATA: kopru ayakta kalmadi - geri almak icin -Rollback kullanin.'
  exit 1
}
$backup = "$InstallDir.yedek-$(Get-Date -Format 'yyyyMMdd-HHmmss')"
# Onceki calistirma kopyalama sirasinda kesildiyse (elektrik) kurulu dosyalar
# karisiktir: yedegi alinmaz, eldeki son saglam yedek kullanilir.
$previous = Get-LatestBackup
$interrupted = $previous -and (Test-SameFile (Join-Path $NewDir 'CallerBridge.dll') (Join-Path $InstallDir 'CallerBridge.dll'))
if ($interrupted) { $backup = $previous.FullName }
Write-Step "kurulu : $InstallDir"
Write-Step "yeni   : $NewDir"
Write-Step "yedek  : $backup"
if ($DryRun) { Write-Step 'DRY-RUN: hicbir sey yapilmadi.'; return }

# --- Uygulama ---------------------------------------------------------------
$backupReady = $false
try {
  Stop-Bridge
  if (-not $interrupted) {
    Write-Step 'yedek aliniyor'
    # Yarim kalan yedek -Rollback'e gorunmez: gercek adini ancak tamamlaninca alir.
    $partial = "$InstallDir.yarim-yedek"
    if (Test-Path -LiteralPath $partial) { Remove-Item -LiteralPath $partial -Recurse -Force }
    New-Item -ItemType Directory -Path $partial | Out-Null
    Get-ChildItem -LiteralPath $InstallDir -Force | Where-Object { $_.Name -ne 'logs' } |
      ForEach-Object { Copy-Item -LiteralPath $_.FullName -Destination $partial -Recurse -Force }
    Rename-Item -LiteralPath $partial -NewName (Split-Path $backup -Leaf)
  }
  $backupReady = $true
  Write-Step 'yeni program kopyalaniyor (ayar ve cihaz surucusu korunur)'
  Copy-ProgramWithRetry -From $NewDir
  if (-not (Test-AlreadyInstalled)) { throw 'kopyalama dogrulanamadi (SHA256 farkli)' }
  if (-not (Start-BridgeVerified)) { throw 'yeni surum ayakta kalmadi' }
}
catch {
  Write-Step "HATA: $($_.Exception.Message)"
  if ($backupReady) { Invoke-Rollback -From $backup }
  else {
    try { [void](Start-BridgeVerified) }
    catch { Write-Step "HATA: servis baslatilamadi: $($_.Exception.Message)" }
  }
  exit 1
}
Write-Step 'TAMAM - kopru yeni surumle calisiyor.'
Write-Step 'Program ayakta; cihazin calistigi ancak arama ile anlasilir: dukkani ara, numara kasada gorunmeli.'
