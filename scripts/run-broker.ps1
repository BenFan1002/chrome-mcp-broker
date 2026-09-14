[CmdletBinding()]
param(
  [int]$Port = 8790
)

$ErrorActionPreference = 'Stop'
$Repo = Split-Path -Parent $PSScriptRoot
$Main = Join-Path $Repo 'dist\main.js'
$LogDir = Join-Path $env:LOCALAPPDATA 'chrome-mcp-broker\logs'
$OutLog = Join-Path $LogDir 'broker.out.log'
$ErrLog = Join-Path $LogDir 'broker.err.log'
$LocalChromeMcp = Join-Path $env:LOCALAPPDATA 'mcp-servers\node_modules\chrome-devtools-mcp\build\src\bin\chrome-devtools-mcp.js'

if (-not (Test-Path -LiteralPath $Main)) {
  throw "Build output not found: $Main. Run npm run build first."
}
if (-not (Test-Path -LiteralPath $LogDir)) {
  New-Item -ItemType Directory -Path $LogDir -Force | Out-Null
}

$env:CHROME_MCP_BROKER_HOST = '127.0.0.1'
$env:CHROME_MCP_BROKER_PORT = [string]$Port

if (Test-Path -LiteralPath $LocalChromeMcp) {
  $env:CHROME_MCP_COMMAND = 'node'
  $env:CHROME_MCP_ARGS_JSON = @(
    $LocalChromeMcp,
    '--autoConnect',
    '--channel=stable',
    '--no-usage-statistics'
  ) | ConvertTo-Json -Compress
} else {
  Remove-Item Env:CHROME_MCP_COMMAND -ErrorAction SilentlyContinue
  Remove-Item Env:CHROME_MCP_ARGS_JSON -ErrorAction SilentlyContinue
}

$node = (Get-Command node -ErrorAction SilentlyContinue).Source
if (-not $node) {
  $node = 'C:\nvm4w\nodejs\node.exe'
}
if (-not (Test-Path -LiteralPath $node)) {
  throw "node executable not found: $node"
}

Set-Location -LiteralPath $Repo
$commandLine = '""{0}" "{1}" 1>>"{2}" 2>>"{3}""' -f $node, $Main, $OutLog, $ErrLog
& $env:ComSpec /d /s /c $commandLine
exit $LASTEXITCODE
