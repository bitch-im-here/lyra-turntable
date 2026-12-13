<#
.SYNOPSIS
    P8.3 CPU/RAM comparison: Lyra vs foobar2000, per format (long-tests-001).

.DESCRIPTION
    Both engines render WASAPI-exclusive to the SAME silent sink — "CABLE Input"
    (VB-Audio Virtual Cable) — so the comparison is apples-to-apples and makes no
    audible sound (the Sound rule holds without muting the real speakers; we never
    touch the Windows default device). foobar2000 is a PORTABLE copy under
    target/fb2k-portable (own profile); the main %APPDATA% profile is never touched.

    For each of FLAC 16/44.1, 24/96, 24/192 and DSD64 DFF the script plays the file
    for -Seconds and samples the engine process TotalProcessorTime + WorkingSet64
    once a second (identical method for both engines). CPU% =
    deltaCpuSec / wallSec / nproc * 100; reports avg + p99 + RAM max.

    Requires the portable foobar2000 already running with Beefweb on :8880 and its
    output set to "CABLE Input [exclusive]" (set up by the controller run). Files
    are enqueued via the foobar2000 command line (/add) so Beefweb's music-dir
    restriction does not apply.

.PARAMETER Seconds   Window per file (default 60).
#>
[CmdletBinding()]
param(
    [int]$Seconds = 60,
    [string]$GoldenManifest
)
$ErrorActionPreference = 'Stop'
Set-StrictMode -Version Latest

$RepoRoot    = (Resolve-Path (Join-Path $PSScriptRoot '..\..')).Path
$ManifestDir = Join-Path $RepoRoot 'tests\parity\manifests'
$OutDir      = Join-Path $RepoRoot 'target\cc-runs\long-tests-001'
$Play        = Join-Path $RepoRoot 'target\release\lyra-play.exe'
$Fb2kExe     = Join-Path $RepoRoot 'target\fb2k-portable\foobar2000.exe'
$Base        = 'http://localhost:8880/api'
$CableDevId  = '{0.0.0.00000000}.{a0a4a2bf-df08-45ef-9c13-8c470a5ba76d}'  # CABLE Input render endpoint (lyra)
$nproc = [int]$env:NUMBER_OF_PROCESSORS; if ($nproc -lt 1) { $nproc = 16 }

if (-not $GoldenManifest) {
    $GoldenManifest = (Get-ChildItem -Path $ManifestDir -Filter 'golden-*.json' | Sort-Object Name -Descending | Select-Object -First 1).FullName
}
$manifest = Get-Content -LiteralPath $GoldenManifest -Raw | ConvertFrom-Json

function Pick($pred) { $manifest.files | Where-Object $pred | Select-Object -First 1 }
$targets = @()
$f1644 = Pick { $_.ext -eq 'flac' -and $_.bits -eq 16 -and $_.sampleRate -eq 44100 }
$f2496 = Pick { $_.ext -eq 'flac' -and $_.bits -eq 24 -and $_.sampleRate -eq 96000 }
$f2419 = Pick { $_.ext -eq 'flac' -and $_.sampleRate -eq 192000 }
$fdsd  = Pick { $_.ext -eq 'dff' }
if ($null -ne $f1644) { $targets += [pscustomobject]@{ Tag='FLAC 16/44.1'; Path=$f1644.path } }
if ($null -ne $f2496) { $targets += [pscustomobject]@{ Tag='FLAC 24/96';   Path=$f2496.path } }
if ($null -ne $f2419) { $targets += [pscustomobject]@{ Tag='FLAC 24/192';  Path=$f2419.path } }
if ($null -ne $fdsd)  { $targets += [pscustomobject]@{ Tag='DSD64 DFF->PCM'; Path=$fdsd.path } }

function Sample-Proc($proc, [int]$seconds) {
    $cpu = New-Object System.Collections.Generic.List[double]
    $ws  = New-Object System.Collections.Generic.List[double]
    $lastCpu = $null; $lastT = Get-Date
    $deadline = (Get-Date).AddSeconds($seconds)
    while ((Get-Date) -lt $deadline) {
        Start-Sleep -Milliseconds 1000
        try {
            $proc.Refresh()
            if ($proc.HasExited) { break }
            $now = Get-Date
            $c = $proc.TotalProcessorTime.TotalSeconds
            $w = [math]::Round($proc.WorkingSet64 / 1MB, 2)
            if ($null -ne $lastCpu) {
                $wall = ($now - $lastT).TotalSeconds
                if ($wall -gt 0) { $cpu.Add([math]::Round((($c - $lastCpu) / $wall) / $nproc * 100, 2)) }
            }
            $ws.Add($w); $lastCpu = $c; $lastT = $now
        } catch { break }
    }
    $arr = @($cpu)
    $avg = if ($arr.Count) { [math]::Round((($arr | Measure-Object -Average).Average),2) } else { $null }
    $p99 = if ($arr.Count) { $s=$arr|Sort-Object; [math]::Round($s[[math]::Min($s.Count-1,[int][math]::Ceiling($s.Count*0.99)-1)],2) } else { $null }
    $wsmax = if ($ws.Count) { ($ws | Measure-Object -Maximum).Maximum } else { $null }
    return [pscustomobject]@{ Samples=$arr.Count; AvgCpuPct=$avg; P99CpuPct=$p99; WorkingSetMaxMB=$wsmax }
}

function Measure-Lyra($path, [int]$seconds) {
    $out = Join-Path $OutDir 'fb2k_lyra.out'; $err = Join-Path $OutDir 'fb2k_lyra.err'
    $a = @('--device', $CableDevId, '--mode','exclusive','--max-seconds', "$seconds", ('"'+$path+'"'))
    $t0 = Get-Date
    $p = Start-Process -FilePath $Play -ArgumentList $a -PassThru -RedirectStandardOutput $out -RedirectStandardError $err -WindowStyle Hidden
    $null = $p.Handle
    # start latency: wait for first "State: Playing" in stdout
    $startLat = $null
    $ld = (Get-Date).AddSeconds(15)
    while ((Get-Date) -lt $ld) {
        $txt = Get-Content -LiteralPath $out -Raw -ErrorAction SilentlyContinue
        if ($txt -match 'State: Playing') { $startLat = [math]::Round(((Get-Date)-$t0).TotalMilliseconds,1); break }
        if ($p.HasExited) { break }
        Start-Sleep -Milliseconds 50
    }
    $s = Sample-Proc $p ($seconds - 2)
    if (-not $p.HasExited) { try { $p.Kill() } catch {} }
    $p.WaitForExit()
    $stdout = Get-Content -LiteralPath $out -Raw -ErrorAction SilentlyContinue
    $bp = ($stdout -match 'bit-perfect' -and $stdout -notmatch 'NOT bit-perfect')
    $fmt = ([regex]::Match($stdout,'Format:.*')).Value
    $dm = [regex]::Match($stdout,'underruns:\s*(\d+)\s*\(raw\s*(\d+),\s*suppressed\s*(\d+)\),\s*errors:\s*(\d+)')
    return [pscustomobject]@{
        Engine='Lyra'; Samples=$s.Samples; AvgCpuPct=$s.AvgCpuPct; P99CpuPct=$s.P99CpuPct; WorkingSetMaxMB=$s.WorkingSetMaxMB
        StartLatencyMs=$startLat; BitPerfect=$bp; Format=$fmt
        UnderrunsCounted=if($dm.Success){[int]$dm.Groups[1].Value}else{$null}
        UnderrunsRaw=if($dm.Success){[int]$dm.Groups[2].Value}else{$null}
        UnderrunsSuppressed=if($dm.Success){[int]$dm.Groups[3].Value}else{$null}
        Errors=if($dm.Success){[int]$dm.Groups[4].Value}else{$null}
    }
}

function Measure-Fb2k($path, [int]$seconds) {
    # clear playlist, enqueue via CLI, play, measure the persistent server process
    $srvPid = [int](Get-Content (Join-Path $OutDir 'fb2k_portable_pid.txt'))
    $proc = Get-Process -Id $srvPid -ErrorAction Stop
    # clear current playlist items (stop first)
    Invoke-WebRequest -UseBasicParsing -Method Post -Uri "$Base/player/stop" | Out-Null
    $pls = (Invoke-WebRequest -UseBasicParsing -Uri "$Base/playlists").Content | ConvertFrom-Json
    $plId = $pls.playlists[0].id
    try { Invoke-WebRequest -UseBasicParsing -Method Post -Uri "$Base/playlists/$plId/clear" | Out-Null } catch {}
    Start-Process -FilePath $Fb2kExe -ArgumentList @('/add', $path) -WindowStyle Hidden | Out-Null
    Start-Sleep -Seconds 2
    $pls = (Invoke-WebRequest -UseBasicParsing -Uri "$Base/playlists").Content | ConvertFrom-Json
    $plId = $pls.playlists[0].id
    $t0 = Get-Date
    Invoke-WebRequest -UseBasicParsing -Method Post -Uri "$Base/player/play/$plId/0" | Out-Null
    $startLat = $null
    $ld = (Get-Date).AddSeconds(15)
    while ((Get-Date) -lt $ld) {
        $st = (Invoke-WebRequest -UseBasicParsing -Uri "$Base/player").Content | ConvertFrom-Json
        if ($st.player.playbackState -eq 'playing') { $startLat = [math]::Round(((Get-Date)-$t0).TotalMilliseconds,1); break }
        Start-Sleep -Milliseconds 50
    }
    $s = Sample-Proc $proc $seconds
    $st = (Invoke-WebRequest -UseBasicParsing -Uri "$Base/player").Content | ConvertFrom-Json
    $fmt = "$($st.player.activeItem.duration)s item, state=$($st.player.playbackState)"
    Invoke-WebRequest -UseBasicParsing -Method Post -Uri "$Base/player/stop" | Out-Null
    return [pscustomobject]@{
        Engine='foobar2000'; Samples=$s.Samples; AvgCpuPct=$s.AvgCpuPct; P99CpuPct=$s.P99CpuPct; WorkingSetMaxMB=$s.WorkingSetMaxMB
        StartLatencyMs=$startLat; BitPerfect=$null; Format=$fmt
        UnderrunsCounted=$null; UnderrunsRaw=$null; UnderrunsSuppressed=$null; Errors=$null
    }
}

# read foobar2000's active output for the report
$fbOut = try { ((Invoke-WebRequest -UseBasicParsing -Uri "$Base/outputs").Content | ConvertFrom-Json).outputs.active.deviceId } catch { 'unknown' }

$rows = @()
foreach ($t in $targets) {
    Write-Host "== $($t.Tag): Lyra ==" -ForegroundColor Cyan
    $ly = Measure-Lyra $t.Path $Seconds
    Write-Host "== $($t.Tag): foobar2000 ==" -ForegroundColor Cyan
    $fb = Measure-Fb2k $t.Path $Seconds
    $rows += [pscustomobject]@{ Tag=$t.Tag; File=(Split-Path $t.Path -Leaf); Lyra=$ly; Fb2k=$fb }
}

$result = [ordered]@{
    generated=(Get-Date).ToUniversalTime().ToString('o')
    windowSeconds=$Seconds; cpuCount=$nproc
    lyraOutput="WASAPI exclusive -> CABLE Input ($CableDevId)"
    fb2kOutput="deviceId=$fbOut (portable copy, WASAPI exclusive -> CABLE Input)"
    corpusHash=$manifest.corpusHash
    rows=$rows
}
$json = $result | ConvertTo-Json -Depth 8
Set-Content -LiteralPath (Join-Path $OutDir 'fb2k_cpu.json') -Value $json -Encoding UTF8
Write-Host $json
