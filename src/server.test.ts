import assert from "node:assert/strict";
import test from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { CallToolResultSchema } from "@modelcontextprotocol/sdk/types.js";
import { createBrokerServer } from "./server.js";
import { ChromeUpstream, type McpPeer } from "./upstream.js";

test("two downstream HTTP clients share one upstream peer", async (t) => {
  let connects = 0;
  const peer: McpPeer = {
    async listTools() {
      return [
        {
          name: "list_pages",
          description: "list browser pages",
          inputSchema: { type: "object", properties: {} },
        },
      ];
    },
    async callTool(name) {
      assert.equal(name, "list_pages");
      return {
        content: [{ type: "text", text: "## Pages\n1: ChatGPT (https://chatgpt.com/)" }],
        isError: false,
      };
    },
    async close() {},
  };
  const upstream = new ChromeUpstream(async () => {
    connects += 1;
    return peer;
  });
  const broker = await createBrokerServer({
    host: "127.0.0.1",
    port: 0,
    upstream,
  });
  t.after(async () => broker.close());

  const first = await connectClient("test-first", broker.mcpUrl);
  const second = await connectClient("test-second", broker.mcpUrl);
  t.after(async () => Promise.all([
    first.close().catch(() => undefined),
    second.close().catch(() => undefined),
  ]));

  const [firstTools, secondTools] = await Promise.all([
    first.listTools(),
    second.listTools(),
  ]);
  assert.equal(firstTools.tools[0]?.name, "list_pages");
  assert.equal(secondTools.tools[0]?.name, "list_pages");

  const [firstResult, secondResult] = await Promise.all([
    first.callTool({ name: "list_pages", arguments: {} }, CallToolResultSchema),
    second.callTool({ name: "list_pages", arguments: {} }, CallToolResultSchema),
  ]);
  assert.equal(firstResult.isError, false);
  assert.equal(secondResult.isError, false);
  assert.equal(connects, 1);
});

test("health endpoint reports broker and upstream state", async (t) => {
  const upstream = new ChromeUpstream(async () => ({
    async listTools() { return []; },
    async callTool() { return { content: [], isError: false }; },
    async close() {},
  }));
  const broker = await createBrokerServer({ host: "127.0.0.1", port: 0, upstream });
  t.after(async () => broker.close());

  const before = await fetch(broker.healthUrl).then((response) => response.json());
  assert.deepEqual(before, {
    ok: true,
    upstream: "idle",
    transport: "idle",
    chrome: "unknown",
    consecutiveTimeouts: 0,
    lastSuccessfulToolCallAt: null,
    backends: {
      fastExtension: { chrome: "unknown", consecutiveTimeouts: 0, lastSuccessfulToolCallAt: null },
      legacyCdp: { chrome: "unknown", consecutiveTimeouts: 0, lastSuccessfulToolCallAt: null },
    },
  });

  const client = await connectClient("health-client", broker.mcpUrl);
  t.after(async () => client.close().catch(() => undefined));
  await client.listTools();
  await client.callTool({ name: "list_pages", arguments: {} }, CallToolResultSchema);

  const after = await fetch(broker.healthUrl).then((response) => response.json());
  assert.equal(after.ok, true);
  assert.equal(after.upstream, "connected");
  assert.equal(after.transport, "connected");
  assert.equal(after.chrome, "healthy");
  assert.equal(after.consecutiveTimeouts, 0);
  assert.equal(typeof after.lastSuccessfulToolCallAt, "string");
  assert.equal(after.backends.legacyCdp.chrome, "healthy");
  assert.equal(after.backends.fastExtension.chrome, "unknown");
});

async function connectClient(name: string, url: string): Promise<Client> {
  const client = new Client({ name, version: "0.1.0" });
  const transport = new StreamableHTTPClientTransport(new URL(url));
  await client.connect(transport);
  return client;
}
