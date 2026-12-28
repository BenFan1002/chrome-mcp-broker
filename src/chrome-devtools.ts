import { existsSync } from "node:fs";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { CallToolResultSchema } from "@modelcontextprotocol/sdk/types.js";
import type { McpPeer, McpToolCallResult, McpToolDefinition } from "./mcp-peer.js";
import { VERSION } from "./version.js";

// 1.12.0 stopped emulating focus on tabs no tool has touched, which used to break in-page fullscreen
// in the user's own tabs.
const PACKAGE = "chrome-devtools-mcp@1.12.0";
const FLAGS = [
  "--autoConnect",
  "--channel=stable",
  "--categoryExtensions",
  "--no-usage-statistics",
];

// Shorter than the 20 s many clients wait, so they see the timeout instead of giving up first.
const LIST_PAGES_TIMEOUT_MS = 15_000;

export interface ServerCommand {
  command: string;
  args: string[];
  cwd?: string;
}

/** Chooses how to start chrome-devtools-mcp: as configured, else a local install, else through npx. */
export function resolveServerCommand(
  env: NodeJS.ProcessEnv = process.env,
  fileExists: (path: string) => boolean = existsSync,
): ServerCommand {
  const fallback = defaultCommand(env, fileExists);
  const args = env.CHROME_MCP_ARGS_JSON ? parseArgs(env.CHROME_MCP_ARGS_JSON) : fallback.args;
  const logFile = env.CHROME_MCP_LOG_FILE?.trim();
  const cwd = env.CHROME_MCP_CWD?.trim();
  return {
    command: env.CHROME_MCP_COMMAND?.trim() || fallback.command,
    args: logFile ? [...args, "--logFile", logFile] : args,
    ...(cwd ? { cwd } : {}),
  };
}

export async function connectChromeDevtools(server: ServerCommand): Promise<McpPeer> {
  const client = new Client({ name: "chrome-mcp-broker", version: VERSION });
  try {
    await client.connect(new StdioClientTransport(server));
  } catch (error) {
    await client.close().catch(() => undefined);
    throw error;
  }

  return {
    async listTools() {
      const tools: McpToolDefinition[] = [];
      let cursor: string | undefined;
      do {
        const page = await client.listTools(cursor ? { cursor } : undefined);
        tools.push(...(page.tools as McpToolDefinition[]));
        cursor = page.nextCursor;
      } while (cursor);
      return tools;
    },
    async callTool(name, args) {
      const options = name === "list_pages" ? { timeout: LIST_PAGES_TIMEOUT_MS } : undefined;
      const call = { name, arguments: args };
      return (await client.callTool(call, CallToolResultSchema, options)) as McpToolCallResult;
    },
    async close() {
      await client.close();
    },
  };
}

function defaultCommand(
  env: NodeJS.ProcessEnv,
  fileExists: (path: string) => boolean,
): ServerCommand {
  const localAppData = env.LOCALAPPDATA?.trim();
  if (localAppData) {
    const modules = join(localAppData, "mcp-servers", "node_modules");
    const entry = join(modules, "chrome-devtools-mcp/build/src/bin/chrome-devtools-mcp.js");
    if (fileExists(entry)) return { command: process.execPath, args: [entry, ...FLAGS] };
  }
  return { command: "npx", args: ["-y", PACKAGE, ...FLAGS] };
}

function parseArgs(json: string): string[] {
  const problem = "CHROME_MCP_ARGS_JSON must be a JSON array of strings.";
  let args: unknown;
  try {
    args = JSON.parse(json);
  } catch (cause) {
    throw new Error(problem, { cause });
  }
  if (!Array.isArray(args) || !args.every((arg) => typeof arg === "string")) {
    throw new Error(problem);
  }
  return args;
}
