import assert from "node:assert/strict";
import test from "node:test";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { CallToolResultSchema } from "@modelcontextprotocol/sdk/types.js";
import { createBrokerServer } from "./server.js";
import type { McpPeer } from "./mcp-peer.js";
import { ChromeUpstream } from "./upstream.js";

test("stdio proxy forwards tools/list and tools/call to the broker", async (t) => {
  let upstreamConnects = 0;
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
    async callTool(name, args) {
      assert.equal(name, "list_pages");
      assert.deepEqual(args, {});
      return {
        content: [{ type: "text", text: "## Pages\n1: ChatGPT (https://chatgpt.com/)" }],
        isError: false,
      };
    },
    async close() {},
  };
  const upstream = new ChromeUpstream(async () => {
    upstreamConnects += 1;
    return peer;
  });
  const broker = await createBrokerServer({ host: "127.0.0.1", port: 0, upstream });
  t.after(async () => broker.close());

  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [
      join(process.cwd(), "node_modules", "tsx", "dist", "cli.mjs"),
      join(process.cwd(), "src", "stdio-proxy.ts"),
    ],
    cwd: process.cwd(),
    env: {
      ...definedEnvironment(),
      CHROME_MCP_BROKER_URL: broker.mcpUrl,
    },
    stderr: "pipe",
  });
  const client = new Client({ name: "stdio-proxy-test", version: "0.1.0" });
  t.after(async () => client.close().catch(() => undefined));
  await client.connect(transport);

  const tools = await client.listTools();
  assert.equal(tools.tools[0]?.name, "list_pages");

  const result = await client.callTool(
    { name: "list_pages", arguments: {} },
    CallToolResultSchema,
  );
  assert.equal(result.isError, false);
  const content = result.content as Array<{ type?: string; text?: string }>;
  assert.match(
    String(content[0]?.text),
    /ChatGPT/,
  );
  assert.equal(upstreamConnects, 1);
});

function definedEnvironment(): Record<string, string> {
  return Object.fromEntries(
    Object.entries(process.env).filter((entry): entry is [string, string] => entry[1] !== undefined),
  );
}
