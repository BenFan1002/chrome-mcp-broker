# Chrome MCP Broker Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Build a localhost-only MCP broker that owns one Chrome DevTools MCP process and lets DevSpace plus `chatgpt-session-rotator` share it.

**Architecture:** A Node/TypeScript Streamable HTTP MCP server forwards tool discovery and calls to one cached stdio MCP client. A thin stdio shim lets existing stdio-only consumers connect to the broker without launching Chrome themselves.

**Tech Stack:** Node.js 24, TypeScript, `@modelcontextprotocol/sdk`, Node test runner via `tsx`.

**Spec:** `docs/superpowers/specs/2026-09-14-chrome-mcp-broker-design.md`

## Global Constraints

- Bind to `127.0.0.1` only by default.
- Default broker port is `8790`.
- The broker owns exactly one upstream `chrome-devtools-mcp` connection at a time.
- MCP callers cannot choose or override the upstream command.
- Tool arguments are not logged by default.
- Tool-level timeouts do not automatically restart the upstream process.

---

### Task 1: Shared upstream manager and tests

**Files:**
- Create: `package.json`
- Create: `tsconfig.json`
- Create: `src/upstream.ts`
- Create: `src/upstream.test.ts`

**Interfaces:**
- Produces: `ChromeUpstream` with `listTools()`, `callTool(name,args)`, and `close()`.
- Consumes: an injected `connect()` function in tests; production connector is added in Task 2.

- [ ] **Step 1: Write failing tests** proving two calls reuse one connected peer and a transport failure evicts the peer before the next call.
- [ ] **Step 2: Run `npm test -- src/upstream.test.ts`** and verify RED because `ChromeUpstream` does not exist.
- [ ] **Step 3: Implement minimal `ChromeUpstream`** with one cached connection promise and eviction on thrown transport errors.
- [ ] **Step 4: Re-run the focused test** and verify PASS.
- [ ] **Step 5: Commit** as `feat: add shared chrome upstream manager`.

### Task 2: Real stdio Chrome connector

**Files:**
- Create: `src/chrome-connector.ts`
- Create: `src/chrome-connector.test.ts`
- Modify: `src/upstream.ts`

**Interfaces:**
- Produces: `connectChromeDevtoolsMcp(config): Promise<McpPeer>`.
- Uses `Client` + `StdioClientTransport` from `@modelcontextprotocol/sdk`.

- [ ] **Step 1: Write a failing test** for command/args construction with pinned defaults and caller-supplied fixed configuration.
- [ ] **Step 2: Run focused test** and verify RED.
- [ ] **Step 3: Implement connector** using a fixed command/args object supplied by broker startup, never MCP requests.
- [ ] **Step 4: Run focused tests** and verify PASS.
- [ ] **Step 5: Commit** as `feat: connect broker to chrome devtools mcp`.

### Task 3: Streamable HTTP MCP broker server

**Files:**
- Create: `src/server.ts`
- Create: `src/server.test.ts`
- Create: `src/main.ts`

**Interfaces:**
- Produces: `createBrokerServer({host,port,upstream})` with `/mcp` and `/healthz`.
- Forwards MCP `tools/list` and `tools/call` to `ChromeUpstream`.

- [ ] **Step 1: Write failing integration tests** that create two independent MCP HTTP clients, call `tools/list`, and assert the injected upstream connector ran once.
- [ ] **Step 2: Run focused test** and verify RED.
- [ ] **Step 3: Implement MCP server** with SDK Streamable HTTP transport, localhost defaults, health JSON, and graceful close.
- [ ] **Step 4: Run server integration tests** and verify PASS.
- [ ] **Step 5: Commit** as `feat: expose shared chrome mcp over localhost`.

### Task 4: Stdio downstream shim

**Files:**
- Create: `src/stdio-proxy.ts`
- Create: `src/stdio-proxy.test.ts`

**Interfaces:**
- Produces CLI `chrome-mcp-proxy-stdio` that speaks MCP on stdin/stdout and forwards to broker HTTP.
- Default broker URL: `http://127.0.0.1:8790/mcp`.

- [ ] **Step 1: Write a failing test** using a fake broker server and stdio client to prove `listTools` and `callTool` are forwarded unchanged.
- [ ] **Step 2: Run focused test** and verify RED.
- [ ] **Step 3: Implement the shim** using an MCP server on stdio backed by an HTTP MCP client.
- [ ] **Step 4: Run focused test** and verify PASS.
- [ ] **Step 5: Commit** as `feat: add stdio proxy for broker clients`.

### Task 5: Real two-client smoke and Windows launcher

**Files:**
- Create: `scripts/smoke-two-clients.mjs`
- Create: `scripts/install-windows-task.ps1`
- Create: `README.md`

**Interfaces:**
- Smoke script opens two downstream clients against the broker and calls `list_pages` from both.
- Installer creates a hidden interactive user task that starts only the broker.

- [ ] **Step 1: Start broker manually** with the known local Chrome MCP binary and confirm one upstream process.
- [ ] **Step 2: Run two-client smoke** and verify both clients receive the real tab list while process inspection reports one `chrome-devtools-mcp` parent.
- [ ] **Step 3: Document startup/configuration** and add the Windows task installer.
- [ ] **Step 4: Run full `npm test`, `npm run typecheck`, and `npm run build`**.
- [ ] **Step 5: Commit** as `chore: add broker smoke and windows startup`.

### Task 6: Switch DevSpace to the broker

**Files:**
- Modify external user config: `~/.devspace/config.jsonc`

**Interfaces:**
- `chrome-real` command becomes the broker's stdio shim; it no longer launches `chrome-devtools-mcp`.

- [ ] **Step 1: Stop the existing DevSpace `chrome-real` child** after broker is healthy.
- [ ] **Step 2: Update the configured command/args** to launch `chrome-mcp-proxy-stdio`.
- [ ] **Step 3: Call DevSpace `mcp_call_tool(chrome-real,list_pages)`** and verify the real Chrome tabs are returned.
- [ ] **Step 4: Inspect processes** and verify only the broker-owned upstream Chrome MCP exists.

### Task 7: Switch rotator to the broker and restore watcher

**Files:**
- Modify external config: `~/.chatgpt-session-rotator/config.json`
- Modify `C:/Code/chatgpt-session-rotator` only if its stdio browser adapter needs a compatibility fix.

**Interfaces:**
- Browser command becomes the broker stdio shim.

- [ ] **Step 1: Point rotator browser config to the stdio shim** and leave the direct Chrome command removed.
- [ ] **Step 2: Start the global watcher** and verify it discovers current ChatGPT conversations without a Chrome permission prompt.
- [ ] **Step 3: Run a safe manual watcher smoke** and verify no repeated `browser discovery failed` timeout loop.
- [ ] **Step 4: Confirm DevSpace `chrome-real` still works concurrently** while watcher remains healthy.
- [ ] **Step 5: Run rotator focused/full tests if code changed** and inspect the final combined diffs before completion.
