#!/usr/bin/env node
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import {
  CallToolRequestSchema,
  CallToolResultSchema,
  ListToolsRequestSchema,
} from "@modelcontextprotocol/sdk/types.js";
import { VERSION } from "./version.js";

const brokerUrl = new URL(
  process.env.CHROME_MCP_BROKER_URL?.trim() || "http://127.0.0.1:8790/mcp",
);

const brokerClient = new Client({
  name: "chrome-mcp-proxy-stdio-upstream",
  version: VERSION,
});
await brokerClient.connect(new StreamableHTTPClientTransport(brokerUrl));

const proxyServer = new Server(
  { name: "chrome-mcp-proxy-stdio", version: VERSION },
  { capabilities: { tools: {} } },
);

proxyServer.setRequestHandler(ListToolsRequestSchema, async () => {
  const result = await brokerClient.listTools();
  return { tools: result.tools };
});

proxyServer.setRequestHandler(CallToolRequestSchema, async (request) => {
  return await brokerClient.callTool(
    {
      name: request.params.name,
      arguments: request.params.arguments ?? {},
    },
    CallToolResultSchema,
  );
});

await proxyServer.connect(new StdioServerTransport());

let shuttingDown = false;
async function shutdown(): Promise<void> {
  if (shuttingDown) return;
  shuttingDown = true;
  await Promise.allSettled([
    proxyServer.close(),
    brokerClient.close(),
  ]);
  process.exit(0);
}

process.on("SIGINT", () => void shutdown());
process.on("SIGTERM", () => void shutdown());
