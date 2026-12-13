<#
  walkman_bench.ps1 - hw-001 Task 2: WASAPI-exclusive benchmark on one render
  endpoint (the Sony/Walkman DAC). Per file: start latency, underruns
  (counted/raw/suppressed), bit-perfect flag, CPU avg/p99, RAM max over -Seconds.
  Mutes the endpoint first (Sound rule) and restores the previous state in finally.
  Start latency = wall time from process launch to the first "Position:" line.
  Writes JSON rows to -Out. Does NOT commit anything.
#>
[CmdletBinding()]
param(
  [Parameter(Mandatory)][string]$Device,
  [int]$Seconds = 60,
  [string]$Out = "target/cc-runs/hw-001/walkman.json"
)
$ErrorActionPreference = 'Stop'
$repo = (Resolve-Path (Join-Path $PSScriptRoot '..\..')).Path
$play = Join-Path $repo 'target\release\lyra-play.exe'
$probe = Join-Path $repo 'target\release\lyra-probe.exe'
$cores = [Environment]::ProcessorCount
$logdir = Join-Path $repo 'target\cc-runs\hw-001\logs'

$files = @(
  @{ label='flac16';     rate=44100;  path='C:\SoulSeek_Music\complete\1337haXXor\2008-01-25 - The Legend Original Soundtrack Vol.2\1-15 First Love.flac' }
  @{ label='flac24_96';  rate=96000;  path="C:\SoulSeek_Music\complete\krokrofortish\Joe Hisaishi - A Symphonic Celebration (RPO) (2023) [24-96]\01. Merry-Go-Round of Life (from 'Howl's Moving Castle').flac" }
  @{ label='flac24_192'; rate=192000; path='C:\SoulSeek_Music\complete\oscorh\Mylo Xyloto (2011)\Coldplay - Mylo Xyloto - 03 - Paradise.flac' }
  @{ label='dsd176';     rate=176400; path='C:\SoulSeek_Music\complete\qiman88\Czech Phil Plays STUDIO GHIBLI ____ [2005]\1-01 - 1st movement The Legend of Ashitaka.dff' }
)

function Measure-Run([string]$label, [string]$path, [int]$secs, [string]$extraArgs) {
  $outlog = Join-Path $logdir "wm_$label.log"
  if (Test-Path $outlog) { Remove-Item $outlog -Force }
  # Build one quoted command line: Start-Process array form does NOT quote
  # args containing spaces, which splits the file path into bogus queue entries.
  $argStr = "--device `"$Device`" --max-seconds $($secs + 6)"
  if ($extraArgs) { $argStr += " $extraArgs" }
  $argStr += " `"$path`""
  $sw = [System.Diagnostics.Stopwatch]::StartNew()
  $p = Start-Process -FilePath $play -ArgumentList $argStr -NoNewWindow -PassThru -RedirectStandardOutput $outlog
  $startLatMs = $null; $seekSentMs = $null; $seekDoneMs = $null; $lastLines = 0
  $cpuSamples = New-Object System.Collections.Generic.List[double]
  $wsMax = 0L; $prevCpu = [TimeSpan]::Zero; $prevT = 0.0
  while (-not $p.HasExited) {
    Start-Sleep -Milliseconds 50
    try {
      $p.Refresh()
      $now = $sw.Elapsed.TotalSeconds
      $cpu = $p.TotalProcessorTime
      if ($prevT -gt 0) {
        $dc = ($cpu - $prevCpu).TotalSeconds; $dt = $now - $prevT
        if ($dt -gt 0) { $cpuSamples.Add([math]::Round(100.0 * $dc / $dt / $cores, 2)) }
      }
      $prevCpu = $cpu; $prevT = $now
      if ($p.WorkingSet64 -gt $wsMax) { $wsMax = $p.WorkingSet64 }
    } catch {}
    if (Test-Path $outlog) {
      $txt = $null
      try { $txt = Get-Content $outlog -Raw -ErrorAction Stop } catch { $txt = $null }
      if ($txt) {
        if (-not $startLatMs -and $txt -match 'Position:') { $startLatMs = [math]::Round($sw.Elapsed.TotalMilliseconds, 1) }
        if (-not $seekSentMs -and $txt -match 'Seek') { $seekSentMs = $sw.Elapsed.TotalMilliseconds }
        if ($seekSentMs -and -not $seekDoneMs -and ($txt -split 'Seek')[-1] -match 'Position:') { $seekDoneMs = [math]::Round($sw.Elapsed.TotalMilliseconds - $seekSentMs, 1) }
      }
    }
  }
  $p.WaitForExit()
  $log = Get-Content $outlog -Raw
  $bitperfect = if ($log -match 'Format:.*\[(bit-perfect|NOT bit-perfect)\]') { $Matches[1] } else { 'unknown' }
  $fmtline = if ($log -match '(Format: source[^\r\n]+)') { $Matches[1] } else { '' }
  $under = if ($log -match 'underruns:\s*(\d+)\s*\(raw\s*(\d+),\s*suppressed\s*(\d+)\),\s*errors:\s*(\d+)') {
    @{ counted=[int]$Matches[1]; raw=[int]$Matches[2]; suppressed=[int]$Matches[3]; errors=[int]$Matches[4] }
  } else { @{ counted=-1; raw=-1; suppressed=-1; errors=-1 } }
  $sorted = $cpuSamples | Sort-Object
  $p99 = if ($sorted.Count -gt 0) { $sorted[[math]::Min($sorted.Count-1, [int][math]::Floor($sorted.Count*0.99))] } else { 0 }
  $avg = if ($cpuSamples.Count -gt 0) { [math]::Round(($cpuSamples | Measure-Object -Average).Average, 2) } else { 0 }
  return [PSCustomObject]@{
    label=$label; startLatencyMs=$startLatMs; bitPerfect=$bitperfect; formatLine=$fmtline
    underruns=$under; cpuAvgPct=$avg; cpuP99Pct=$p99; ramMaxMB=[math]::Round($wsMax/1MB,1)
    seekLatencyMs=$seekDoneMs; cpuSampleCount=$cpuSamples.Count
  }
}

# --- save + set mute, run, restore -----------------------------------------
$prevMute = (& $probe mute report --device $Device) 2>&1 | Out-String
Write-Output "prev mute state: $($prevMute.Trim())"
& $probe mute on --device $Device | Out-Null
$results = @()
try {
  foreach ($f in $files) {
    Write-Output "=== $($f.label) : 60s exclusive on Walkman ==="
    $r = Measure-Run $f.label $f.path $Seconds ''
    $results += $r
    $r | ConvertTo-Json -Depth 5 | Write-Output
  }
  # seek/next run: 2-file queue, play 4s, seek to 30s, next, quit
  Write-Output "=== seek/next run ==="
  $scriptFile = Join-Path $logdir 'wm_seeknext.script'
  @('wait 4000','seek 1323000','wait 3000','next','wait 3000','quit') | Set-Content -Path $scriptFile -Encoding ASCII
  $snlog = Join-Path $logdir 'wm_seeknext.log'
  $snArgStr = "--device `"$Device`" --max-seconds 40 --script `"$scriptFile`" `"$($files[0].path)`" `"$($files[1].path)`""
  $sw2 = [System.Diagnostics.Stopwatch]::StartNew()
  $p2 = Start-Process -FilePath $play -ArgumentList $snArgStr -NoNewWindow -PassThru -RedirectStandardOutput $snlog
  $p2.WaitForExit()
  Write-Output "seek/next elapsed: $([math]::Round($sw2.Elapsed.TotalSeconds,1))s (see wm_seeknext.log)"
}
finally {
  if ($prevMute -match 'off|unmuted|false') { & $probe mute off --device $Device | Out-Null; Write-Output 'restored mute: off' }
  else { Write-Output "left mute as prior state ($($prevMute.Trim()))" }
  $results | ConvertTo-Json -Depth 6 | Set-Content -Path (Join-Path $repo $Out) -Encoding UTF8
  Write-Output "wrote $Out"
}
