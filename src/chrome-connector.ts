import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { CallToolResultSchema } from "@modelcontextprotocol/sdk/types.js";
import { existsSync } from "node:fs";
import { join } from "node:path";
import type {
  McpPeer,
  McpToolCallResult,
  McpToolDefinition,
} from "./mcp-peer.js";

export interface ChromeConnectorConfig {
  command: string;
  args: string[];
  cwd?: string;
}

export function defaultChromeConnectorConfig(
  env: NodeJS.ProcessEnv = process.env,
  fileExists: (path: string) => boolean = existsSync,
  nodeExecutable: string = process.execPath,
): ChromeConnectorConfig {
  const localAppData = env.LOCALAPPDATA?.trim();
  if (localAppData) {
    const localEntry = join(
      localAppData,
      "mcp-servers",
      "node_modules",
      "chrome-devtools-mcp",
      "build",
      "src",
      "bin",
      "chrome-devtools-mcp.js",
    );
    if (fileExists(localEntry)) {
      return {
        command: nodeExecutable,
        args: [
          localEntry,
          "--autoConnect",
          "--channel=stable",
          "--categoryExtensions",
          "--no-usage-statistics",
        ],
      };
    }
  }
  return {
    command: "npx",
    args: [
      "-y",
      "chrome-devtools-mcp@1.12.0",
      "--autoConnect",
      "--channel=stable",
      "--categoryExtensions",
      "--no-usage-statistics",
    ],
  };
}

export function resolveChromeConnectorConfig(
  env: NodeJS.ProcessEnv = process.env,
): ChromeConnectorConfig {
  const defaults = defaultChromeConnectorConfig(env);
  const command = env.CHROME_MCP_COMMAND?.trim() || defaults.command;
  const baseArgs = env.CHROME_MCP_ARGS_JSON === undefined
    ? defaults.args
    : parseArgs(env.CHROME_MCP_ARGS_JSON);
  const logFile = env.CHROME_MCP_LOG_FILE?.trim();
  const args = logFile
    ? [...baseArgs, "--logFile", logFile]
    : baseArgs;
  const cwd = env.CHROME_MCP_CWD?.trim();
  return {
    command,
    args,
    ...(cwd ? { cwd } : {}),
  };
}

export async function connectChromeDevtoolsMcp(
  config: ChromeConnectorConfig,
): Promise<McpPeer> {
  const client = new Client({ name: "chrome-mcp-broker", version: "0.1.0" });
  const transport = new StdioClientTransport({
    command: config.command,
    args: config.args,
    ...(config.cwd ? { cwd: config.cwd } : {}),
  });

  try {
    await client.connect(transport);
  } catch (error) {
    await client.close().catch(() => undefined);
    throw error;
  }

  let closed = false;
  return {
    async listTools(): Promise<McpToolDefinition[]> {
      const tools: McpToolDefinition[] = [];
      let cursor: string | undefined;
      do {
        const page = await client.listTools(cursor ? { cursor } : undefined);
        tools.push(...page.tools as McpToolDefinition[]);
        cursor = page.nextCursor;
      } while (cursor);
      return tools;
    },
    async callTool(
      name: string,
      args: Record<string, unknown>,
    ): Promise<McpToolCallResult> {
      return await client.callTool(
        { name, arguments: args },
        CallToolResultSchema,
        name === "list_pages" ? { timeout: 15_000 } : undefined,
      ) as McpToolCallResult;
    },
    async close(): Promise<void> {
      if (closed) return;
      closed = true;
      await client.close();
    },
  };
}

function parseArgs(raw: string): string[] {
  let value: unknown;
  try {
    value = JSON.parse(raw);
  } catch (error) {
    throw new Error(
      `CHROME_MCP_ARGS_JSON must be valid JSON: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
  if (!Array.isArray(value) || !value.every((item) => typeof item === "string")) {
    throw new Error("CHROME_MCP_ARGS_JSON must be a JSON array of strings.");
  }
  return value;
}
