<#
.SYNOPSIS
Installs opencode-hot-standby into the current user's OpenCode config (~/.config/opencode).
#>
param(
    [switch]$ForceConfig
)

$ErrorActionPreference = "Stop"
$src = Split-Path -Parent $MyInvocation.MyCommand.Path
$ocDir = Join-Path $env:USERPROFILE ".config\opencode"
$pluginDir = Join-Path $ocDir "plugins\opencode-hot-standby"
$cfgPath = Join-Path $ocDir "hot-standby.json"
$ocJsonPath = Join-Path $ocDir "opencode.json"

New-Item -ItemType Directory -Force -Path $pluginDir | Out-Null
Copy-Item (Join-Path $src "index.js") (Join-Path $pluginDir "index.js") -Force
Copy-Item (Join-Path $src "package.json") (Join-Path $pluginDir "package.json") -Force

if ($ForceConfig -or -not (Test-Path $cfgPath)) {
    Copy-Item (Join-Path $src "hot-standby.example.json") $cfgPath -Force
    Write-Host "Installed config -> $cfgPath"
} else {
    Write-Host "Kept existing config -> $cfgPath (use -ForceConfig to overwrite)"
}

if (Test-Path $ocJsonPath) {
    $raw = Get-Content -Raw -Encoding UTF8 $ocJsonPath
    $data = $raw | ConvertFrom-Json
    if (-not $data.plugins) { $data | Add-Member -NotePropertyName "plugins" -NotePropertyValue @() }
    $pluginsList = @($data.plugins)
    $entry = "./plugins/opencode-hot-standby"
    $has = $false
    foreach ($p in $pluginsList) {
        if ($p -eq $entry -or ($p.package -and $p.package -eq $entry)) { $has = $true }
    }
    if (-not $has) {
        $pluginsList += $entry
        $data.plugins = $pluginsList
        $data | ConvertTo-Json -Depth 16 | Set-Content -Encoding UTF8 $ocJsonPath
        Write-Host "Registered plugin in $ocJsonPath"
    }
}

Write-Host "opencode-hot-standby installed successfully."
Write-Host "Optional env vars: KILO_API_KEY, NVIDIA_API_KEY (auto-detected when set)."
