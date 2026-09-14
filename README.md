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
