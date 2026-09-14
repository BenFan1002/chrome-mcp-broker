# Chrome MCP Broker Design

## Goal

Run exactly one `chrome-devtools-mcp` process against the user's real Chrome profile and let multiple local clients (initially DevSpace and `chatgpt-session-rotator`) share it without creating additional Chrome debugging controllers.

## Motivation

The current setup lets both DevSpace and `chatgpt-session-rotator` launch their own `chrome-devtools-mcp --autoConnect` process. Real testing showed an order-sensitive failure: when DevSpace connects first, a later rotator MCP process completes MCP initialization and `listTools()` but `list_pages` times out. When the rotator connects first, DevSpace can connect later and both work. A single broker removes this lifecycle race entirely.

## Architecture

`chrome-mcp-broker` is a localhost-only MCP server that owns one upstream stdio `chrome-devtools-mcp` child process. Downstream clients connect to the broker over Streamable HTTP. The broker forwards MCP `tools/list` and `tools/call` requests to the one upstream client and returns the upstream result unchanged.

The broker owns upstream lifecycle. It starts the upstream lazily on the first request, reuses it for every downstream client, and evicts/restarts it only after a confirmed transport/process failure. Tool-level MCP errors are returned to the caller and do not automatically restart the child.

## Interfaces

- Listen address: `127.0.0.1` only.
- Default port: `8790`.
- MCP endpoint: `http://127.0.0.1:8790/mcp`.
- Health endpoint: `GET /healthz` returns JSON with broker and upstream state.
- Upstream default command: local pinned `chrome-devtools-mcp` executable when configured, otherwise `npx -y chrome-devtools-mcp@1.9.0 --autoConnect --channel=stable --no-usage-statistics`.
- Configuration is process-local CLI/env, not model-controlled.

## Downstream integration

DevSpace must stop launching `chrome-devtools-mcp` directly. Its configured `chrome-real` source should instead point to a small stdio bridge shipped by this repo. That bridge forwards MCP over HTTP to `http://127.0.0.1:8790/mcp` while preserving the existing DevSpace stdio MCP configuration model.

`chatgpt-session-rotator` should likewise stop launching `chrome-devtools-mcp` directly and use the same stdio bridge (or the broker's HTTP endpoint directly if its browser adapter supports Streamable HTTP cleanly). The preferred first integration is the stdio bridge because it minimizes changes in the rotator.

## Concurrency and correctness

The broker does not serialize all calls globally. The MCP SDK already correlates request IDs and the upstream Chrome MCP supports concurrent page-routed tool calls. The broker forwards calls concurrently, but lifecycle transitions (connect, evict, close) are protected by one shared connection promise so only one upstream child is ever started.

Page identity remains the caller's responsibility. Consumers must prefer explicit `pageId` routing and avoid treating globally selected pages as ownership. The broker does not rewrite tool arguments or invent session affinity.

## Failure handling

- Upstream process exits or stdio closes: evict the cached connection; the next request reconnects.
- Upstream connect failure: return a clear MCP tool/list failure; leave no cached dead connection.
- Upstream `Request timed out`: return the timeout to the caller. Do not immediately restart the process because a slow Chrome operation is not proof of transport death.
- Broker shutdown: close the upstream MCP client and HTTP server cleanly.
- Downstream client disconnect: no effect on the shared upstream connection.

## Security

- Bind only to `127.0.0.1` by default.
- Never accept an upstream executable path or arbitrary command from MCP callers.
- No remote/public listener in v1.
- Do not log tool arguments by default because browser tool arguments can contain sensitive page data.

## Windows lifecycle

The broker should support a hidden Windows startup task after manual verification. The task starts the broker, not `chrome-devtools-mcp` directly. The first real browser call may trigger Chrome's debugging permission once; DevSpace and rotator restarts must not trigger additional Chrome permission requests because they no longer own the upstream process.

## Verification

1. Unit tests prove one upstream connector instance is reused across multiple downstream MCP clients.
2. Unit tests prove a transport failure evicts the shared upstream and a later request reconnects exactly once.
3. A real smoke test connects two downstream clients simultaneously and verifies both can call `list_pages` while exactly one `chrome-devtools-mcp` process exists.
4. After integration, DevSpace `chrome-real` and rotator both list the same real Chrome tabs without either launching another upstream Chrome MCP process.

## Non-goals

- Browser session isolation between downstream clients.
- Remote access to the broker.
- Replacing Chrome DevTools MCP or interpreting its tool schemas.
- Generic arbitrary MCP multiplexing beyond the single configured Chrome upstream in v1.
