# chrome-mcp-broker

Share one logged-in Chrome between several AI agents.

[chrome-devtools-mcp](https://github.com/ChromeDevTools/chrome-devtools-mcp) lets an agent drive the
Chrome you already use. It is built for one client at a time: start it from two and the second can list
its tools but hang on the first real call. Each new connection can also make Chrome ask you to allow
remote debugging again.

This broker runs a single `chrome-devtools-mcp` and lets every MCP client talk to it.

```text
agent A ── stdio ──┐
agent B ── stdio ──┼──► chrome-mcp-broker ──► chrome-devtools-mcp ──► your Chrome
agent C ── http ───┘      127.0.0.1:8790
```

It also keeps agents out of your way. Tabs they open stay in the background, sit together in a collapsed
group, and close when idle. Click one and it is yours.

## Quick start

You need Node.js 22.19 or later and Chrome with remote debugging allowed at
`chrome://inspect/#remote-debugging`.

```sh
npm install
npm run build
npm start
```

Then add the broker to each MCP client, over HTTP at `http://127.0.0.1:8790/mcp` or over stdio:

```json
{
  "mcpServers": {
    "chrome": {
      "command": "node",
      "args": ["/path/to/chrome-mcp-broker/dist/stdio-proxy.js"]
    }
  }
}
```

To get the tab handling, open `chrome://extensions`, turn on Developer mode, choose **Load unpacked** and
select the `extension` folder. Without it everything still works, but agent tabs are ordinary background
tabs that nobody closes.

On Windows, `scripts/install-windows-task.ps1` starts the broker hidden at every logon.

## Tools

Clients see the tools of `chrome-devtools-mcp`. Two of them gain a rule:

- **`new_page`** opens a leased background tab. Every call with its `pageId` renews the lease, and at most
  three leased tabs exist at once. Pass `tabOwnership: "user"` to open an ordinary tab for a person. A
  ChatGPT conversation that is already open is selected instead of opened twice.
- **`select_page`** never brings a leased tab to the front.

## Design

**A timeout is not a disconnect.** Reconnecting is the obvious cure for a slow call and the wrong one
here, because it can put a permission prompt on the user's screen. The broker replaces its connection only
when that connection is dead. Until then it reports Chrome as `degraded` and, after three timeouts in a
row, as `unreachable`.

**Only reads are repeated.** If the connection dies during `list_pages`, the call runs again on the new
one. A click or a script might already have taken effect, so those fail and the agent decides.

**The extension owns the leases.** `chrome-devtools-mcp` cannot group tabs, and a broker that crashed
would leave its tabs open. The extension keeps leases in storage and expires them with an alarm, so tabs
are cleaned up even when nothing else is running. The broker reaches it through the existing connection.

**The user always wins.** Activating a tab or dragging it out of the group ends its lease for good. When
the broker is unsure whether a tab is still the agent's, it leaves the tab open.

| Path                     | Responsibility                                        |
| ------------------------ | ----------------------------------------------------- |
| `src/server.ts`          | MCP over HTTP, and `/healthz`                         |
| `src/stdio-proxy.ts`     | Bridges stdio clients to the broker                   |
| `src/upstream.ts`        | The one shared connection: reuse, recovery, health    |
| `src/chrome-devtools.ts` | Starts and talks to `chrome-devtools-mcp`             |
| `src/tabs/`              | Tab policy: leases, limits, reuse of open pages       |
| `extension/`             | Creates, groups and expires leased tabs inside Chrome |

## Configuration

All settings are environment variables, read once at startup.

| Variable                            | Default                     | Meaning                                         |
| ----------------------------------- | --------------------------- | ----------------------------------------------- |
| `CHROME_MCP_BROKER_HOST`            | `127.0.0.1`                 | Address to listen on                            |
| `CHROME_MCP_BROKER_PORT`            | `8790`                      | Port to listen on                               |
| `CHROME_MCP_BROKER_URL`             | `http://127.0.0.1:8790/mcp` | Broker that the stdio proxy connects to         |
| `CHROME_MCP_AGENT_TAB_IDLE_MINUTES` | `10`                        | Idle minutes before a leased tab closes (1–120) |
| `CHROME_MCP_GROUP_EXTENSION_NAME`   | `Agent Tab Controller`      | Name of the extension that manages leases       |
| `CHROME_MCP_COMMAND`                | local install, else `npx`   | Program that starts `chrome-devtools-mcp`       |
| `CHROME_MCP_ARGS_JSON`              |                             | Its arguments, as a JSON array                  |
| `CHROME_MCP_CWD`                    |                             | Its working directory                           |
| `CHROME_MCP_BROKER_LOG_FILE`        |                             | Log of every tool call, rotated at 16 MiB       |
| `CHROME_MCP_LOG_FILE`               |                             | Protocol log for debugging; grows very quickly  |
| `CHROME_MCP_EXIT_WITH_PARENT`       |                             | `1` stops the broker when its launcher exits    |

## Security

The broker gives its clients full control of a browser that is logged in as you, and it does not
authenticate them. It listens on loopback only; do not expose it to a network. Any program running under
your account can reach it.

## Development

```sh
npm run check   # formatting, types and tests
npm run smoke   # the built broker against a throwaway headless Chrome
```

## License

[MIT](LICENSE)
