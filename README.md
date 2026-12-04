# chrome-mcp-broker

A local singleton broker around one shared `chrome-devtools-mcp` process.
DevSpace and `chatgpt-session-rotator` both use the same native CDP connection
instead of launching competing browser drivers.

`new_page` for **agent-owned** tabs is one broker operation backed by the
`ChatGPT Controller` service worker. The extension creates a tab with
`active:false`, groups it into the **collapsed** `ChatGPT Agent` group, and
stores its sliding idle lease. The broker discovers the native
`chrome-devtools-mcp` `pageId` and returns it. Chrome tab IDs and native MCP
page IDs are distinct. No Claude browser backend or debugger is used.

`new_page` also carries an explicit ownership policy. Agent-owned tabs are the
default: they join a collapsed `ChatGPT Agent` group and are capped at three
leased tabs total. After 10 minutes with no tool operation on a leased page, a
Chrome alarm closes it; each operation carrying its `pageId` renews the lease.
The broker controls the idle duration, not the agent. If the user activates a
tab or moves it out of the group, it is released and never auto-closed by the
lease system. `tabOwnership="user"` is reserved for human-interactive
tabs such as `chatgpt-session-rotator` replacements; those tabs stay ungrouped,
do not count toward the agent cap, and are outside agent cleanup policy.

Tab switching is deliberately separate from tab creation. Existing pages are
switched in place with native `select_page`; callers should never close and
recreate a tab just to change context. As a guard against tool misuse,
`new_page` detects an already-open concrete ChatGPT `/c/<conversation-id>` URL
and selects that existing page instead of opening a duplicate, without
foregrounding the browser for agent-owned requests. Root/project
URLs that intentionally mean "start a fresh conversation" still create a new
tab normally.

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
                                         ▼
                              ┌──────────┴──────────┐
                              ▼                     ▼
                       chrome-devtools-mcp   ChatGPT Controller SW
                         discovers pageId           │
                                                    ├─ tabs.create(active:false)
                                                    ├─ tabs.group()
                                                    ├─ tabGroups.update(collapsed:true)
                                                    └─ persisted leases + alarms
```

The broker binds to `127.0.0.1` by default and does not accept an upstream
command from MCP callers. Callers use one `chrome-real` source and receive the
native Chrome DevTools MCP tool surface.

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

`/healthz` tracks the native CDP path. The legacy `backends.fastExtension`
field is retained only for compatibility with older health consumers and stays
`unknown`; no fast-extension process is created. Identical concurrent
`list_pages` requests are single-flight coalesced, and the upstream request is
bounded to 15s so abandoned downstream callers cannot accumulate a 60s
discovery backlog.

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
- identical concurrent `list_pages` calls are coalesced into one upstream CDP
  request. This prevents multiple downstream pollers from piling up duplicate
  60-second discovery requests when the legacy CDP path wedges.
- the legacy `list_pages` request itself uses a 15-second upstream timeout, so
  it fails before the common 20-second downstream timeout instead of continuing
  as an orphaned request after the caller has already given up.

The native CDP path still follows Chrome's own `--autoConnect` security model:
after the broker child is restarted, Chrome may require one fresh **Allow remote
debugging** confirmation before `list_pages` works again. Keeping a singleton
broker minimizes those reconnects.

The hidden Windows launcher also enables bounded diagnostics under `.logs/`:

- `.logs/broker.log` records each upstream browser tool call with a request id,
  elapsed time, success/error/timeout outcome, and timeout streak. It rotates at
  16 MiB and keeps two backups, bounding normal broker diagnostics to about
  48 MiB total. Small entries are buffered in memory and written in batches at
  64 KiB or every 5 seconds, whichever comes first; the broker does not fsync
  each event, avoiding a stream of tiny synchronous writes to the SSD;
- the upstream server's verbose Puppeteer protocol log is disabled by default
  because it can grow by multiple gigabytes per day. Set `CHROME_MCP_LOG_FILE`
  explicitly only for short-lived debugging when that level of detail is
  needed.

The default upstream is pinned to `chrome-devtools-mcp@1.12.0` (1.12.0 stops emulating focus on
tabs no tool has touched, which had broken in-page fullscreen in the real Chrome) with
`--autoConnect --channel=stable --no-usage-statistics`. On this machine the
broker connector automatically prefers the already-installed local binary under
`%LOCALAPPDATA%\mcp-servers`.

## Environment

- `CHROME_MCP_BROKER_HOST` — default `127.0.0.1`.
- `CHROME_MCP_BROKER_PORT` — default `8790`.
- `CHROME_MCP_COMMAND` — fixed upstream executable selected at broker startup.
- `CHROME_MCP_ARGS_JSON` — JSON array of fixed upstream arguments.
- `CHROME_MCP_CWD` — optional upstream working directory.
- `CHROME_MCP_GROUP_EXTENSION_NAME` — extension used only for native tab
  lifecycle; defaults to `ChatGPT Controller`.
- `CHROME_MCP_AGENT_TAB_IDLE_MINUTES` — sliding inactivity timeout in minutes,
  default `10` (range `1..120`). The Controller checks every minute, so
  cleanup can take approximately one extra minute after expiry.
- `CHROME_MCP_LOG_FILE` — optional path for the upstream server's very verbose
  Puppeteer protocol log. Disabled by default.
- `CHROME_MCP_BROKER_URL` — URL used by the stdio shim; default
  `http://127.0.0.1:8790/mcp`.

## Activating agent tab leases

The `ChatGPT Controller` unpacked extension must be updated to version
`0.10.13` and reloaded from `C:\Code\chatgpt-session-rotator\extension`.
The extension needs the additional `tabGroups` permission to collapse agent
groups. If the extension is not installed, not enabled, or its service worker
does not appear in `list_pages` within about two seconds, an agent `new_page`
opens an ordinary native background page instead and says in its result that
the page is not leased, grouped or auto-closed. If the Controller is present but
its lifecycle API is outdated or refuses the lease (for example at the tab cap),
the broker still refuses **before creating anything**. This does not affect
`tabOwnership="user"` and non-tab browser tools.

Build and restart the broker after reloading the extension, ideally when no
browser-automation task is active. Until both are updated, the live browser
continues to use the old tab creation behavior. Expired tabs are closed by the
Controller extension's alarm even if the broker or an agent stops sending tools.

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
