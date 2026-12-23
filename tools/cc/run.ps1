# run.ps1 - start one headless Claude Code run for the controller (see CLAUDE.md section 1).
#
#   powershell -File tools\cc\run.ps1 -Task target\cc-runs\<id>\task.md -Id <id>
#
# Output in target\cc-runs\<id>\:  task.md, result.json (Claude Code JSON), stderr.txt,
# report.md (written by the executor), done.txt (exit code + time, written last).

param(
    [Parameter(Mandatory)][string]$Task,
    [string]$Id = (Get-Date -Format 'yyyyMMdd-HHmmss'),
    [int]$MaxTurns = 300,
    [string]$Model = ''
)

$ErrorActionPreference = 'Stop'
$repo = (Resolve-Path (Join-Path $PSScriptRoot '..\..')).Path
$dir = Join-Path $repo "target\cc-runs\$Id"
New-Item -ItemType Directory -Force -Path $dir | Out-Null

$taskPath = (Resolve-Path $Task).Path
# Drafts from tools/factory/issue-to-task.mjs have blanks the controller must fill in first.
if (Select-String -LiteralPath $taskPath -SimpleMatch 'TODO(controller)' -Quiet) {
    throw "$taskPath still has TODO(controller) blanks. Fill them in before starting the run."
}
$taskCopy = Join-Path $dir 'task.md'
if ($taskPath -ne $taskCopy) { Copy-Item -LiteralPath $taskPath -Destination $taskCopy -Force }
Remove-Item (Join-Path $dir 'done.txt') -ErrorAction SilentlyContinue

$prompt = (Get-Content -LiteralPath $taskCopy -Raw -Encoding UTF8) + @"

---
Run id: $Id
Follow CLAUDE.md. When finished (or blocked), write the report to target/cc-runs/$Id/report.md
using the report contract, then stop.
"@

$ccArgs = @('-p', '--output-format', 'json', '--permission-mode', 'acceptEdits', '--max-turns', "$MaxTurns")
if ($Model) { $ccArgs += @('--model', $Model) }

$OutputEncoding = [System.Text.UTF8Encoding]::new($false)
Push-Location $repo
try {
    $prompt | & claude @ccArgs 1> (Join-Path $dir 'result.json') 2> (Join-Path $dir 'stderr.txt')
    $code = $LASTEXITCODE
} finally {
    Pop-Location
}
"exit=$code finished=$(Get-Date -Format o)" | Set-Content -LiteralPath (Join-Path $dir 'done.txt') -Encoding UTF8
exit $code
