import { resolveServerCommand, type ServerCommand } from "./chrome-devtools.js";
import type { AgentTabsOptions } from "./tabs/agent-tabs.js";

export interface BrokerConfig {
  host: string;
  port: number;
  chrome: ServerCommand;
  agentTabs: AgentTabsOptions;
  logFile: string | undefined;
  exitWithParent: boolean;
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): BrokerConfig {
  return {
    host: env.CHROME_MCP_BROKER_HOST?.trim() || "127.0.0.1",
    port: integer(env, "CHROME_MCP_BROKER_PORT", { fallback: 8790, min: 1, max: 65_535 }),
    chrome: resolveServerCommand(env),
    agentTabs: {
      extensionName: env.CHROME_MCP_GROUP_EXTENSION_NAME?.trim() || "Agent Tab Controller",
      idleMinutes: integer(env, "CHROME_MCP_AGENT_TAB_IDLE_MINUTES", {
        fallback: 10,
        min: 1,
        max: 120,
      }),
    },
    logFile: env.CHROME_MCP_BROKER_LOG_FILE?.trim() || undefined,
    exitWithParent: env.CHROME_MCP_EXIT_WITH_PARENT === "1",
  };
}

function integer(
  env: NodeJS.ProcessEnv,
  name: string,
  { fallback, min, max }: { fallback: number; min: number; max: number },
): number {
  const raw = env[name]?.trim();
  if (!raw) return fallback;
  const value = Number(raw);
  if (!Number.isInteger(value) || value < min || value > max) {
    throw new Error(`${name} must be an integer from ${min} to ${max}, not '${raw}'.`);
  }
  return value;
}
