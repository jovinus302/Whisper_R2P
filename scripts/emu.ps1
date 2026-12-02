# Galaxy Tab S6 emulator helper for local plugin testing.
#
#   .\scripts\emu.ps1 start     boot the emulator (proxy + corporate CA), wait until ready
#   .\scripts\emu.ps1 deploy    build the plugin and copy it into the vault on the emulator
#   .\scripts\emu.ps1 vault     copy the notes of the PC vault (r2pvault) onto the emulator
#   .\scripts\emu.ps1 open      (re)start Obsidian on the emulator
#   .\scripts\emu.ps1 stop      shut the emulator down
#
# Files go in through `adb exec-in` (a stdin stream) because `adb push` is reset on this network.
# The corporate CA is mounted over the system store in RAM, so it is re-applied on every start.
param(
  [Parameter(Position = 0)][ValidateSet('start', 'deploy', 'vault', 'open', 'stop')][string]$Command = 'start',
  [string]$Avd = 'Galaxy_Tab_S6_API31',
  [string]$PcVault,
  [string]$DeviceVault = '/sdcard/Documents/r2pvault',
  [string]$CaDir = (Join-Path $env:USERPROFILE '.android\r2p-emulator\ca'),
  [switch]$NoBuild
)
$ErrorActionPreference = 'Stop'
$repo = Split-Path $PSScriptRoot
if (-not $PcVault) { $PcVault = Join-Path (Split-Path $repo) 'r2pvault' }
$sdk = $env:ANDROID_HOME
if (-not $sdk) { $sdk = Join-Path $env:LOCALAPPDATA 'Android\Sdk' }
$adb = Join-Path $sdk 'platform-tools\adb.exe'
$emulator = Join-Path $sdk 'emulator\emulator.exe'
$pluginId = (Get-Content (Join-Path $repo 'manifest.json') -Raw | ConvertFrom-Json).id
$app = 'md.obsidian'

function Invoke-Adb { & $adb @args; if ($LASTEXITCODE -ne 0) { throw "adb $($args -join ' ') failed ($LASTEXITCODE)" } }

function Test-Running { (& $adb devices) -match '^emulator-\d+\s+device' }

# PowerShell 5.1 corrupts binary data in its own pipeline, so the redirect is done by cmd.
function Send-File([string]$Local, [string]$RemoteCommand) {
  cmd /c "`"$adb`" exec-in `"$RemoteCommand`" < `"$Local`""
  if ($LASTEXITCODE -ne 0) { throw "stream to emulator failed: $RemoteCommand" }
}

function Send-Tree([string]$LocalDir, [string]$RemoteDir, [string[]]$Items, [string[]]$Exclude = @()) {
  $tar = Join-Path $env:TEMP "r2p-emu-$([guid]::NewGuid().ToString('N')).tar"
  try {
    $tarArgs = @('-cf', $tar, '-C', $LocalDir) + ($Exclude | ForEach-Object { "--exclude=$_" }) + $Items
    & "$env:SystemRoot\System32\tar.exe" @tarArgs
    if ($LASTEXITCODE -ne 0) { throw 'tar failed' }
    Invoke-Adb shell "mkdir -p '$RemoteDir'"
    Send-File $tar "tar -x -C '$RemoteDir'"
  } finally { Remove-Item $tar -ErrorAction SilentlyContinue }
}

function Wait-Boot {
  & $adb wait-for-device
  foreach ($i in 1..90) {
    if ("$(& $adb shell getprop sys.boot_completed 2>$null)".Trim() -eq '1') { return }
    Start-Sleep -Seconds 3
  }
  throw 'emulator did not finish booting'
}

function Install-CorporateCa {
  $certs = @(Get-ChildItem $CaDir -File -ErrorAction SilentlyContinue)
  if ($certs.Count -eq 0) { Write-Host "no CA files in $CaDir, skipping"; return }
  & $adb root | Out-Null; Start-Sleep -Seconds 3; & $adb wait-for-device
  $store = '/system/etc/security/cacerts'
  if ("$(& $adb shell "mount | grep -c 'tmpfs on $store'")".Trim() -eq '0') {
    Invoke-Adb shell "rm -rf /data/local/tmp/cacerts && mkdir -p /data/local/tmp/cacerts && cp $store/* /data/local/tmp/cacerts/ && mount -t tmpfs tmpfs $store && cp /data/local/tmp/cacerts/* $store/ && rm -rf /data/local/tmp/cacerts"
  }
  foreach ($c in $certs) { Send-File $c.FullName "cat > $store/$($c.Name)" }
  Invoke-Adb shell "chown root:root $store/* && chmod 644 $store/* && chcon u:object_r:system_file:s0 $store/*"
  & $adb shell am force-stop $app | Out-Null
  Write-Host "corporate CA installed in the emulator ($($certs.Count) file(s))"
}

switch ($Command) {
  'start' {
    if (-not (Test-Running)) {
      $emuArgs = @('-avd', $Avd, '-netdelay', 'none', '-netspeed', 'full')
      $proxy = $env:HTTPS_PROXY; if (-not $proxy) { $proxy = $env:HTTP_PROXY }
      if ($proxy) { $emuArgs += @('-http-proxy', $proxy) }
      $log = Join-Path $env:TEMP 'r2p-emulator.log'
      Start-Process -FilePath $emulator -ArgumentList $emuArgs -RedirectStandardOutput $log -RedirectStandardError "$log.err"
      Write-Host "booting $Avd ..."
    }
    Wait-Boot
    Install-CorporateCa
    & $adb shell appops set $app MANAGE_EXTERNAL_STORAGE allow | Out-Null
    Write-Host 'emulator ready'
  }
  'deploy' {
    if (-not (Test-Running)) { throw 'emulator is not running: .\scripts\emu.ps1 start' }
    if (-not $NoBuild) { Push-Location $repo; try { npm run build; if ($LASTEXITCODE -ne 0) { throw 'build failed' } } finally { Pop-Location } }
    $dest = "$DeviceVault/.obsidian/plugins/$pluginId"
    Send-Tree $repo $dest @('main.js', 'manifest.json', 'styles.css')
    # Enable the plugin in the emulator's vault unless it is already listed there.
    $list = "$DeviceVault/.obsidian/community-plugins.json"
    $current = "$(& $adb shell "cat '$list' 2>/dev/null")"
    if ($current -notmatch [regex]::Escape("`"$pluginId`"")) {
      $ids = @(); if ($current.Trim()) { $ids = @($current | ConvertFrom-Json) }
      $json = '[' + ((@($ids) + $pluginId | ForEach-Object { "`"$_`"" }) -join ',') + ']'
      $tmp = New-TemporaryFile
      try { [IO.File]::WriteAllText($tmp, $json); Send-File $tmp "cat > '$list'" } finally { Remove-Item $tmp }
    }
    & $adb shell am force-stop $app | Out-Null
    Invoke-Adb shell monkey -p $app -c android.intent.category.LAUNCHER 1 | Out-Null
    Write-Host "deployed $pluginId to $dest and restarted Obsidian"
  }
  'vault' {
    if (-not (Test-Running)) { throw 'emulator is not running: .\scripts\emu.ps1 start' }
    if (-not (Test-Path $PcVault)) { throw "vault not found: $PcVault" }
    $items = @(Get-ChildItem $PcVault -Force | Where-Object { $_.Name -notin '.git', '.obsidian', '.trash' } | ForEach-Object { $_.Name })
    Send-Tree $PcVault $DeviceVault $items
    Write-Host "copied notes from $PcVault to $DeviceVault (.git and .obsidian left out)"
  }
  'open' {
    & $adb shell am force-stop $app | Out-Null
    Invoke-Adb shell monkey -p $app -c android.intent.category.LAUNCHER 1 | Out-Null
  }
  'stop' { if (Test-Running) { & $adb emu kill | Out-Null; Write-Host 'emulator stopped' } }
}
