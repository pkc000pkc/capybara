$ErrorActionPreference = "Stop"
$Root = Split-Path -Parent (Split-Path -Parent $MyInvocation.MyCommand.Path)
$Out = Join-Path $env:TEMP "boss-flow-check"
New-Item -ItemType Directory -Force -Path $Out | Out-Null
$Py = Join-Path $env:LOCALAPPDATA "Programs\Python\Python312\python.exe"
if (-not (Test-Path $Py)) { $Py = "py" }
Write-Output "ROOT=$Root"
Write-Output "OUT=$Out"
Set-Location $Root
& $Py -m pip install -r requirements.txt
& $Py -m playwright install msedge
$env:PYTHONPATH = $Root
& $Py -m boss_flow.cli probe --out (Join-Path $Out "probe.json")
& $Py -m boss_flow.cli run --cdp http://127.0.0.1:9222 --query "Java" --city 101010100 --out-dir $Out
Write-Output "DONE"
