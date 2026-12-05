# Starts Agent Office (if it is not already running) and opens it in the browser.
#   .\start.ps1             server in a minimized window, then the browser
#   .\start.ps1 -NoBrowser  only make sure the server runs
#   .\start.ps1 -Restart    stop whatever listens on the port first
param([switch]$NoBrowser, [switch]$Restart, [int]$Port = 4777)
$ErrorActionPreference = 'Stop'
$here = Split-Path -Parent $MyInvocation.MyCommand.Path
$url = "http://127.0.0.1:$Port/"

function Test-Office {
    try { $r = Invoke-WebRequest -Uri ($url + 'api/state') -UseBasicParsing -TimeoutSec 3; return $r.StatusCode -eq 200 }
    catch { return $false }
}

if (-not (Get-Command node -ErrorAction SilentlyContinue)) {
    Write-Host 'node was not found on PATH. Install Node.js 18 or newer, then run start.ps1 again.' -ForegroundColor Red
    exit 1
}

if ($Restart) {
    foreach ($c in @(Get-NetTCPConnection -LocalPort $Port -State Listen -ErrorAction SilentlyContinue)) {
        Stop-Process -Id $c.OwningProcess -Force -ErrorAction SilentlyContinue
    }
    Start-Sleep -Milliseconds 500
}

if (Test-Office) {
    Write-Host "Agent Office is already running at $url"
} else {
    Start-Process -FilePath 'node' -ArgumentList @('bin/agent-office.js', '--port', "$Port") -WorkingDirectory $here -WindowStyle Minimized | Out-Null
    $ok = $false
    for ($i = 0; $i -lt 60; $i++) { Start-Sleep -Milliseconds 250; if (Test-Office) { $ok = $true; break } }
    if (-not $ok) {
        Write-Host "The server did not answer on $url. Run 'node bin/agent-office.js' in $here to see the error." -ForegroundColor Red
        exit 1
    }
    Write-Host "Agent Office started at $url (the server window is minimized; close it to stop)"
}

if (-not $NoBrowser) { Start-Process $url }
