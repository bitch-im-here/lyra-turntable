param(
  [string]$Version = "",
  [string]$IdentityName = "OopsKratus.Lyra-Hi-ResMusicPlayer",
  [string]$Publisher = "CN=04D15DCE-6F74-482C-B482-41E00F274582",
  [switch]$SkipBuild
)

$ErrorActionPreference = "Stop"

$Root = (Resolve-Path (Join-Path $PSScriptRoot "..\..")).Path
$TauriConf = Get-Content (Join-Path $Root "src-tauri\tauri.conf.json") -Raw | ConvertFrom-Json

if ([string]::IsNullOrWhiteSpace($Version)) {
  $v3 = [string]$TauriConf.version
  if ($v3 -match '^\d+\.\d+\.\d+$') { $Version = "$v3.0" }
  elseif ($v3 -match '^\d+\.\d+\.\d+\.\d+$') { $Version = $v3 }
  else { throw "Unsupported version format in tauri.conf.json: $v3" }
} elseif ($Version -match '^\d+\.\d+\.\d+$') {
  $Version = "$Version.0"
}

function Find-SdkTool([string]$Name) {
  $kitsRoot = "${env:ProgramFiles(x86)}\Windows Kits\10\bin"
  if (-not (Test-Path $kitsRoot)) { throw "Windows 10/11 SDK not found at $kitsRoot" }
  $found = Get-ChildItem $kitsRoot -Recurse -Filter $Name -ErrorAction SilentlyContinue |
    Where-Object { $_.FullName -match '\\x64\\' } |
    Sort-Object FullName -Descending |
    Select-Object -First 1
  if (-not $found) { throw "$Name (x64) not found under $kitsRoot" }
  return $found.FullName
}

if (-not $SkipBuild) {
  Push-Location $Root
  $prevStore = $env:VITE_STORE_EDITION
  try {
    $env:VITE_STORE_EDITION = "1"
    & npx tauri build --no-bundle -- --no-default-features
    if ($LASTEXITCODE -ne 0) { throw "tauri build --no-bundle failed ($LASTEXITCODE)" }
  } finally {
    if ($null -eq $prevStore) { Remove-Item Env:VITE_STORE_EDITION -ErrorAction SilentlyContinue }
    else { $env:VITE_STORE_EDITION = $prevStore }
    Pop-Location
  }
}

$ExePath = Join-Path $Root "target\release\lyra.exe"
if (-not (Test-Path $ExePath)) {
  throw "Release binary not found at $ExePath. Run without -SkipBuild first."
}

$OutDir = Join-Path $Root "target\release\bundle\msix"
$StageDir = Join-Path $OutDir "stage"
$AssetsDir = Join-Path $StageDir "Assets"

if (Test-Path $StageDir) { Remove-Item $StageDir -Recurse -Force }
New-Item -ItemType Directory -Path $AssetsDir -Force | Out-Null

Copy-Item $ExePath (Join-Path $StageDir "lyra.exe")

$IconsDir = Join-Path $Root "src-tauri\icons"
foreach ($icon in @("StoreLogo.png", "Square44x44Logo.png", "Square71x71Logo.png", "Square150x150Logo.png")) {
  $src = Join-Path $IconsDir $icon
  if (-not (Test-Path $src)) { throw "Missing required Store icon: $src" }
  Copy-Item $src (Join-Path $AssetsDir $icon)
}

$ManifestTpl = Get-Content (Join-Path $PSScriptRoot "AppxManifest.template.xml") -Raw
$ManifestXml = $ManifestTpl.
  Replace("__IDENTITY_NAME__", $IdentityName).
  Replace("__PUBLISHER__", $Publisher).
  Replace("__VERSION__", $Version)
[System.IO.File]::WriteAllText((Join-Path $StageDir "AppxManifest.xml"), $ManifestXml, [System.Text.UTF8Encoding]::new($false))

$MakeAppx = Find-SdkTool "makeappx.exe"
$MsixPath = Join-Path $OutDir "Lyra-Hi-ResMusicPlayer_${Version}_x64.msix"
if (Test-Path $MsixPath) { Remove-Item $MsixPath -Force }

& $MakeAppx pack /o /v /d $StageDir /p $MsixPath
if ($LASTEXITCODE -ne 0) { throw "makeappx pack failed ($LASTEXITCODE)" }

Write-Host ""
Write-Host "Built unsigned Store MSIX:" -ForegroundColor Green
Write-Host "  $MsixPath"
