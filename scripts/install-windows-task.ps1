[CmdletBinding()]
param(
  [string]$TaskName = 'Chrome MCP Broker',
  [switch]$NoStart
)

$ErrorActionPreference = 'Stop'
$Repo = Split-Path -Parent $PSScriptRoot
$Main = Join-Path $Repo 'dist\main.js'
$Launcher = Join-Path $PSScriptRoot 'run-broker-hidden.vbs'
$node = (Get-Command node -ErrorAction SilentlyContinue).Source
if (-not $node) { $node = 'C:\nvm4w\nodejs\node.exe' }
if (-not (Test-Path -LiteralPath $node)) {
  throw "node executable not found: $node"
}
if (-not (Test-Path -LiteralPath $Main)) {
  throw "Build output not found: $Main. Run npm run build first."
}
if (-not (Test-Path -LiteralPath $Launcher)) {
  throw "Hidden launcher not found: $Launcher"
}

$wscript = Join-Path $env:SystemRoot 'System32\wscript.exe'
$launcherArgs = "//B //NoLogo `"$Launcher`" `"$node`" `"$Main`" `"$Repo`""

$action = New-ScheduledTaskAction `
  -Execute $wscript `
  -Argument $launcherArgs `
  -WorkingDirectory $Repo
$trigger = New-ScheduledTaskTrigger -AtLogOn -User $env:USERNAME
$principal = New-ScheduledTaskPrincipal `
  -UserId $env:USERNAME `
  -LogonType Interactive `
  -RunLevel Limited
$settings = New-ScheduledTaskSettingsSet `
  -AllowStartIfOnBatteries `
  -DontStopIfGoingOnBatteries `
  -MultipleInstances IgnoreNew `
  -RestartCount 3 `
  -RestartInterval (New-TimeSpan -Minutes 1)

Register-ScheduledTask `
  -TaskName $TaskName `
  -Action $action `
  -Trigger $trigger `
  -Principal $principal `
  -Settings $settings `
  -Force | Out-Null

if (-not $NoStart) {
  Start-ScheduledTask -TaskName $TaskName
}

Get-ScheduledTask -TaskName $TaskName |
  Select-Object TaskName, State, @{n='LogonType';e={$_.Principal.LogonType}}, @{n='RunLevel';e={$_.Principal.RunLevel}}
