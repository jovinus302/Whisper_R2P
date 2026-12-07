# Galaxy Tab S6 emulator helper for local plugin testing.
#
#   .\scripts\emu.ps1 start     boot the emulator (proxy + corporate CA), wait until ready
#   .\scripts\emu.ps1 deploy    build the plugin and copy it into the vault on the emulator
#   .\scripts\emu.ps1 vault     copy the notes of the PC vault (r2pvault) onto the emulator
#   .\scripts\emu.ps1 config [-Provider gateway|openrouter]
#                               put that provider's address, key (from .env) and models into the plugin on the emulator
#   .\scripts\emu.ps1 push -File <path>   copy a file (e.g. a recording) to /sdcard/Download on the emulator
#   .\scripts\emu.ps1 open      (re)start Obsidian on the emulator
#   .\scripts\emu.ps1 stop      shut the emulator down
#
# Files go in through `adb exec-in` (a stdin stream) because `adb push` is reset on this network.
# The corporate CA is mounted over the system store in RAM, so it is re-applied on every start.
param(
  [Parameter(Position = 0)][ValidateSet('start', 'deploy', 'vault', 'config', 'push', 'open', 'stop')][string]$Command = 'start',
  [string]$Avd = 'Galaxy_Tab_S6_API31',
  [string]$PcVault,
  [string]$File,
  [ValidateSet('gateway', 'openrouter')][string]$Provider = 'gateway',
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
    Invoke-Adb shell "monkey -p $app -c android.intent.category.LAUNCHER 1 >/dev/null 2>&1" | Out-Null
    Write-Host "deployed $pluginId to $dest and restarted Obsidian"
  }
  'vault' {
    if (-not (Test-Running)) { throw 'emulator is not running: .\scripts\emu.ps1 start' }
    if (-not (Test-Path $PcVault)) { throw "vault not found: $PcVault" }
    $items = @(Get-ChildItem $PcVault -Force | Where-Object { $_.Name -notin '.git', '.obsidian', '.trash' } | ForEach-Object { $_.Name })
    Send-Tree $PcVault $DeviceVault $items
    Write-Host "copied notes from $PcVault to $DeviceVault (.git and .obsidian left out)"
  }
  'config' {
    if (-not (Test-Running)) { throw 'emulator is not running: .\scripts\emu.ps1 start' }
    # Keys go from .env straight into the emulator's data.json; they are never printed.
    $envFile = Join-Path $repo '.env'
    if (-not (Test-Path $envFile)) { throw "missing $envFile" }
    $vars = @{}
    foreach ($line in Get-Content $envFile) { if ($line -match '^\s*([A-Z_]+)\s*=\s*"?(.*?)"?\s*$') { $vars[$Matches[1]] = $Matches[2] } }
    # gateway: the plugin's built-in default models. openrouter: the models chosen in docs/spike-results.md.
    if ($Provider -eq 'openrouter') {
      if (-not $vars.OPENROUTER_API_KEY) { throw '.env needs OPENROUTER_API_KEY' }
      $url = 'https://openrouter.ai/api'; $key = $vars.OPENROUTER_API_KEY
      $models = @{ transcribe = @{ model = 'google/gemini-4-argon' }; llm = @{ summarizeModel = 'openai/gpt-6.2-sol'; lightModel = 'openai/gpt-5.4-mini'; adviseModel = 'openai/gpt-6.2-sol' } }
    } else {
      if (-not $vars.ANTHROPIC_BASE_URL -or -not $vars.ANTHROPIC_API_KEY) { throw '.env needs ANTHROPIC_BASE_URL and ANTHROPIC_API_KEY' }
      $url = $vars.ANTHROPIC_BASE_URL; $key = $vars.ANTHROPIC_API_KEY
      $models = @{ transcribe = @{ model = 'gemini/gemini-3.5-flash' }; llm = @{ summarizeModel = 'gpt-5.4'; lightModel = 'gpt-5.4-mini'; adviseModel = 'gpt-5.4' } }
    }
    $data = "$DeviceVault/.obsidian/plugins/$pluginId/data.json"
    $current = "$(& $adb shell "cat '$data' 2>/dev/null")"
    $settings = if ($current.Trim()) { $current | ConvertFrom-Json } else { [pscustomobject]@{} }
    foreach ($section in 'transcribe', 'llm') {
      if (-not $settings.$section) { $settings | Add-Member -NotePropertyName $section -NotePropertyValue ([pscustomobject]@{}) -Force }
      $settings.$section | Add-Member -NotePropertyName baseUrl -NotePropertyValue $url -Force
      $settings.$section | Add-Member -NotePropertyName apiKey -NotePropertyValue $key -Force
      foreach ($name in $models[$section].Keys) { $settings.$section | Add-Member -NotePropertyName $name -NotePropertyValue $models[$section][$name] -Force }
    }
    $tmp = New-TemporaryFile
    try { [IO.File]::WriteAllText($tmp, ($settings | ConvertTo-Json -Depth 20)); Send-File $tmp "cat > '$data'" } finally { Remove-Item $tmp }
    Write-Host "wrote $Provider address, key and models into $data"
    # A key already in Obsidian's keychain wins over data.json, so have the running plugin adopt and save the values.
    & $adb shell am force-stop $app | Out-Null
    Invoke-Adb shell "monkey -p $app -c android.intent.category.LAUNCHER 1 >/dev/null 2>&1" | Out-Null
    Start-Sleep -Seconds 10
    $appPid = "$(& $adb shell pidof $app)".Trim()
    & $adb forward tcp:9229 "localabstract:webview_devtools_remote_$appPid" | Out-Null
    $env:NO_PROXY = '127.0.0.1,localhost'
    try { & node (Join-Path $PSScriptRoot 'emu-apply-settings.mjs') 9229 $pluginId } finally { & $adb forward --remove tcp:9229 | Out-Null }
    if ($LASTEXITCODE -eq 2) { Write-Host 'plugin is not enabled yet: enable it in Obsidian (Settings > Community plugins); the settings in data.json apply on first load' }
    elseif ($LASTEXITCODE -ne 0) { throw 'could not apply the settings through the running plugin' }
  }
  'push' {
    if (-not (Test-Running)) { throw 'emulator is not running: .\scripts\emu.ps1 start' }
    if (-not $File -or -not (Test-Path $File)) { throw 'pass -File <existing file>' }
    $name = [IO.Path]::GetFileName($File) -replace "'", ''
    Send-File (Resolve-Path $File).Path "cat > '/sdcard/Download/$name'"
    & $adb shell "am broadcast -a android.intent.action.MEDIA_SCANNER_SCAN_FILE -d 'file:///sdcard/Download/$name'" | Out-Null
    Write-Host "copied to /sdcard/Download/$name"
  }
  'open' {
    & $adb shell am force-stop $app | Out-Null
    Invoke-Adb shell "monkey -p $app -c android.intent.category.LAUNCHER 1 >/dev/null 2>&1" | Out-Null
  }
  'stop' { if (Test-Running) { & $adb emu kill | Out-Null; Write-Host 'emulator stopped' } }
}
