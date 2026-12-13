# continue.ps1 - send a follow-up instruction (controller review) to a finished headless Claude Code run.
#
#   powershell -File tools\cc\continue.ps1 -Dir <repo or worktree> -Id <run id> -Session <session id> -PromptFile <md file>
#
# Unlike resume.ps1 (which assumes a reboot interrupted the run), this sends the prompt file verbatim.
# Writes target\cc-runs\<id>\result-continue.json, stderr-continue.txt and done.txt (when finished).

param(
    [Parameter(Mandatory)][string]$Dir,
    [Parameter(Mandatory)][string]$Id,
    [Parameter(Mandatory)][string]$Session,
    [Parameter(Mandatory)][string]$PromptFile,
    [int]$MaxTurns = 300
)

$ErrorActionPreference = 'Stop'
$runDir = Join-Path $Dir "target\cc-runs\$Id"
Remove-Item (Join-Path $runDir 'done.txt') -ErrorAction SilentlyContinue
$prompt = Get-Content -LiteralPath $PromptFile -Raw -Encoding UTF8

$OutputEncoding = [System.Text.UTF8Encoding]::new($false)
Push-Location $Dir
try {
    $prompt | & claude -p --resume $Session --output-format json --permission-mode acceptEdits --max-turns $MaxTurns 1> (Join-Path $runDir 'result-continue.json') 2> (Join-Path $runDir 'stderr-continue.txt')
    $code = $LASTEXITCODE
} finally {
    Pop-Location
}
"exit=$code finished=$(Get-Date -Format o) (continued)" | Set-Content -LiteralPath (Join-Path $runDir 'done.txt') -Encoding UTF8
exit $code
