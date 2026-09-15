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

The broker self-recovers two common stale-upstream cases:

- a transport death (`Connection closed`) evicts the dead upstream immediately;
  safe read-only discovery (`listTools` / `list_pages`) retries once on a fresh
  upstream, while potentially side-effecting tools are never replayed;
- three consecutive tool request timeouts trigger a raw browser-level CDP
  health probe (`DevToolsActivePort` + `Target.getTargets`) before any recycle.
  If CDP is healthy, the MCP child is the likely zombie and is recycled. If CDP
  is unhealthy, the broker leaves the MCP child in place and reports Chrome as
  unreachable instead of repeatedly re-attaching and re-triggering Chrome
  debugging authorization. Timeout-driven recycles still have a five-minute
  cooldown.

If the fresh upstream also times out immediately after a zombie recycle, the
broker reports `chrome: "unreachable"`. That means the browser's own remote
debugging endpoint is unresponsive; restarting more MCP children is intentionally
suppressed because it cannot repair that Chrome-level failure and would only
create a restart loop.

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
- `CHROME_USER_DATA_DIR` — optional Chrome user-data directory used by the raw
  CDP health probe; defaults to `%LOCALAPPDATA%\Google\Chrome\User Data`.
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
