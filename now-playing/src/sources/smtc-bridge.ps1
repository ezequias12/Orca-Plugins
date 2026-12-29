# Puente SMTC (System Media Transport Controls) de Windows 10/11 (respaldo PowerShell).
# Proceso persistente: lee comandos JSON por linea desde stdin y responde una linea JSON por pedido.
# Una linea mala o una sesion rota nunca cortan el loop: se responde ok=$false y se sigue.
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8
[Console]::InputEncoding = [System.Text.Encoding]::UTF8
$ErrorActionPreference = 'Continue'

Add-Type -AssemblyName System.Runtime.WindowsRuntime

$asTask = $null
foreach ($m in [System.WindowsRuntimeSystemExtensions].GetMethods()) {
  if ($m.Name -eq 'AsTask' -and $m.GetParameters().Count -eq 1) {
    $pt = $m.GetParameters()[0].ParameterType
    if ($pt.IsGenericType -and $pt.GetGenericTypeDefinition().Name -eq 'IAsyncOperation`1') { $asTask = $m; break }
  }
}

function Await-Result($operation, $resultType) {
  $method = $asTask.MakeGenericMethod($resultType)
  $task = $method.Invoke($null, @($operation))
  return $task.GetAwaiter().GetResult()
}

function Get-Prop($obj, $name) {
  if ($null -eq $obj) { return $null }
  $p = $obj.PSObject.Properties[$name]
  if ($null -eq $p) { return $null }
  return $p.Value
}

function Get-Bool($obj, $name) {
  $v = Get-Prop $obj $name
  if ($null -eq $v) { return $false }
  return [bool]$v
}

function Get-Str($obj, $name) {
  $v = Get-Prop $obj $name
  if ($null -eq $v) { return '' }
  return [string]$v
}

$manager = $null
function Ensure-Manager {
  if ($null -ne $script:manager) { return $script:manager }
  if ($null -eq $asTask) { return $null }
  try {
    $script:manager = Await-Result ([Windows.Media.Control.GlobalSystemMediaTransportControlsSessionManager, Windows.Media.Control, ContentType=WindowsRuntime]::RequestAsync()) ([Windows.Media.Control.GlobalSystemMediaTransportControlsSessionManager, Windows.Media.Control, ContentType=WindowsRuntime])
  } catch {
    [Console]::Error.WriteLine("SMTC sin administrador: $($_.Exception.Message)")
  }
  return $script:manager
}
$null = Ensure-Manager

$thumbCache = @{}
$thumbOrder = New-Object System.Collections.Generic.List[string]
$sentThumbKeys = @{}
$sentThumbOrder = New-Object System.Collections.Generic.List[string]
$epoch = [DateTime]::new(1970, 1, 1, 0, 0, 0, [DateTimeKind]::Utc)
$psDiskSearcher = $null
$psGpuMemSearcher = $null
$psGpuEngSearcher = $null
$psGpuAdapter = $null
$psGpuAdapterChecked = $false
$psLastGpuUtil = 0.0
$psLastGpuUtilAt = [DateTime]::MinValue
$psArchHost = $null
$psArchHelper = $null

function Ensure-ArchInfo {
  if ($null -ne $script:psArchHost) { return }
  $pa = ([string]$env:PROCESSOR_ARCHITECTURE).Trim().ToUpperInvariant()
  $w64 = ([string]$env:PROCESSOR_ARCHITEW6432).Trim().ToUpperInvariant()
  $helper = if ($pa -eq 'ARM64') { 'arm64' } elseif ($pa -eq 'AMD64') { 'x64' } elseif ($pa -eq 'X86') { 'x86' } else { 'unknown' }
  $hostArch = if ($w64 -eq 'ARM64') { 'arm64' } elseif ($w64 -eq 'AMD64') { 'x64' } else { $helper }
  $sysRoot = if ($env:SystemRoot) { $env:SystemRoot } else { 'C:\Windows' }
  if ($hostArch -ne 'arm64' -and (Test-Path (Join-Path $sysRoot 'Microsoft.NET\FrameworkArm64'))) {
    $hostArch = 'arm64'
  }
  $script:psArchHost = $hostArch
  $script:psArchHelper = $helper
}

function Read-SystemNet {
  try {
    $ifaces = [System.Net.NetworkInformation.NetworkInterface]::GetAllNetworkInterfaces()
    $rx = [int64]0; $tx = [int64]0; $cnt = 0
    foreach ($ni in $ifaces) {
      if ($ni.OperationalStatus -ne [System.Net.NetworkInformation.OperationalStatus]::Up) { continue }
      $t = $ni.NetworkInterfaceType
      if ($t -eq [System.Net.NetworkInformation.NetworkInterfaceType]::Loopback -or $t -eq [System.Net.NetworkInformation.NetworkInterfaceType]::Tunnel) { continue }
      $desc = [string]$ni.Description
      if ($desc -match 'Filter|QoS|WFP|LightWeight|Packet Scheduler|Virtual Adapter') { continue }
      try {
        $stats = $ni.GetIPStatistics()
        $rx += [int64]$stats.BytesReceived
        $tx += [int64]$stats.BytesSent
        $cnt += 1
      } catch {}
    }
    return [ordered]@{ rxBytes = $rx; txBytes = $tx; ifCount = $cnt }
  } catch {
    return $null
  }
}

function Read-SystemDisk {
  try {
    if ($null -eq $script:psDiskSearcher) {
      $script:psDiskSearcher = New-Object System.Management.ManagementObjectSearcher("SELECT DiskReadBytesPersec,DiskWriteBytesPersec FROM Win32_PerfRawData_PerfDisk_PhysicalDisk WHERE Name='_Total'")
    }
    $col = $script:psDiskSearcher.Get()
    try {
      foreach ($item in $col) {
        try {
          $r = [int64]$item['DiskReadBytesPersec']
          $w = [int64]$item['DiskWriteBytesPersec']
          return [ordered]@{ readBytes = $r; writeBytes = $w; drives = 1 }
        } finally {
          try { $item.Dispose() } catch {}
        }
      }
    } finally {
      try { $col.Dispose() } catch {}
    }
    return $null
  } catch {
    return $null
  }
}

function Ensure-GpuAdapter($liveLuids, $gpuFilter) {
  if ($script:psGpuAdapterChecked -and [string]::IsNullOrEmpty($gpuFilter)) { return $script:psGpuAdapter }
  $script:psGpuAdapterChecked = $true
  $list = @()
  try {
    foreach ($k in Get-ChildItem 'HKLM:\SOFTWARE\Microsoft\DirectX' -ErrorAction SilentlyContinue) {
      $v = Get-ItemProperty $k.PSPath -ErrorAction SilentlyContinue
      if (-not $v.Description -or $v.Description -match 'Basic Render|Remote') { continue }
      if ([uint32]$v.VendorId -eq 0x1414) { continue }
      $luidNum = [uint64]$v.AdapterLuid
      if ($luidNum -eq 0) { continue }
      $hi = [uint32]($luidNum -shr 32)
      $lo = [uint32]($luidNum -band 0xFFFFFFFF)
      $luidTag = ('luid_0x{0:X8}_0x{1:X8}_phys_0' -f $hi, $lo).ToUpperInvariant()
      if ($liveLuids.Count -gt 0 -and -not $liveLuids.ContainsKey($luidTag)) { continue }
      $ded = [uint64]$v.DedicatedVideoMemory
      $shr = [uint64]$v.SharedSystemMemory
      $name = ([string]$v.Description).Trim()
      if ($gpuFilter -and $name.ToLowerInvariant().IndexOf($gpuFilter.ToLowerInvariant()) -lt 0) { continue }
      $list += [pscustomobject]@{
        name = $name
        luidTag = $luidTag
        dedicated = $ded
        shared = $shr
        discrete = ($ded -ge 536870912)
      }
    }
  } catch {}
  if ($list.Count -eq 0) { $script:psGpuAdapter = $null; return $null }
  $sorted = $list | Sort-Object -Property @{Expression='discrete';Descending=$true}, @{Expression='dedicated';Descending=$true}, @{Expression='shared';Descending=$true}, @{Expression='name';Descending=$false}
  $script:psGpuAdapter = $sorted | Select-Object -First 1
  return $script:psGpuAdapter
}

function Read-SystemGpu($gpuFilter) {
  try {
    if ($null -eq $script:psGpuMemSearcher) {
      $script:psGpuMemSearcher = New-Object System.Management.ManagementObjectSearcher("SELECT Name,DedicatedUsage,SharedUsage FROM Win32_PerfRawData_GPUPerformanceCounters_GPUAdapterMemory")
    }
    $memByLuid = @{}
    $col = $script:psGpuMemSearcher.Get()
    try {
      foreach ($item in $col) {
        try {
          $n = ([string]$item['Name']).ToUpperInvariant()
          if ($n) {
            $memByLuid[$n] = [ordered]@{
              ded = [uint64]$item['DedicatedUsage']
              shr = [uint64]$item['SharedUsage']
            }
          }
        } finally {
          try { $item.Dispose() } catch {}
        }
      }
    } finally {
      try { $col.Dispose() } catch {}
    }
    $adapter = Ensure-GpuAdapter $memByLuid $gpuFilter
    if ($null -eq $adapter) { return $null }

    $nowUtc = [DateTime]::UtcNow
    if (($nowUtc - $script:psLastGpuUtilAt).TotalMilliseconds -ge 1800) {
      $script:psLastGpuUtilAt = $nowUtc
      if ($null -eq $script:psGpuEngSearcher) {
        $script:psGpuEngSearcher = New-Object System.Management.ManagementObjectSearcher("SELECT Name,UtilizationPercentage FROM Win32_PerfFormattedData_GPUPerformanceCounters_GPUEngine WHERE UtilizationPercentage > 0")
      }
      $byType = @{}
      $ecol = $script:psGpuEngSearcher.Get()
      try {
        foreach ($item in $ecol) {
          try {
            $en = ([string]$item['Name']).ToUpperInvariant()
            if ($en.IndexOf($adapter.luidTag) -lt 0) { continue }
            $val = [double]$item['UtilizationPercentage']
            $tIdx = $en.IndexOf('ENGTYPE_')
            $etype = if ($tIdx -ge 0) { $en.Substring($tIdx + 8) } else { 'OTHER' }
            if ($byType.ContainsKey($etype)) { $byType[$etype] = [double]$byType[$etype] + $val }
            else { $byType[$etype] = $val }
          } finally {
            try { $item.Dispose() } catch {}
          }
        }
      } finally {
        try { $ecol.Dispose() } catch {}
      }
      $peak = 0.0
      foreach ($k in $byType.Keys) {
        if ([double]$byType[$k] -gt $peak) { $peak = [double]$byType[$k] }
      }
      $script:psLastGpuUtil = [Math]::Min(100.0, [Math]::Round($peak, 1))
    }

    $m = $memByLuid[$adapter.luidTag]
    $dedUsed = if ($m) { [uint64]$m.ded } else { [uint64]0 }
    $shrUsed = if ($m) { [uint64]$m.shr } else { [uint64]0 }
    if ($adapter.discrete) {
      return [ordered]@{
        name = $adapter.name
        util = $script:psLastGpuUtil
        memUsed = $dedUsed
        memTotal = $adapter.dedicated
        memKind = 'dedicated'
        temp = $null
        source = 'powershell'
      }
    }
    return [ordered]@{
      name = $adapter.name
      util = $script:psLastGpuUtil
      memUsed = ($shrUsed + $dedUsed)
      memTotal = $null
      memKind = 'shared'
      sharedLimit = $adapter.shared
      temp = $null
      source = 'powershell'
    }
  } catch {
    return $null
  }
}

function Read-SystemProcesses {
  try {
    $all = [System.Diagnostics.Process]::GetProcesses()
    $out = New-Object System.Collections.ArrayList
    foreach ($p in $all) {
      try {
        $procId = $p.Id
        if ($procId -le 0) { continue }
        $name = [string]$p.ProcessName
        if (-not $name) { continue }
        $cpuTicks = [int64]0
        try { $cpuTicks = [int64]$p.TotalProcessorTime.Ticks } catch {}
        $createTicks = [int64]0
        try { $createTicks = [int64]$p.StartTime.ToUniversalTime().Ticks } catch {}
        $mem = [int64]0
        try { $mem = [int64]$p.PrivateMemorySize64 } catch {}
        if ($mem -le 0) { try { $mem = [int64]$p.WorkingSet64 } catch {} }
        $null = $out.Add([ordered]@{ p = $procId; c = $createTicks; n = $name; t = $cpuTicks; m = $mem })
      } catch {
      } finally {
        try { $p.Dispose() } catch {}
      }
    }
    return ,$out
  } catch {
    return $null
  }
}

function Get-SessionList {
  $list = New-Object System.Collections.ArrayList
  if ($null -eq $manager) { return ,$list }
  $seen = @{}
  $sessions = $null
  try { $sessions = $manager.GetSessions() } catch { return ,$list }
  if ($null -eq $sessions) { return ,$list }
  foreach ($s in $sessions) {
    $appId = ''
    try { $appId = [string]$s.SourceAppUserModelId } catch { continue }
    $idx = 0
    if ($seen.ContainsKey($appId)) { $idx = [int]$seen[$appId] + 1 }
    $seen[$appId] = $idx
    $sid = $appId
    if ($idx -gt 0) { $sid = "$appId#$idx" }
    $null = $list.Add([ordered]@{ id = $sid; session = $s })
  }
  return ,$list
}

function Get-MediaProps($session) {
  try {
    return Await-Result ($session.TryGetMediaPropertiesAsync()) ([Windows.Media.Control.GlobalSystemMediaTransportControlsSessionMediaProperties, Windows.Media.Control, ContentType=WindowsRuntime])
  } catch {}
  try {
    return Await-Result ($session.GetMediaPropertiesAsync()) ([Windows.Media.Control.GlobalSystemMediaTransportControlsSessionMediaProperties, Windows.Media.Control, ContentType=WindowsRuntime])
  } catch {}
  return $null
}

function Read-Thumbnail($props) {
  $ref = Get-Prop $props 'Thumbnail'
  if ($null -eq $ref) { return $null }
  $stream = Await-Result ($ref.OpenReadAsync()) ([Windows.Storage.Streams.IRandomAccessStream, Windows.Storage.Streams, ContentType=WindowsRuntime])
  if ($null -eq $stream) { return $null }
  try {
    $size = [uint64]$stream.Size
    if ($size -eq 0 -or $size -gt 2097152) { return $null }
    $reader = [Windows.Storage.Streams.DataReader, Windows.Storage.Streams, ContentType=WindowsRuntime]::new($stream)
    try {
      $null = Await-Result ($reader.LoadAsync([uint32]$size)) ([uint32])
      $bytes = New-Object byte[] ([int]$size)
      $reader.ReadBytes($bytes)
      $mime = $null
      if ($bytes.Length -ge 4 -and $bytes[0] -eq 0x89 -and $bytes[1] -eq 0x50 -and $bytes[2] -eq 0x4E -and $bytes[3] -eq 0x47) { $mime = 'image/png' }
      elseif ($bytes.Length -ge 3 -and $bytes[0] -eq 0xFF -and $bytes[1] -eq 0xD8 -and $bytes[2] -eq 0xFF) { $mime = 'image/jpeg' }
      elseif ($bytes.Length -ge 12 -and $bytes[0] -eq 0x52 -and $bytes[1] -eq 0x49 -and $bytes[2] -eq 0x46 -and $bytes[3] -eq 0x46 -and $bytes[8] -eq 0x57 -and $bytes[9] -eq 0x45 -and $bytes[10] -eq 0x42 -and $bytes[11] -eq 0x50) { $mime = 'image/webp' }
      if (-not $mime) { return $null }
      return "data:$mime;base64," + [Convert]::ToBase64String($bytes)
    } finally {
      try { $reader.Dispose() } catch {}
    }
  } finally {
    try { $stream.Dispose() } catch {}
  }
}

function Get-Thumbnail($props, $baseKey) {
  $url = $null
  if ($thumbCache.ContainsKey($baseKey)) {
    $url = $thumbCache[$baseKey]
  } else {
    try { $url = Read-Thumbnail $props } catch { $url = $null }
    if (-not $url) { return [ordered]@{ url = $null; key = ''; unchanged = $false } }
    if ($thumbCache.Count -ge 32) {
      while ($thumbCache.Count -ge 32 -and $thumbOrder.Count -gt 0) {
        $oldest = $thumbOrder[0]
        $thumbOrder.RemoveAt(0)
        $thumbCache.Remove($oldest)
      }
    }
    $thumbCache[$baseKey] = $url
    $thumbOrder.Add($baseKey) | Out-Null
  }
  $take = [Math]::Min(64, $url.Length)
  $key = "$baseKey|$($url.Length)|$($url.Substring(0, $take))"
  if ($sentThumbKeys.ContainsKey($key)) { return [ordered]@{ url = $null; key = $key; unchanged = $true } }
  if ($sentThumbKeys.Count -ge 32) {
    while ($sentThumbKeys.Count -ge 32 -and $sentThumbOrder.Count -gt 0) {
      $oldSent = $sentThumbOrder[0]
      $sentThumbOrder.RemoveAt(0)
      $sentThumbKeys.Remove($oldSent)
    }
  }
  $sentThumbKeys[$key] = $true
  $sentThumbOrder.Add($key) | Out-Null
  return [ordered]@{ url = $url; key = $key; unchanged = $false }
}

function Find-Session($requestedId) {
  foreach ($entry in (Get-SessionList)) {
    if ($entry.id -eq $requestedId) { return $entry.session }
  }
  return $null
}

function Invoke-Control($session, $action, $cmd) {
  switch ($action) {
    'toggle' { return [bool](Await-Result ($session.TryTogglePlayPauseAsync()) ([bool])) }
    'play' { return [bool](Await-Result ($session.TryPlayAsync()) ([bool])) }
    'pause' { return [bool](Await-Result ($session.TryPauseAsync()) ([bool])) }
    'next' { return [bool](Await-Result ($session.TrySkipNextAsync()) ([bool])) }
    'previous' { return [bool](Await-Result ($session.TrySkipPreviousAsync()) ([bool])) }
    'shuffle' {
      $target = $true
      $rawVal = Get-Prop $cmd 'shuffle'
      if ($null -ne $rawVal) { $target = [bool]$rawVal }
      else {
        $info = $null; try { $info = $session.GetPlaybackInfo() } catch {}
        $cur = Get-Prop $info 'IsShuffleActive'
        $target = -not ([bool]$cur)
      }
      return [bool](Await-Result ($session.TryChangeShuffleActiveAsync($target)) ([bool]))
    }
    'repeat' {
      $enumType = [Windows.Media.MediaPlaybackAutoRepeatMode, Windows.Media, ContentType=WindowsRuntime]
      $req = (Get-Str $cmd 'repeatMode').ToLowerInvariant()
      if ($req -eq 'none') { $mode = [Enum]::Parse($enumType, 'None') }
      elseif ($req -eq 'list') { $mode = [Enum]::Parse($enumType, 'List') }
      elseif ($req -eq 'track') { $mode = [Enum]::Parse($enumType, 'Track') }
      else {
        $info = $null; try { $info = $session.GetPlaybackInfo() } catch {}
        $cur = ([string](Get-Prop $info 'AutoRepeatMode')).ToLowerInvariant()
        if ($cur -eq 'list') { $mode = [Enum]::Parse($enumType, 'Track') }
        elseif ($cur -eq 'track') { $mode = [Enum]::Parse($enumType, 'None') }
        else { $mode = [Enum]::Parse($enumType, 'List') }
      }
      return [bool](Await-Result ($session.TryChangeAutoRepeatModeAsync($mode)) ([bool]))
    }
    'seek' {
      $positionSec = Get-Prop $cmd 'positionSec'
      if ($null -eq $positionSec) { throw 'Falta positionSec para buscar' }
      $tl = $session.GetTimelineProperties()
      $start = Get-Prop $tl 'StartTime'
      $end = Get-Prop $tl 'EndTime'
      $startSec = 0.0; $durationSec = 0.0
      if ($null -ne $start) { $startSec = [double]$start.TotalSeconds }
      if ($null -ne $start -and $null -ne $end) { $durationSec = [Math]::Max(0.0, [double]$end.TotalSeconds - $startSec) }
      $clamped = [Math]::Max(0.0, [Math]::Min([double]$positionSec, $durationSec))
      $startTicks = 0
      if ($null -ne $start) { $startTicks = $start.Ticks }
      $ticks = $startTicks + [int64]($clamped * 10000000)
      return [bool](Await-Result ($session.TryChangePlaybackPositionAsync($ticks)) ([bool]))
    }
    default { throw "Accion desconocida: $action" }
  }
}

function Write-Response($payload) {
  $json = ConvertTo-Json -InputObject $payload -Compress -Depth 4
  [Console]::Out.WriteLine($json)
  [Console]::Out.Flush()
}

while ($null -ne ($line = [Console]::In.ReadLine())) {
  if ([string]::IsNullOrWhiteSpace($line)) { continue }
  $id = $null
  try {
    $cmd = $line | ConvertFrom-Json
    $id = $cmd.id
    switch ([string]$cmd.cmd) {
      'info' {
        Ensure-ArchInfo
        Write-Response ([ordered]@{
          id = $id
          ok = $true
          hostArch = $script:psArchHost
          helperArch = $script:psArchHelper
          emulated = ($script:psArchHost -ne 'unknown' -and $script:psArchHelper -ne 'unknown' -and $script:psArchHost -ne $script:psArchHelper)
          fallback = $true
        })
      }
      'poll' {
        if ($null -eq (Ensure-Manager)) { throw 'Sin acceso a las sesiones de medios de Windows' }
        $out = New-Object System.Collections.ArrayList
        foreach ($entry in (Get-SessionList)) {
          $s = $entry.session
          try {
            $appId = [string]$s.SourceAppUserModelId
            $props = Get-MediaProps $s
            $title = Get-Str $props 'Title'
            $artist = Get-Str $props 'Artist'
            $album = Get-Str $props 'AlbumTitle'
            $thumb = Get-Thumbnail $props "$($entry.id)|$title|$artist|$album"

            $info = $null
            try { $info = $s.GetPlaybackInfo() } catch {}
            $status = 'unknown'
            $rawStatus = Get-Prop $info 'PlaybackStatus'
            if ($null -ne $rawStatus) { $status = ([string]$rawStatus).ToLowerInvariant() }
            if ($status -notin @('playing', 'paused', 'stopped', 'closed')) { $status = 'unknown' }
            $controls = Get-Prop $info 'Controls'
            if ($null -eq $controls) { $controls = Get-Prop $info 'PlaybackControls' }
            if ($null -eq $controls) { $controls = Get-Prop $s 'PlaybackControls' }

            $shuffleActive = Get-Prop $info 'IsShuffleActive'
            $rawRepeat = Get-Prop $info 'AutoRepeatMode'
            $repeatMode = $null
            if ($null -ne $rawRepeat) {
              $rStr = ([string]$rawRepeat).ToLowerInvariant()
              if ($rStr -in @('none', 'list', 'track')) { $repeatMode = $rStr }
            }

            $positionSec = 0.0; $durationSec = 0.0; $lastUpdatedMs = 0
            $tl = $null
            try { $tl = $s.GetTimelineProperties() } catch {}
            if ($null -ne $tl) {
              $start = Get-Prop $tl 'StartTime'
              $end = Get-Prop $tl 'EndTime'
              $startSec = 0.0; $endSec = 0.0
              if ($null -ne $start) { $startSec = [double]$start.TotalSeconds }
              if ($null -ne $end) { $endSec = [double]$end.TotalSeconds }
              $pos = Get-Prop $tl 'Position'
              if ($null -ne $pos) { $positionSec = [Math]::Max(0.0, [double]$pos.TotalSeconds - $startSec) }
              $durationSec = [Math]::Max(0.0, $endSec - $startSec)
              $lu = Get-Prop $tl 'LastUpdatedTime'
              if ($null -ne $lu) { $lastUpdatedMs = [int64](($lu.UtcDateTime - $epoch).TotalMilliseconds) }
            }

            $null = $out.Add([ordered]@{
              sessionId          = [string]$entry.id
              appId              = $appId
              title              = $title
              artist             = $artist
              album              = $album
              status             = $status
              positionSec        = $positionSec
              durationSec        = $durationSec
              lastUpdatedMs      = $lastUpdatedMs
              canPlay            = Get-Bool $controls 'IsPlayEnabled'
              canPause           = Get-Bool $controls 'IsPauseEnabled'
              canNext            = Get-Bool $controls 'IsNextEnabled'
              canPrevious        = Get-Bool $controls 'IsPreviousEnabled'
              canSeek            = Get-Bool $controls 'IsPlaybackPositionEnabled'
              canShuffle         = Get-Bool $controls 'IsShuffleEnabled'
              canRepeat          = Get-Bool $controls 'IsRepeatEnabled'
              shuffleActive      = $shuffleActive
              repeatMode         = $repeatMode
              thumbnail          = $thumb.url
              thumbnailKey       = $thumb.key
              thumbnailUnchanged = $thumb.unchanged
            })
          } catch {
            [Console]::Error.WriteLine("SMTC sesion omitida: $($_.Exception.Message)")
          }
        }
        Write-Response ([ordered]@{ id = $id; ok = $true; sessions = $out })
      }
      'control' {
        if ($null -eq (Ensure-Manager)) { throw 'Sin acceso a las sesiones de medios de Windows' }
        $requested = ''
        if ($null -ne $cmd.sessionId) { $requested = [string]$cmd.sessionId }
        $target = $null
        if ($requested) {
          $target = Find-Session $requested
          if ($null -eq $target) { throw "No encontre la sesion: $requested" }
        } else {
          try { $target = $manager.GetCurrentSession() } catch { $target = $null }
          if ($null -eq $target) { throw 'No hay sesion de musica activa' }
        }
        $ok = Invoke-Control $target ([string]$cmd.action) $cmd
        if ($ok) {
          Write-Response ([ordered]@{ id = $id; ok = $true })
        } else {
          Write-Response ([ordered]@{ id = $id; ok = $false; error = "La app no acepto la accion: $($cmd.action)" })
        }
      }
      'system' {
        Ensure-ArchInfo
        $wantNet = if ($null -ne (Get-Prop $cmd 'net')) { [bool]$cmd.net } else { $true }
        $wantDisk = if ($null -ne (Get-Prop $cmd 'disk')) { [bool]$cmd.disk } else { $true }
        $wantGpu = if ($null -ne (Get-Prop $cmd 'gpu')) { [bool]$cmd.gpu } else { $true }
        $wantProcs = if ($null -ne (Get-Prop $cmd 'processes')) { [bool]$cmd.processes } else { $false }
        $gpuFilter = Get-Str $cmd 'gpuFilter'

        $ts = [int64](([DateTime]::UtcNow - $epoch).TotalMilliseconds)
        $cpuCount = [Environment]::ProcessorCount
        $missing = New-Object System.Collections.ArrayList
        $resp = [ordered]@{
          id = $id
          ok = $true
          fallback = $true
          hostArch = $script:psArchHost
          helperArch = $script:psArchHelper
          ts = $ts
          cpuCount = $cpuCount
        }
        if ($wantNet) {
          $net = Read-SystemNet
          $resp['net'] = $net
          if ($null -eq $net) { $null = $missing.Add('Red') }
        }
        if ($wantDisk) {
          $disk = Read-SystemDisk
          $resp['disk'] = $disk
          if ($null -eq $disk) { $null = $missing.Add('Disco E/S') }
        }
        if ($wantGpu) {
          $gpu = Read-SystemGpu $gpuFilter
          $resp['gpu'] = $gpu
          $resp['gpuSource'] = if ($null -ne $gpu) { 'powershell' } else { 'none' }
          if ($null -eq $gpu) { $null = $missing.Add('GPU') }
          else { $null = $missing.Add('temperatura de GPU') }
        }
        if ($wantProcs) {
          $procs = Read-SystemProcesses
          $resp['sysTotalTicks'] = [int64]([DateTime]::UtcNow.Ticks * [Math]::Max(1, $cpuCount))
          $resp['processes'] = $procs
          if ($null -eq $procs) { $null = $missing.Add('Procesos') }
        }
        if ($missing.Count -gt 0) {
          $resp['missing'] = $missing
        }
        Write-Response $resp
      }
      default {
        Write-Response ([ordered]@{ id = $id; ok = $false; error = "Comando desconocido: $($cmd.cmd)" })
      }
    }
  } catch {
    Write-Response ([ordered]@{ id = $id; ok = $false; error = [string]$_.Exception.Message })
  }
}
