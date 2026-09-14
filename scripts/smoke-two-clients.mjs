import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { CallToolResultSchema } from "@modelcontextprotocol/sdk/types.js";

const brokerUrl = process.env.CHROME_MCP_BROKER_URL ?? "http://127.0.0.1:8790/mcp";

const clients = await Promise.all([
  connect("smoke-client-a"),
  connect("smoke-client-b"),
]);

try {
  const results = await Promise.all(clients.map(async (client) => {
    const tools = await client.listTools();
    if (!tools.tools.some((tool) => tool.name === "list_pages")) {
      throw new Error("Broker did not expose Chrome tool 'list_pages'.");
    }
    const result = await client.callTool(
      { name: "list_pages", arguments: {} },
      CallToolResultSchema,
      { timeout: 20_000 },
    );
    if (result.isError) {
      throw new Error(`list_pages returned an MCP error: ${renderText(result.content)}`);
    }
    return renderText(result.content);
  }));

  console.log("CLIENT_A_OK");
  console.log(results[0]);
  console.log("CLIENT_B_OK");
  console.log(results[1]);
} finally {
  await Promise.all(clients.map((client) => client.close().catch(() => undefined)));
}

async function connect(name) {
  const client = new Client({ name, version: "0.1.0" });
  await client.connect(new StreamableHTTPClientTransport(new URL(brokerUrl)));
  return client;
}

function renderText(content) {
  if (!Array.isArray(content)) return JSON.stringify(content ?? null);
  return content
    .filter((item) => item && typeof item === "object" && item.type === "text")
    .map((item) => String(item.text ?? ""))
    .join("\n");
}
