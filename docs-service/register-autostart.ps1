param(
  [string]$TaskName = 'myplan-docs',
  [ValidateRange(0, 3600)]
  [int]$DelaySeconds = 30
)

# Starts the Documents service (local mode only) hidden after Windows sign-in.
# It must run in the signed-in session: Word/PowerPoint export .docx/.pptx to PDF.
$ErrorActionPreference = 'Stop'
$servicePath = $PSScriptRoot
$pythonw = Join-Path $servicePath '.venv\Scripts\pythonw.exe'
if (-not (Test-Path $pythonw)) { throw "Run setup.cmd first ($pythonw not found)." }

$action = New-ScheduledTaskAction -Execute $pythonw -Argument '-I app\server.py' -WorkingDirectory $servicePath
$trigger = New-ScheduledTaskTrigger -AtLogOn -User "$env:USERDOMAIN\$env:USERNAME"
$trigger.Delay = "PT${DelaySeconds}S"
$settings = New-ScheduledTaskSettingsSet -MultipleInstances IgnoreNew -RestartCount 3 -RestartInterval (New-TimeSpan -Minutes 1) -ExecutionTimeLimit (New-TimeSpan -Seconds 0) -StartWhenAvailable -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries

Register-ScheduledTask -TaskName $TaskName -Action $action -Trigger $trigger -Settings $settings -RunLevel Limited -Force | Out-Null
Write-Host "Registered '$TaskName'. The Documents service starts hidden after Windows sign-in."
Write-Host "Start it now: schtasks /Run /TN $TaskName"
Write-Host "Log: $env:LOCALAPPDATA\myplan\docs\service.log"
