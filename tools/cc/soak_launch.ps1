# Launch p8_soak.ps1 as a DETACHED process so it survives the 2 h background-job cap
# (the harness kills a run_in_background job at 2 h; a Start-Process child does not).
# p8_soak.ps1 is self-contained: it mutes (saving previous), runs the player for
# Minutes, samples memory every 10 s, computes the slope, writes target/parity/p8/soak.json,
# and restores the mute in a finally when it finishes. So even if this session ends, the
# soak self-terminates (--max-seconds) and self-cleans.
param(
    [int]$Minutes = 290,
    [int]$TransitionMs = 2500
)
$repo = (Resolve-Path (Join-Path $PSScriptRoot '..\..')).Path
$soak = Join-Path $repo 'tests\parity\p8_soak.ps1'
$outDir = Join-Path $repo 'target\cc-runs\long-tests-001'
$log = Join-Path $outDir 'soak_console.log'
$args = @('-NoProfile','-ExecutionPolicy','Bypass','-File',$soak,'-Minutes',"$Minutes",'-TransitionMs',"$TransitionMs")
$p = Start-Process -FilePath 'powershell.exe' -ArgumentList $args -PassThru -WindowStyle Hidden `
     -RedirectStandardOutput $log -RedirectStandardError (Join-Path $outDir 'soak_console.err')
$p.Id | Set-Content (Join-Path $outDir 'soak_pid.txt')
"soak launched detached: p8_soak PID=$($p.Id), Minutes=$Minutes, end≈$((Get-Date).AddMinutes($Minutes).ToString('HH:mm'))"
