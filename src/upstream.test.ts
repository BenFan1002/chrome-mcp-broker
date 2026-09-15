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

test("third consecutive list_pages timeout recycles zombie peer and retries once", async () => {
  let connects = 0;
  let firstClosed = 0;
  const first: McpPeer = {
    async listTools() { return []; },
    async callTool() {
      throw new Error("MCP error -32001: Request timed out");
    },
    async close() {
      firstClosed += 1;
    },
  };
  const second: McpPeer = {
    async listTools() { return []; },
    async callTool() {
      return { content: [{ type: "text", text: "fresh peer" }], isError: false };
    },
    async close() {},
  };
  const upstream = new ChromeUpstream(async () => {
    connects += 1;
    return connects === 1 ? first : second;
  }, {
    cdpHealthProbe: async () => true,
  });

  await assert.rejects(() => upstream.callTool("list_pages", {}), /Request timed out/);
  await assert.rejects(() => upstream.callTool("list_pages", {}), /Request timed out/);
  const result = await upstream.callTool("list_pages", {});

  assert.equal(connects, 2);
  assert.equal(firstClosed, 1);
  assert.equal(result.isError, false);
  assert.equal(upstream.health.consecutiveTimeouts, 0);
  assert.equal(upstream.health.chrome, "healthy");
});

test("timeout threshold does not recycle MCP when raw CDP is unhealthy", async () => {
  let connects = 0;
  let closed = 0;
  let probes = 0;
  const peer: McpPeer = {
    async listTools() { return []; },
    async callTool() {
      throw new Error("MCP error -32001: Request timed out");
    },
    async close() { closed += 1; },
  };
  const upstream = new ChromeUpstream(
    async () => {
      connects += 1;
      return peer;
    },
    {
      timeoutRecycleThreshold: 2,
      cdpHealthProbe: async () => {
        probes += 1;
        return false;
      },
    },
  );

  await assert.rejects(() => upstream.callTool("list_pages", {}), /Request timed out/);
  await assert.rejects(() => upstream.callTool("list_pages", {}), /Request timed out/);

  assert.equal(probes, 1);
  assert.equal(connects, 1);
  assert.equal(closed, 0);
  assert.equal(upstream.health.transport, "connected");
  assert.equal(upstream.health.chrome, "unreachable");
});

test("timeout recycle cooldown prevents a restart loop", async () => {
  let connects = 0;
  let firstClosed = 0;
  let secondClosed = 0;
  let now = new Date("2026-09-14T18:00:00.000Z");
  const makeTimeoutPeer = (onClose: () => void): McpPeer => ({
    async listTools() { return []; },
    async callTool() {
      throw new Error("MCP error -32001: Request timed out");
    },
    async close() { onClose(); },
  });
  const first = makeTimeoutPeer(() => { firstClosed += 1; });
  const second = makeTimeoutPeer(() => { secondClosed += 1; });
  const third: McpPeer = {
    async listTools() { return []; },
    async callTool() { return { content: [], isError: false }; },
    async close() {},
  };
  const upstream = new ChromeUpstream(
    async () => {
      connects += 1;
      return connects === 1 ? first : connects === 2 ? second : third;
    },
    {
      timeoutRecycleThreshold: 2,
      timeoutRecycleCooldownMs: 300_000,
      now: () => now,
      cdpHealthProbe: async () => true,
    },
  );

  await assert.rejects(() => upstream.callTool("list_pages", {}), /Request timed out/);
  await assert.rejects(() => upstream.callTool("list_pages", {}), /Request timed out/);
  assert.equal(connects, 2);
  assert.equal(firstClosed, 1);

  await assert.rejects(() => upstream.callTool("list_pages", {}), /Request timed out/);
  assert.equal(connects, 2);
  assert.equal(secondClosed, 0);

  now = new Date(now.getTime() + 300_001);
  const result = await upstream.callTool("list_pages", {});
  assert.equal(connects, 3);
  assert.equal(secondClosed, 1);
  assert.equal(result.isError, false);
});

test("timeout on the fresh peer after recycle marks Chrome unreachable", async () => {
  let connects = 0;
  const timeoutPeer = (): McpPeer => ({
    async listTools() { return []; },
    async callTool() {
      throw new Error("MCP error -32001: Request timed out");
    },
    async close() {},
  });
  const upstream = new ChromeUpstream(
    async () => {
      connects += 1;
      return timeoutPeer();
    },
    {
      timeoutRecycleThreshold: 1,
      cdpHealthProbe: async () => true,
    },
  );

  await assert.rejects(() => upstream.callTool("list_pages", {}), /Request timed out/);

  assert.equal(connects, 2);
  assert.equal(upstream.health.transport, "connected");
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
