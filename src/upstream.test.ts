import assert from "node:assert/strict";
import test from "node:test";
import { ChromeUpstream, type McpPeer } from "./upstream.js";

test("reuses one connected peer across multiple calls", async () => {
  let connects = 0;
  const calls: string[] = [];
  const peer: McpPeer = {
    async listTools() {
      calls.push("listTools");
      return [{ name: "list_pages", inputSchema: { type: "object" } }];
    },
    async callTool(name) {
      calls.push(name);
      return { content: [{ type: "text", text: "ok" }], isError: false };
    },
    async close() {},
  };
  const upstream = new ChromeUpstream(async () => {
    connects += 1;
    return peer;
  });

  await upstream.listTools();
  await upstream.callTool("list_pages", {});
  await upstream.callTool("evaluate_script", { pageId: 1 });

  assert.equal(connects, 1);
  assert.deepEqual(calls, ["listTools", "list_pages", "evaluate_script"]);
});

test("read-only listTools retries once after transport failure", async () => {
  let connects = 0;
  let firstClosed = 0;
  const first: McpPeer = {
    async listTools() {
      throw new Error("transport closed");
    },
    async callTool() {
      throw new Error("transport closed");
    },
    async close() {
      firstClosed += 1;
    },
  };
  const second: McpPeer = {
    async listTools() {
      return [{ name: "list_pages", inputSchema: { type: "object" } }];
    },
    async callTool() {
      return { content: [{ type: "text", text: "recovered" }], isError: false };
    },
    async close() {},
  };
  const upstream = new ChromeUpstream(async () => {
    connects += 1;
    return connects === 1 ? first : second;
  });

  const tools = await upstream.listTools();
  assert.equal(connects, 2);
  assert.equal(firstClosed, 1);
  assert.equal(tools[0]?.name, "list_pages");
});

test("read-only list_pages retries once after a transport death", async () => {
  let connects = 0;
  let firstClosed = 0;
  const first: McpPeer = {
    async listTools() { return []; },
    async callTool() {
      throw new Error("MCP error -32000: Connection closed");
    },
    async close() {
      firstClosed += 1;
    },
  };
  const second: McpPeer = {
    async listTools() { return []; },
    async callTool() {
      return { content: [{ type: "text", text: "recovered" }], isError: false };
    },
    async close() {},
  };
  const upstream = new ChromeUpstream(async () => {
    connects += 1;
    return connects === 1 ? first : second;
  });

  const result = await upstream.callTool("list_pages", {});

  assert.equal(connects, 2);
  assert.equal(firstClosed, 1);
  assert.equal(result.isError, false);
});

test("concurrent identical list_pages calls share one upstream request", async () => {
  let calls = 0;
  let release!: () => void;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  const peer: McpPeer = {
    async listTools() { return []; },
    async callTool() {
      calls += 1;
      await gate;
      return { content: [{ type: "text", text: "ok" }], isError: false };
    },
    async close() {},
  };
  const upstream = new ChromeUpstream(async () => peer);

  const first = upstream.callTool("list_pages", {});
  const second = upstream.callTool("list_pages", {});
  const third = upstream.callTool("list_pages", {});
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.equal(calls, 1);

  release();
  const results = await Promise.all([first, second, third]);
  assert.equal(calls, 1);
  assert.equal(results.every((result) => result.isError === false), true);
});

test("unsafe tool is not replayed after a transport death", async () => {
  let connects = 0;
  let calls = 0;
  const first: McpPeer = {
    async listTools() { return []; },
    async callTool() {
      calls += 1;
      throw new Error("MCP error -32000: Connection closed");
    },
    async close() {},
  };
  const second: McpPeer = {
    async listTools() { return []; },
    async callTool() {
      calls += 1;
      return { content: [], isError: false };
    },
    async close() {},
  };
  const upstream = new ChromeUpstream(async () => {
    connects += 1;
    return connects === 1 ? first : second;
  });

  await assert.rejects(
    () => upstream.callTool("evaluate_script", { pageId: 1 }),
    /Connection closed/,
  );

  assert.equal(connects, 1);
  assert.equal(calls, 1);
});

test("tool request timeout does not evict the shared peer", async () => {
  let connects = 0;
  let closed = 0;
  let calls = 0;
  const peer: McpPeer = {
    async listTools() {
      return [];
    },
    async callTool() {
      calls += 1;
      if (calls === 1) throw new Error("MCP error -32001: Request timed out");
      return { content: [{ type: "text", text: "ok" }], isError: false };
    },
    async close() {
      closed += 1;
    },
  };
  const upstream = new ChromeUpstream(async () => {
    connects += 1;
    return peer;
  });

  await assert.rejects(
    () => upstream.callTool("list_pages", {}),
    /Request timed out/,
  );
  const result = await upstream.callTool("list_pages", {});

  assert.equal(connects, 1);
  assert.equal(closed, 0);
  assert.equal(result.isError, false);
});

test("an error reply for an unknown tool keeps the shared peer", async () => {
  let connects = 0;
  let closed = 0;
  const peer: McpPeer = {
    async listTools() { return []; },
    async callTool(name) {
      if (name === "--help") throw new Error("MCP error -32602: Tool --help not found");
      return { content: [{ type: "text", text: "ok" }], isError: false };
    },
    async close() {
      closed += 1;
    },
  };
  const upstream = new ChromeUpstream(async () => {
    connects += 1;
    return peer;
  });

  await upstream.callTool("list_pages", {});
  await assert.rejects(() => upstream.callTool("--help", {}), /Tool --help not found/);
  const result = await upstream.callTool("list_pages", {});

  assert.equal(connects, 1);
  assert.equal(closed, 0);
  assert.equal(result.isError, false);
  assert.equal(upstream.health.chrome, "healthy");
});

test("repeated list_pages timeouts never create a second remote-debugging connection", async () => {
  let connects = 0;
  let closed = 0;
  const peer: McpPeer = {
    async listTools() { return []; },
    async callTool() {
      throw new Error("MCP error -32001: Request timed out");
    },
    async close() {
      closed += 1;
    },
  };
  const upstream = new ChromeUpstream(async () => {
    connects += 1;
    return peer;
  }, {
    timeoutUnreachableThreshold: 3,
  });

  await assert.rejects(() => upstream.callTool("list_pages", {}), /Request timed out/);
  await assert.rejects(() => upstream.callTool("list_pages", {}), /Request timed out/);
  await assert.rejects(() => upstream.callTool("list_pages", {}), /Request timed out/);

  assert.equal(connects, 1);
  assert.equal(closed, 0);
  assert.equal(upstream.health.consecutiveTimeouts, 3);
  assert.equal(upstream.health.chrome, "unreachable");
});

test("successful tool call resets timeout streak and records Chrome health", async () => {
  let calls = 0;
  const peer: McpPeer = {
    async listTools() { return []; },
    async callTool() {
      calls += 1;
      if (calls === 1) throw new Error("MCP error -32001: Request timed out");
      return { content: [], isError: false };
    },
    async close() {},
  };
  const upstream = new ChromeUpstream(async () => peer);

  await assert.rejects(() => upstream.callTool("list_pages", {}), /Request timed out/);
  assert.equal(upstream.health.consecutiveTimeouts, 1);
  assert.equal(upstream.health.chrome, "degraded");

  await upstream.callTool("list_pages", {});
  assert.equal(upstream.health.consecutiveTimeouts, 0);
  assert.equal(upstream.health.chrome, "healthy");
  assert.equal(typeof upstream.health.lastSuccessfulToolCallAt, "string");
});

test("diagnostic logger records tool call start and timeout with elapsed time", async () => {
  const entries: Array<Record<string, unknown>> = [];
  let nowMs = 1_000;
  const peer: McpPeer = {
    async listTools() { return []; },
    async callTool() {
      nowMs = 1_750;
      throw new Error("MCP error -32001: Request timed out");
    },
    async close() {},
  };
  const upstream = new ChromeUpstream(async () => peer, {
    clockMs: () => nowMs,
    diagnosticLog: (entry) => entries.push(entry),
  });

  await assert.rejects(() => upstream.callTool("list_pages", {}), /Request timed out/);

  assert.deepEqual(entries, [
    { event: "tool-call-start", tool: "list_pages", requestId: 1, backend: "legacy-cdp" },
    {
      event: "tool-call-timeout",
      tool: "list_pages",
      requestId: 1,
      elapsedMs: 750,
      backend: "legacy-cdp",
      consecutiveTimeouts: 1,
    },
  ]);
});

test("fast backend success does not clear a legacy timeout streak", async () => {
  let legacyCalls = 0;
  const peer: McpPeer = {
    async listTools() { return []; },
    backendForTool(name) {
      return name === "browser_batch" ? "fast-extension" : "legacy-cdp";
    },
    async callTool(name) {
      if (name === "list_pages") {
        legacyCalls += 1;
        throw new Error("MCP error -32001: Request timed out");
      }
      return { content: [{ type: "text", text: "ok" }], isError: false };
    },
    async close() {},
  };
  const upstream = new ChromeUpstream(async () => peer, { timeoutUnreachableThreshold: 3 });

  await assert.rejects(() => upstream.callTool("list_pages", {}), /Request timed out/);
  await assert.rejects(() => upstream.callTool("list_pages", {}), /Request timed out/);
  await assert.rejects(() => upstream.callTool("list_pages", {}), /Request timed out/);
  assert.equal(upstream.health.backends.legacyCdp.chrome, "unreachable");

  await upstream.callTool("browser_batch", {});
  assert.equal(upstream.health.backends.fastExtension.chrome, "healthy");
  assert.equal(upstream.health.backends.legacyCdp.chrome, "unreachable");
  assert.equal(upstream.health.chrome, "unreachable");
  assert.equal(upstream.health.consecutiveTimeouts, 3);
  assert.equal(legacyCalls, 3);
});

test("concurrent first callers share the same pending connection", async () => {
  let connects = 0;
  let release!: (peer: McpPeer) => void;
  const pending = new Promise<McpPeer>((resolve) => {
    release = resolve;
  });
  const peer: McpPeer = {
    async listTools() {
      return [];
    },
    async callTool() {
      return { content: [], isError: false };
    },
    async close() {},
  };
  const upstream = new ChromeUpstream(async () => {
    connects += 1;
    return pending;
  });

  const first = upstream.listTools();
  const second = upstream.callTool("list_pages", {});
  release(peer);
  await Promise.all([first, second]);

  assert.equal(connects, 1);
});
