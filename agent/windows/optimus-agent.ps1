<#
  Optimus agent for Windows: makes this PC part of Saketh's fleet (the-system, docs/fleet.md).
  One WebSocket to <server>/api/fleet with this PC's own fleet-only token; Optimus can then, from any device:
  play / pause / next / previous (Windows media sessions), volume and mute, open a web page or YouTube video,
  lock the screen, ring the PC ("find my laptop"), say something out loud, and read its state (battery, network,
  volume, what is playing). Nothing else: no commands, no files.

  Windows PowerShell 5.1, no installs, no admin.
    powershell -ExecutionPolicy Bypass -File optimus-agent.ps1 -Pair 123456 -Server https://... -Name "Laptop"
        trade the pairing code from the app (Settings > Fleet > Open the fleet page > Add a computer) for a token
    powershell -ExecutionPolicy Bypass -File optimus-agent.ps1 -Install     start at every login (Startup folder), and now
    powershell -ExecutionPolicy Bypass -File optimus-agent.ps1 -Uninstall   stop starting at login
    powershell -ExecutionPolicy Bypass -File optimus-agent.ps1 -Test        print this PC's state and exit
  Files: %APPDATA%\OptimusAgent\config.json (server, id, token, name) and agent.log.
#>
param([string]$Pair, [string]$Server, [string]$Name, [switch]$Install, [switch]$Uninstall, [switch]$Test)

$ErrorActionPreference = 'Stop'
[Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12
$Version = '1.2'
$Dir = Join-Path $env:APPDATA 'OptimusAgent'
$CfgFile = Join-Path $Dir 'config.json'
$LogFile = Join-Path $Dir 'agent.log'
New-Item -ItemType Directory -Force -Path $Dir | Out-Null

function Log([string]$m) {
  $line = "$(Get-Date -Format 'yyyy-MM-dd HH:mm:ss') $m"
  try {
    if ((Test-Path $LogFile) -and (Get-Item $LogFile).Length -gt 1MB) { Move-Item -Force $LogFile "$LogFile.old" }
    Add-Content -Path $LogFile -Value $line -Encoding UTF8
  } catch {}
  if ($Test -or $Pair) { Write-Host $line }
}

# ---------------------------------------------------------------- pairing and install
if ($Pair) {
  if (-not $Server) { throw 'Give -Server (the address The System uses, e.g. https://...)' }
  $Server = $Server.TrimEnd('/')
  $id = 'pc-' + ([guid]::NewGuid().ToString('N').Substring(0, 10))
  if (-not $Name) { $Name = $env:COMPUTERNAME }
  $body = @{ code = $Pair; id = $id; name = $Name; kind = 'computer' } | ConvertTo-Json
  $r = Invoke-RestMethod -Method Post -Uri "$Server/api/fleet/pair" -Body $body -ContentType 'application/json'
  @{ server = $Server; id = $r.id; token = $r.token; name = $Name } | ConvertTo-Json | Set-Content -Path $CfgFile -Encoding UTF8
  Log "Paired as $Name ($($r.id)). Next: run with -Install to start it at login."
  exit 0
}

$StartupLink = Join-Path ([Environment]::GetFolderPath('Startup')) 'OptimusAgent.vbs'
if ($Install) {
  $target = Join-Path $Dir 'optimus-agent.ps1'
  if ($PSCommandPath -ne $target) { Copy-Item -Force $PSCommandPath $target }
  # A .vbs launcher runs PowerShell with no window at all (a hidden PowerShell window still flashes).
  # VBScript: Run "powershell.exe ... -File ""<path>""", 0, False  (a quote inside a VBScript string is doubled)
  $q = [char]34
  $run = "powershell.exe -NoProfile -WindowStyle Hidden -ExecutionPolicy Bypass -File $q$q$target$q$q"
  "CreateObject(${q}Wscript.Shell${q}).Run $q$run$q, 0, False" | Set-Content -Path $StartupLink -Encoding ASCII
  Start-Process -FilePath 'wscript.exe' -ArgumentList "`"$StartupLink`""
  Write-Host "Installed: starts at login ($StartupLink) and is running now. Log: $LogFile"
  exit 0
}
if ($Uninstall) {
  Remove-Item -Force -ErrorAction SilentlyContinue $StartupLink
  Get-CimInstance Win32_Process -Filter "Name='powershell.exe'" | Where-Object { $_.CommandLine -like '*optimus-agent.ps1*' -and $_.ProcessId -ne $PID } | ForEach-Object { Stop-Process -Id $_.ProcessId -Force }
  Write-Host 'Uninstalled: no longer starts at login, and stopped.'
  exit 0
}

# ---------------------------------------------------------------- Windows APIs
Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
namespace OptimusAgent {
  [Guid("5CDF2C82-841E-4546-9722-0CF74078229A"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
  interface IAudioEndpointVolume {
    int f(); int g(); int h(); int i();
    int SetMasterVolumeLevelScalar(float fLevel, Guid pguidEventContext);
    int j();
    int GetMasterVolumeLevelScalar(out float pfLevel);
    int k(); int l(); int m(); int n();
    int SetMute([MarshalAs(UnmanagedType.Bool)] bool bMute, Guid pguidEventContext);
    int GetMute(out bool pbMute);
  }
  [Guid("D666063F-1587-4E43-81F1-B948E807363F"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
  interface IMMDevice { int Activate(ref Guid id, int clsCtx, int activationParams, out IAudioEndpointVolume aev); }
  [Guid("A95664D2-9614-4F35-A746-DE8DB63617E6"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
  interface IMMDeviceEnumerator { int f(); int GetDefaultAudioEndpoint(int dataFlow, int role, out IMMDevice endpoint); }
  [ComImport, Guid("BCDE0395-E52F-467C-8E3D-C4579291692E")] class MMDeviceEnumeratorComObject { }
  public static class Audio {
    static IAudioEndpointVolume Vol() {
      var en = new MMDeviceEnumeratorComObject() as IMMDeviceEnumerator;
      IMMDevice dev = null; Marshal.ThrowExceptionForHR(en.GetDefaultAudioEndpoint(0, 1, out dev));
      IAudioEndpointVolume v = null; var iid = typeof(IAudioEndpointVolume).GUID;
      Marshal.ThrowExceptionForHR(dev.Activate(ref iid, 23, 0, out v)); return v;
    }
    public static float Volume {
      get { float v = -1; Marshal.ThrowExceptionForHR(Vol().GetMasterVolumeLevelScalar(out v)); return v; }
      set { Marshal.ThrowExceptionForHR(Vol().SetMasterVolumeLevelScalar(value, Guid.Empty)); }
    }
    public static bool Mute {
      get { bool m; Marshal.ThrowExceptionForHR(Vol().GetMute(out m)); return m; }
      set { Marshal.ThrowExceptionForHR(Vol().SetMute(value, Guid.Empty)); }
    }
  }
  public static class Keys {
    [DllImport("user32.dll")] static extern void keybd_event(byte vk, byte scan, uint flags, UIntPtr extra);
    public static void Press(byte vk) { keybd_event(vk, 0, 1, UIntPtr.Zero); keybd_event(vk, 0, 3, UIntPtr.Zero); }
  }
}
'@
Add-Type -AssemblyName System.Speech
Add-Type -AssemblyName System.Runtime.WindowsRuntime

# WinRT async -> result (Windows media sessions).
$script:AsTask = ([System.WindowsRuntimeSystemExtensions].GetMethods() | Where-Object {
  $_.Name -eq 'AsTask' -and $_.GetParameters().Count -eq 1 -and $_.GetParameters()[0].ParameterType.Name -eq 'IAsyncOperation`1' })[0]
function Await($op, [Type]$type) { $t = $script:AsTask.MakeGenericMethod($type).Invoke($null, @($op)); [void]$t.Wait(5000); $t.Result }
[void][Windows.Media.Control.GlobalSystemMediaTransportControlsSessionManager, Windows.Media.Control, ContentType = WindowsRuntime]
function MediaSession {
  try {
    $mgr = Await ([Windows.Media.Control.GlobalSystemMediaTransportControlsSessionManager]::RequestAsync()) ([Windows.Media.Control.GlobalSystemMediaTransportControlsSessionManager])
    return $mgr.GetCurrentSession()
  } catch { return $null }
}
function AwaitBool($op) { Await $op ([bool]) }
function AllSessions {
  try {
    $mgr = Await ([Windows.Media.Control.GlobalSystemMediaTransportControlsSessionManager]::RequestAsync()) ([Windows.Media.Control.GlobalSystemMediaTransportControlsSessionManager])
    return @($mgr.GetSessions())
  } catch { return @() }
}
function FindSession([string]$pattern) { AllSessions | Where-Object { $_.SourceAppUserModelId -match $pattern } | Select-Object -First 1 }

$script:Voice = New-Object System.Speech.Synthesis.SpeechSynthesizer
$script:Ring = $null; $script:RingUntil = [DateTime]::MinValue; $script:RingVol = $null

# ---------------------------------------------------------------- actions
$Tools = @('media_control', 'set_volume', 'open_url', 'screen_action', 'ring', 'speak', 'device_state')

# Music on this PC is Psysonic (Navidrome client). The server names the phone's music app (Symfonium); here any
# music app means Psysonic (2026-12-09: "play music on my computer" resumed a Chrome video instead).
$MusicApps = '^(symfonium|symphonium|psysonic|music|navidrome|subsonic)$'
$PsysonicId = 'dev.psysonic.player'

function Act-Music([string]$action) {
  $s = FindSession 'psysonic'
  if (-not $s) {
    if ($action -ne 'play') { return @{ ok = $false; text = 'Psysonic is not open on this computer.' } }
    try { Start-Process "shell:AppsFolder\$PsysonicId" } catch {
      $exe = Join-Path $env:LOCALAPPDATA 'Programs\Psysonic\psysonic.exe'
      if (-not (Test-Path $exe)) { return @{ ok = $false; text = 'Psysonic is not installed on this computer.' } }
      Start-Process $exe
    }
    for ($i = 0; $i -lt 30 -and -not $s; $i++) { Start-Sleep -Milliseconds 500; $s = FindSession 'psysonic' }
    if (-not $s) { return @{ ok = $true; text = 'Opened Psysonic. Press play there: it is not ready for remote play yet.' } }
  }
  if ($action -eq 'play') {
    # Like a phone: starting music pauses whatever else plays (a video in Chrome).
    foreach ($o in AllSessions) {
      if ($o.SourceAppUserModelId -notmatch 'psysonic' -and $o.GetPlaybackInfo().PlaybackStatus.ToString() -eq 'Playing') { [void](AwaitBool $o.TryPauseAsync()) }
    }
    if ($s.GetPlaybackInfo().PlaybackStatus.ToString() -eq 'Playing') { return @{ ok = $true; text = 'Psysonic is already playing.' } }
  }
  $ok = switch ($action) {
    'play' { AwaitBool $s.TryPlayAsync() } 'pause' { AwaitBool $s.TryPauseAsync() } 'stop' { AwaitBool $s.TryStopAsync() }
    'next' { AwaitBool $s.TrySkipNextAsync() } 'previous' { AwaitBool $s.TrySkipPreviousAsync() } default { $false }
  }
  if ($ok) { return @{ ok = $true; text = "Sent $action to Psysonic." } }
  if ($action -eq 'pause' -and $s.GetPlaybackInfo().PlaybackStatus.ToString() -ne 'Playing') { return @{ ok = $true; text = 'Psysonic is already paused.' } }
  @{ ok = $false; text = "Psysonic did not take $action (nothing queued?)." }
}

function Act-Media([string]$action, [string]$app = '') {
  $app = $app.Trim().ToLower()
  if ($app -match $MusicApps) { return Act-Music $action }
  if ($app) {
    # Another named app: only its own session, never whatever happens to be current.
    $s = FindSession ([regex]::Escape(($app -replace '\s', '')))
    if (-not $s) { return @{ ok = $false; text = "$app is not on this computer (or not playing anything)." } }
    $ok = switch ($action) {
      'play' { AwaitBool $s.TryPlayAsync() } 'pause' { AwaitBool $s.TryPauseAsync() } 'stop' { AwaitBool $s.TryStopAsync() }
      'next' { AwaitBool $s.TrySkipNextAsync() } 'previous' { AwaitBool $s.TrySkipPreviousAsync() } default { $false }
    }
    return @{ ok = [bool]$ok; text = $(if ($ok) { "Sent $action to $app." } else { "$app did not take $action." }) }
  }
  $s = MediaSession
  if ($s) {
    $ok = switch ($action) {
      'play' { AwaitBool $s.TryPlayAsync() } 'pause' { AwaitBool $s.TryPauseAsync() } 'stop' { AwaitBool $s.TryStopAsync() }
      'next' { AwaitBool $s.TrySkipNextAsync() } 'previous' { AwaitBool $s.TrySkipPreviousAsync() } default { $false }
    }
    if ($ok) { return @{ ok = $true; text = "Sent $action to $($s.SourceAppUserModelId -replace '\.exe$|!.*$', '')." } }
  }
  $vk = switch ($action) { 'next' { 0xB0 } 'previous' { 0xB1 } 'stop' { 0xB2 } default { 0xB3 } }
  if ($action -in 'play', 'pause' -and $s) {
    $st = $s.GetPlaybackInfo().PlaybackStatus.ToString()
    if (($action -eq 'play' -and $st -eq 'Playing') -or ($action -eq 'pause' -and $st -ne 'Playing')) { return @{ ok = $true; text = 'Already so.' } }
  }
  [OptimusAgent.Keys]::Press([byte]$vk)
  @{ ok = $true; text = "Pressed the $action media key." }
}

function Act-Volume([string]$level) {
  $l = $level.Trim().ToLower().TrimEnd('%').Replace(' percent', '')
  $v = [OptimusAgent.Audio]::Volume
  switch -regex ($l) {
    '^(up|louder)$' { [OptimusAgent.Audio]::Mute = $false; [OptimusAgent.Audio]::Volume = [Math]::Min(1, $v + 0.1) }
    '^(down|quieter)$' { [OptimusAgent.Audio]::Volume = [Math]::Max(0, $v - 0.1) }
    '^mute$' { [OptimusAgent.Audio]::Mute = $true; return @{ ok = $true; text = 'Muted.' } }
    '^unmute$' { [OptimusAgent.Audio]::Mute = $false }
    '^(max|full)$' { [OptimusAgent.Audio]::Mute = $false; [OptimusAgent.Audio]::Volume = 1 }
    '^\d{1,3}$' { [OptimusAgent.Audio]::Mute = $false; [OptimusAgent.Audio]::Volume = [Math]::Min(100, [int]$l) / 100 }
    default { return @{ ok = $false; text = "Volume level `"$level`" not understood." } }
  }
  @{ ok = $true; text = "Volume $([Math]::Round([OptimusAgent.Audio]::Volume * 100))%." }
}

function Act-OpenUrl([string]$url) {
  if ($url -notmatch '^https?://') { return @{ ok = $false; text = 'Only web addresses (http or https) can be opened.' } }
  Start-Process $url
  @{ ok = $true; text = "Opened $url." }
}

function Act-Screen([string]$action) {
  if ($action -ne 'lock') { return @{ ok = $false; text = "The computer can only lock (not $action)." } }
  Start-Process rundll32.exe -ArgumentList 'user32.dll,LockWorkStation'
  @{ ok = $true; text = 'Locked.' }
}

function Stop-Ring {
  if ($script:Ring) { $script:Ring.Stop(); $script:Ring = $null }
  if ($null -ne $script:RingVol) { try { [OptimusAgent.Audio]::Volume = $script:RingVol } catch {}; $script:RingVol = $null }
}
function Act-Ring([bool]$stop) {
  Stop-Ring
  if ($stop) { return @{ ok = $true; text = 'Stopped ringing.' } }
  $wav = Join-Path $env:WINDIR 'Media\Alarm01.wav'
  if (-not (Test-Path $wav)) { $wav = Join-Path $env:WINDIR 'Media\Windows Ringin.wav' }
  $script:RingVol = [OptimusAgent.Audio]::Volume
  [OptimusAgent.Audio]::Mute = $false; [OptimusAgent.Audio]::Volume = 1
  $script:Ring = New-Object System.Media.SoundPlayer $wav
  $script:Ring.PlayLooping()
  $script:RingUntil = (Get-Date).AddSeconds(45)
  @{ ok = $true; text = 'Ringing.' }
}

function Act-Speak([string]$text) {
  if (-not $text) { return @{ ok = $false; text = 'Nothing to say.' } }
  $script:Voice.SpeakAsync($text) | Out-Null
  @{ ok = $true; text = 'Said it.' }
}

function Get-State {
  $o = [ordered]@{}
  $b = Get-CimInstance Win32_Battery -ErrorAction SilentlyContinue | Select-Object -First 1
  if ($b) { $o.battery = [int]$b.EstimatedChargeRemaining; $o.charging = ($b.BatteryStatus -in 2, 6, 7, 8, 9) } else { $o.charging = $true; $o.power = 'mains' }
  $up = [System.Net.NetworkInformation.NetworkInterface]::GetAllNetworkInterfaces() | Where-Object { $_.OperationalStatus -eq 'Up' -and $_.NetworkInterfaceType -ne 'Loopback' -and $_.Description -notmatch 'Virtual|Hyper-V|VPN|TAP|Tailscale|WARP|Loopback' }
  $o.network = if ($up | Where-Object { $_.NetworkInterfaceType -eq 'Wireless80211' }) { 'Wi-Fi' } elseif ($up | Where-Object { $_.NetworkInterfaceType -eq 'Ethernet' }) { 'Ethernet' } elseif ($up) { 'online' } else { 'offline' }
  try { $o.volume = [int][Math]::Round([OptimusAgent.Audio]::Volume * 100); $o.muted = [OptimusAgent.Audio]::Mute } catch {}
  $o.ringing = [bool]$script:Ring
  $s = MediaSession
  if ($s) {
    try {
      $p = Await ($s.TryGetMediaPropertiesAsync()) ([Windows.Media.Control.GlobalSystemMediaTransportControlsSessionMediaProperties])
      $st = $s.GetPlaybackInfo().PlaybackStatus.ToString()
      $pos = $s.GetTimelineProperties().Position.TotalMilliseconds
      $o.playing = [ordered]@{ app = ($s.SourceAppUserModelId -replace '\.exe$|!.*$', ''); title = $p.Title; artist = $p.Artist; state = $(if ($st -eq 'Playing') { 'playing' } else { 'paused' }); position = [long]$pos }
    } catch { $o.playing = $null }
  } else { $o.playing = $null }
  $o
}

function Invoke-Tool([string]$tool, $a) {
  try {
    switch ($tool) {
      'media_control' { return Act-Media ([string]$a.action) ([string]$a.app) }
      'set_volume' { return Act-Volume ([string]$a.level) }
      'open_url' { return Act-OpenUrl ([string]$a.url) }
      'screen_action' { return Act-Screen ([string]$a.action) }
      'ring' { return Act-Ring ([bool]$a.stop) }
      'speak' { return Act-Speak ([string]$a.text) }
      'device_state' { return @{ ok = $true; text = (Get-State | ConvertTo-Json -Compress -Depth 4) } }
      default { return @{ ok = $false; text = "This computer can't do $tool." } }
    }
  } catch { return @{ ok = $false; text = "Failed: $($_.Exception.Message)" } }
}

if ($Test) { Get-State | ConvertTo-Json -Depth 4; exit 0 }

# ---------------------------------------------------------------- the link
if (-not (Test-Path $CfgFile)) { Log "Not paired: run with -Pair <code> -Server <address> first."; exit 1 }
$cfg = Get-Content $CfgFile -Raw | ConvertFrom-Json
$created = $false
$mutex = New-Object System.Threading.Mutex($true, 'Local\OptimusAgent', [ref]$created)
if (-not $created) { Log 'Already running.'; exit 0 }

function Send-Json($ws, $obj) {
  $bytes = [Text.Encoding]::UTF8.GetBytes(($obj | ConvertTo-Json -Compress -Depth 6))
  [void]$ws.SendAsync([ArraySegment[byte]]::new($bytes), 'Text', $true, [Threading.CancellationToken]::None).Wait(10000)
}

$backoff = 5
while ($true) {
  $ws = $null
  try {
    $ws = New-Object System.Net.WebSockets.ClientWebSocket
    $ws.Options.SetRequestHeader('Authorization', "Bearer $($cfg.token)")
    $ws.Options.KeepAliveInterval = [TimeSpan]::FromSeconds(80) # under Cloudflare's 100 s idle timeout
    $uri = [Uri](($cfg.server -replace '^http', 'ws') + '/api/fleet')
    [void]$ws.ConnectAsync($uri, [Threading.CancellationToken]::None).Wait(20000)
    if ($ws.State -ne 'Open') { throw "could not connect ($($ws.State))" }
    Send-Json $ws @{ type = 'hello'; id = $cfg.id; name = $cfg.name; kind = 'computer'; tools = $Tools; aliases = @($env:COMPUTERNAME); app = "windows-agent $Version" }
    Log "Connected to $($cfg.server) as $($cfg.name)."
    $buf = New-Object byte[] 65536
    $ms = New-Object IO.MemoryStream
    $task = $null
    while ($ws.State -eq 'Open') {
      if (-not $task) { $task = $ws.ReceiveAsync([ArraySegment[byte]]::new($buf), [Threading.CancellationToken]::None) }
      if ($script:Ring -and (Get-Date) -gt $script:RingUntil) { Stop-Ring }
      if (-not $task.Wait(1000)) { continue }
      $res = $task.Result; $task = $null
      if ($res.MessageType -eq 'Close') { break }
      $ms.Write($buf, 0, $res.Count)
      if (-not $res.EndOfMessage) { continue }
      $text = [Text.Encoding]::UTF8.GetString($ms.ToArray()); $ms.SetLength(0)
      $m = $text | ConvertFrom-Json
      if ($m.type -eq 'welcome') { $backoff = 5; continue }
      if ($m.type -eq 'update') {
        # A newer agent from the hub: check it, write it over this script, start it, and stop this one.
        $bytes = [Convert]::FromBase64String([string]$m.file)
        $sha = [Security.Cryptography.SHA256]::Create()
        $hash = -join ($sha.ComputeHash($bytes) | ForEach-Object { $_.ToString('x2') })
        if ($hash -ne [string]$m.sha256) { Log "Update $($m.version) ignored: checksum does not match."; continue }
        [IO.File]::WriteAllBytes($PSCommandPath, $bytes)
        Log "Updated to $($m.version); restarting."
        try { $ws.Dispose() } catch {}
        $mutex.ReleaseMutex(); $mutex.Dispose()
        if (Test-Path $StartupLink) { Start-Process -FilePath 'wscript.exe' -ArgumentList "`"$StartupLink`"" }
        else { Start-Process -FilePath 'powershell.exe' -WindowStyle Hidden -ArgumentList "-NoProfile -ExecutionPolicy Bypass -File `"$PSCommandPath`"" }
        exit 0
      }
      if ($m.type -eq 'run') {
        $r = Invoke-Tool ([string]$m.tool) $m.args
        Log "$($m.tool) -> $($r.ok) $($r.text)"
        Send-Json $ws @{ type = 'result'; id = $m.id; ok = [bool]$r.ok; text = [string]$r.text }
      }
    }
    Log "Disconnected ($($ws.CloseStatus) $($ws.CloseStatusDescription))."
  } catch {
    Log "Link error: $($_.Exception.InnerException.Message) $($_.Exception.Message)"
  } finally { if ($ws) { $ws.Dispose() } }
  Start-Sleep -Seconds $backoff
  $backoff = [Math]::Min($backoff * 2, 300)
}
