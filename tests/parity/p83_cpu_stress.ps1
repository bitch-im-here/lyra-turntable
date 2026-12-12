<#
.SYNOPSIS
    Test 3 (long-tests-001): CPU-stress playback. FLAC 24/192 for N min then
    DSD64 DFF->PCM for N min, each under background CPU loaders, on the built-in
    Speakers endpoint in WASAPI exclusive (muted). Reports underruns raw/counted/
    suppressed, CPU avg/p99, RAM max per phase.

.DESCRIPTION
    Obeys the Sound rule: mutes the endpoint (saving previous), restores it in a
    finally. Each phase loops the target file (queue of repeats) so playback never
    ends before the window; --max-seconds bounds it. Samples the lyra-play process
    TotalProcessorTime + WorkingSet64 once a second. Writes cpu_stress.json.

.PARAMETER MinutesPerPhase  Minutes per phase (default 30 => 1 h total).
.PARAMETER Loaders          CPU loader processes (default nproc-1).
#>
[CmdletBinding()]
param(
    [int]$MinutesPerPhase = 30,
    [int]$Loaders = 0,
    [string]$GoldenManifest
)
$ErrorActionPreference = 'Stop'
Set-StrictMode -Version Latest

$RepoRoot    = (Resolve-Path (Join-Path $PSScriptRoot '..\..')).Path
$ManifestDir = Join-Path $RepoRoot 'tests\parity\manifests'
$OutDir      = Join-Path $RepoRoot 'target\cc-runs\long-tests-001'
$Play        = Join-Path $RepoRoot 'target\release\lyra-play.exe'
$Probe       = Join-Path $RepoRoot 'target\release\lyra-probe.exe'
$nproc = [int]$env:NUMBER_OF_PROCESSORS; if ($nproc -lt 1) { $nproc = 16 }
if ($Loaders -le 0) { $Loaders = [math]::Max(2, $nproc - 1) }

if (-not $GoldenManifest) {
    $GoldenManifest = (Get-ChildItem -Path $ManifestDir -Filter 'golden-*.json' | Sort-Object Name -Descending | Select-Object -First 1).FullName
}
$manifest = Get-Content -LiteralPath $GoldenManifest -Raw | ConvertFrom-Json
$flac192 = @($manifest.files | Where-Object { $_.ext -eq 'flac' -and $_.sampleRate -eq 192000 } | Select-Object -First 1)
$dsd     = @($manifest.files | Where-Object { $_.ext -eq 'dff' } | Select-Object -First 1)
if (-not $flac192.Count -or -not $dsd.Count) { throw 'need a 24/192 FLAC and a DFF in the manifest.' }

function Sample-Run($tag, $path, [int]$seconds) {
    $out = Join-Path $OutDir "cpustress_$tag.out"
    $err = Join-Path $OutDir "cpustress_$tag.err"
    # queue of repeats so EOS never arrives before the window closes
    $reps = 40
    $a = @('--mode','exclusive','--max-seconds', "$seconds")
    for ($i=0;$i -lt $reps;$i++){ $a += ('"'+$path+'"') }
    $t0 = Get-Date
    $p = Start-Process -FilePath $Play -ArgumentList $a -PassThru -RedirectStandardOutput $out -RedirectStandardError $err -WindowStyle Hidden
    $null = $p.Handle
    $cpu = New-Object System.Collections.Generic.List[double]
    $ws  = New-Object System.Collections.Generic.List[double]
    $lastCpu=$null; $lastT=Get-Date
    $deadline=(Get-Date).AddSeconds($seconds+20)
    while (-not $p.HasExited -and (Get-Date) -lt $deadline) {
        Start-Sleep -Milliseconds 1000
        try {
            $p.Refresh(); if ($p.HasExited) { break }
            $now=Get-Date; $c=$p.TotalProcessorTime.TotalSeconds; $w=[math]::Round($p.WorkingSet64/1MB,2)
            if ($null -ne $lastCpu){ $wall=($now-$lastT).TotalSeconds; if($wall -gt 0){ $cpu.Add([math]::Round((($c-$lastCpu)/$wall)/$nproc*100,2)) } }
            $ws.Add($w); $lastCpu=$c; $lastT=$now
        } catch {}
    }
    if (-not $p.HasExited){ try{$p.Kill()}catch{} }
    $p.WaitForExit()
    $stdout = Get-Content -LiteralPath $out -Raw -ErrorAction SilentlyContinue
    $dm = [regex]::Match($stdout,'underruns:\s*(\d+)\s*\(raw\s*(\d+),\s*suppressed\s*(\d+)\),\s*errors:\s*(\d+)')
    $uEvents = ([regex]::Matches($stdout,'Underrun:\s*counted\s*(\d+)')).Count
    $bp = ($stdout -match 'bit-perfect' -and $stdout -notmatch 'NOT bit-perfect')
    $fmt = ([regex]::Match($stdout,'Format:.*')).Value
    $arr=@($cpu)
    $avg = if($arr.Count){[math]::Round((($arr|Measure-Object -Average).Average),2)}else{$null}
    $p99 = if($arr.Count){$s=$arr|Sort-Object;[math]::Round($s[[math]::Min($s.Count-1,[int][math]::Ceiling($s.Count*0.99)-1)],2)}else{$null}
    $wsmax = if($ws.Count){($ws|Measure-Object -Maximum).Maximum}else{$null}
    $elapsed=[math]::Round(((Get-Date)-$t0).TotalSeconds,1)
    return [pscustomobject]@{
        Tag=$tag; File=(Split-Path $path -Leaf); ElapsedSec=$elapsed; Samples=$arr.Count
        AvgCpuPct=$avg; P99CpuPct=$p99; WorkingSetMaxMB=$wsmax
        UnderrunsCounted=if($dm.Success){[int]$dm.Groups[1].Value}else{$null}
        UnderrunsRaw=if($dm.Success){[int]$dm.Groups[2].Value}else{$null}
        UnderrunsSuppressed=if($dm.Success){[int]$dm.Groups[3].Value}else{$null}
        Errors=if($dm.Success){[int]$dm.Groups[4].Value}else{$null}
        UnderrunEvents=$uEvents; BitPerfect=$bp; Format=$fmt
    }
}

$prevMute=$null
$loaderProcs=@()
$rows=@()
try {
    $m = (& $Probe mute on 2>$null | Out-String | ConvertFrom-Json); $prevMute=$m.previousMute
    $durSec = $MinutesPerPhase*60
    $loadSec = $durSec*2 + 180
    # Loader via a script FILE (space-free path + numeric arg): Windows PowerShell 5.1
    # Start-Process does not quote an unquoted `-e "<script>"` with spaces, which split
    # into broken args and the loader exited at once (0 load). See cpu_loader.js.
    $loaderJs = Join-Path $RepoRoot 'tools\cc\cpu_loader.js'
    for ($i=0;$i -lt $Loaders;$i++){
        $loaderProcs += Start-Process -FilePath 'node' -ArgumentList @($loaderJs, "$loadSec") -PassThru -WindowStyle Hidden
    }
    Write-Host "CPU-stress: $Loaders loaders, $MinutesPerPhase min/phase" -ForegroundColor Cyan
    $rows += (Sample-Run 'flac24_192' $flac192[0].path $durSec)
    $rows += (Sample-Run 'dsd64_dff_pcm' $dsd[0].path $durSec)
}
finally {
    foreach($l in $loaderProcs){ try{ if(-not $l.HasExited){$l.Kill()} }catch{} }
    if ($null -ne $prevMute){ try{ & $Probe mute ($(if($prevMute){'on'}else{'off'})) 2>$null | Out-Null }catch{} }
}

$result=[ordered]@{
    generated=(Get-Date).ToUniversalTime().ToString('o')
    minutesPerPhase=$MinutesPerPhase; loaders=$Loaders; cpuCount=$nproc
    device='Speakers (Senary Audio), WASAPI exclusive, muted'
    corpusHash=$manifest.corpusHash
    rows=$rows
}
$json=$result|ConvertTo-Json -Depth 6
Set-Content -LiteralPath (Join-Path $OutDir 'cpu_stress.json') -Value $json -Encoding UTF8
Write-Host $json
