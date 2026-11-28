#!/usr/bin/env node
import { connectChromeDevtoolsMcp, resolveChromeConnectorConfig } from "./chrome-connector.js";
import { BrowserBackendRouter } from "./browser-backend-router.js";
import { createBoundedDiagnosticLogger } from "./diagnostic-log.js";
import { createParentMonitor } from "./parent-monitor.js";
import { createBrokerServer } from "./server.js";
import { ChromeUpstream } from "./upstream.js";

const host = process.env.CHROME_MCP_BROKER_HOST?.trim() || "127.0.0.1";
const port = parsePort(process.env.CHROME_MCP_BROKER_PORT);
const connectorConfig = resolveChromeConnectorConfig();
const diagnosticLogFile = process.env.CHROME_MCP_BROKER_LOG_FILE?.trim();
const diagnosticLog = diagnosticLogFile
  ? createBoundedDiagnosticLogger(diagnosticLogFile, {
      maxBytes: 16 * 1024 * 1024,
      backups: 2,
    })
  : undefined;
const upstream = new ChromeUpstream(
  async () => new BrowserBackendRouter({
    legacy: () => connectChromeDevtoolsMcp(connectorConfig),
    controllerExtensionName: process.env.CHROME_MCP_GROUP_EXTENSION_NAME?.trim() || "ChatGPT Controller",
    agentTabIdleMinutes: parseIdleMinutes(process.env.CHROME_MCP_AGENT_TAB_IDLE_MINUTES),
  }),
  {
    ...(diagnosticLog
      ? {
          diagnosticLog: (entry) => {
            diagnosticLog(JSON.stringify({ at: new Date().toISOString(), ...entry }));
          },
        }
      : {}),
  },
);
const broker = await createBrokerServer({ host, port, upstream });

console.log(`chrome-mcp-broker listening on ${broker.mcpUrl}`);

const parentMonitor = process.env.CHROME_MCP_EXIT_WITH_PARENT === "1"
  ? createParentMonitor({
      parentPid: process.ppid,
      onParentGone: () => shutdown("launcher-exited"),
    })
  : undefined;

let shuttingDown = false;
async function shutdown(signal: string): Promise<void> {
  if (shuttingDown) return;
  shuttingDown = true;
  parentMonitor?.stop();
  console.log(`chrome-mcp-broker shutting down (${signal})`);
  await broker.close().catch((error) => {
    console.error(error instanceof Error ? error.stack ?? error.message : String(error));
  });
  diagnosticLog?.close();
  process.exit(0);
}

process.on("SIGINT", () => void shutdown("SIGINT"));
process.on("SIGTERM", () => void shutdown("SIGTERM"));

function parsePort(raw: string | undefined): number {
  if (!raw) return 8790;
  const parsed = Number(raw);
  if (!Number.isInteger(parsed) || parsed < 1 || parsed > 65535) {
    throw new Error(`Invalid CHROME_MCP_BROKER_PORT '${raw}'.`);
  }
  return parsed;
}

function parseIdleMinutes(raw: string | undefined): number {
  if (!raw) return 10;
  const value = Number(raw);
  if (!Number.isInteger(value) || value < 1 || value > 120) {
    throw new Error("CHROME_MCP_AGENT_TAB_IDLE_MINUTES must be an integer from 1 to 120.");
  }
  return value;
}
