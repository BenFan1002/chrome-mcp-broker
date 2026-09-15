# chrome-mcp-broker

A local singleton broker for Chrome DevTools MCP. It keeps exactly one
`chrome-devtools-mcp` process attached to the user's real Chrome and lets
multiple local MCP clients share that process.

This exists to remove an order-sensitive failure observed when DevSpace and
`chatgpt-session-rotator` each launched their own `chrome-devtools-mcp
--autoConnect`: the later controller could initialize and list tool schemas but
then hang on `list_pages`.

## Architecture

```text
DevSpace ───── stdio shim ──┐
                            ├── http://127.0.0.1:8790/mcp
rotator ────── stdio shim ──┘            │
                                         ▼
                               chrome-mcp-broker
                                         │
                                  one stdio child
                                         │
                                         ▼
                              chrome-devtools-mcp
                                         │
                                         ▼
                                       Chrome
```

The broker binds to `127.0.0.1` by default and does not accept an upstream
command from MCP callers.

## Development

```powershell
npm install
npm test
npm run typecheck
npm run build
```

Start the broker:

```powershell
node dist/main.js
```

Health check:

```powershell
curl.exe http://127.0.0.1:8790/healthz
```

The health payload distinguishes broker transport state from real Chrome
health. A live stdio proxy is not enough to mark Chrome healthy: only a
successful browser tool call does that. It also reports the current consecutive
timeout streak and the timestamp of the last successful browser tool call.

The broker self-recovers transport death, but deliberately does not recycle a
live MCP process merely because a tool request timed out:

- a transport death (`Connection closed`) evicts the dead upstream immediately;
  safe read-only discovery (`listTools` / `list_pages`) retries once on a fresh
  upstream, while potentially side-effecting tools are never replayed;
- one or two consecutive tool request timeouts mark Chrome `degraded`; three
  consecutive timeouts mark it `unreachable`, but the existing MCP child stays
  attached. The broker does not open a second CDP WebSocket and does not restart
  the child on timeout, because either action can trigger another Chrome
  `Allow remote debugging` prompt. A later successful browser tool call clears
  the timeout streak and restores `healthy`.

The hidden Windows launcher also enables persistent diagnostics under `.logs/`:

- `.logs/broker.log` records each upstream browser tool call with a request id,
  elapsed time, success/error/timeout outcome, and timeout streak;
- `.logs/chrome-devtools-mcp.log` is the upstream server's own debug/Puppeteer
  log, enabled with `--logFile`, so a stalled request can be correlated with the
  last upstream stage it reached.

The default upstream is pinned to `chrome-devtools-mcp@1.9.0` with
`--autoConnect --channel=stable --no-usage-statistics`. On this machine the
broker connector automatically prefers the already-installed local 1.9.0
binary under `%LOCALAPPDATA%\mcp-servers`.

## Environment

- `CHROME_MCP_BROKER_HOST` — default `127.0.0.1`.
- `CHROME_MCP_BROKER_PORT` — default `8790`.
- `CHROME_MCP_COMMAND` — fixed upstream executable selected at broker startup.
- `CHROME_MCP_ARGS_JSON` — JSON array of fixed upstream arguments.
- `CHROME_MCP_CWD` — optional upstream working directory.
- `CHROME_MCP_BROKER_URL` — URL used by the stdio shim; default
  `http://127.0.0.1:8790/mcp`.

## Stdio shim

Existing stdio-only MCP consumers can launch:

```powershell
node C:\Code\chrome-mcp-broker\dist\stdio-proxy.js
```

That process does **not** launch Chrome or Chrome DevTools MCP. It only proxies
stdio MCP messages to the localhost broker.

## Real two-client smoke

With the broker running:

```powershell
npm run smoke:two-clients
```

Both clients must print `CLIENT_A_OK` / `CLIENT_B_OK` and the same real Chrome
tab list. Process inspection should show one broker-owned
`chrome-devtools-mcp` process.

## Windows startup

After building and manually validating the broker:

```powershell
powershell -ExecutionPolicy Bypass -File .\scripts\install-windows-task.ps1
```

This creates an interactive-user, limited scheduled task named
`Chrome MCP Broker`. The task starts the broker hidden at logon; the broker then
owns the single Chrome debugging connection for DevSpace and the rotator.

On Windows the scheduled task launches through `wscript.exe //B //NoLogo` so
neither the broker nor `chrome-devtools-mcp` opens a console window. The broker
also monitors the hidden launcher's PID and shuts itself down when the scheduled
task is stopped, avoiding orphaned Node processes.
