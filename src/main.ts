#!/usr/bin/env node
import { appendFileSync, mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { connectChromeDevtoolsMcp, resolveChromeConnectorConfig } from "./chrome-connector.js";
import { createParentMonitor } from "./parent-monitor.js";
import { createBrokerServer } from "./server.js";
import { ChromeUpstream } from "./upstream.js";

const host = process.env.CHROME_MCP_BROKER_HOST?.trim() || "127.0.0.1";
const port = parsePort(process.env.CHROME_MCP_BROKER_PORT);
const connectorConfig = resolveChromeConnectorConfig();
const diagnosticLogFile = process.env.CHROME_MCP_BROKER_LOG_FILE?.trim();
if (diagnosticLogFile) mkdirSync(dirname(diagnosticLogFile), { recursive: true });
const upstream = new ChromeUpstream(
  () => connectChromeDevtoolsMcp(connectorConfig),
  {
    ...(diagnosticLogFile
      ? {
          diagnosticLog: (entry) => {
            appendFileSync(
              diagnosticLogFile,
              `${JSON.stringify({ at: new Date().toISOString(), ...entry })}\n`,
              "utf8",
            );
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
