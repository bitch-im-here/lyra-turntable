# resume.ps1 - resume an interrupted headless Claude Code run (see CLAUDE.md section 1).
#
#   powershell -File tools\cc\resume.ps1 -Dir <repo or worktree> -Id <run id> -Session <session id> -Note <text>
#
# Writes target\cc-runs\<id>\result-resume.json, stderr-resume.txt and done.txt (when finished).

param(
    [Parameter(Mandatory)][string]$Dir,
    [Parameter(Mandatory)][string]$Id,
    [Parameter(Mandatory)][string]$Session,
    [string]$Note = '',
    [int]$MaxTurns = 600
)

$ErrorActionPreference = 'Stop'
$runDir = Join-Path $Dir "target\cc-runs\$Id"
New-Item -ItemType Directory -Force -Path $runDir | Out-Null
Remove-Item (Join-Path $runDir 'done.txt') -ErrorAction SilentlyContinue

$prompt = @"
The laptop was rebooted while you were working on run $Id. Resume the task in
target/cc-runs/$Id/task.md from where you stopped: check git status and the run folder first,
redo anything that was cut off, then continue. Write report.md per the report contract at the end.
$Note
"@

$OutputEncoding = [System.Text.UTF8Encoding]::new($false)
Push-Location $Dir
try {
    $prompt | & claude -p --resume $Session --output-format json --permission-mode acceptEdits --max-turns $MaxTurns 1> (Join-Path $runDir 'result-resume.json') 2> (Join-Path $runDir 'stderr-resume.txt')
    $code = $LASTEXITCODE
} finally {
    Pop-Location
}
"exit=$code finished=$(Get-Date -Format o) (resumed)" | Set-Content -LiteralPath (Join-Path $runDir 'done.txt') -Encoding UTF8
exit $code
