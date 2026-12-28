#!/usr/bin/env node
import { connectChromeDevtools } from "./chrome-devtools.js";
import { loadConfig } from "./config.js";
import { createBoundedDiagnosticLogger } from "./diagnostic-log.js";
import { createParentMonitor } from "./parent-monitor.js";
import { createBrokerServer } from "./server.js";
import { TabRouter } from "./tabs/tab-router.js";
import { ChromeUpstream } from "./upstream.js";

const LOG_LIMITS = { maxBytes: 16 * 1024 * 1024, backups: 2 };

const config = loadConfig();
const log = config.logFile ? createBoundedDiagnosticLogger(config.logFile, LOG_LIMITS) : undefined;

const upstream = new ChromeUpstream(
  async () => new TabRouter(await connectChromeDevtools(config.chrome), config.agentTabs),
  { diagnosticLog: (entry) => log?.(JSON.stringify({ at: new Date().toISOString(), ...entry })) },
);
const broker = await createBrokerServer({ host: config.host, port: config.port, upstream });
console.log(`chrome-mcp-broker listening on ${broker.mcpUrl}`);

const parentMonitor = config.exitWithParent
  ? createParentMonitor({
      parentPid: process.ppid,
      onParentGone: () => shutdown("launcher exited"),
    })
  : undefined;

let shuttingDown = false;
async function shutdown(reason: string): Promise<void> {
  if (shuttingDown) return;
  shuttingDown = true;
  console.log(`chrome-mcp-broker shutting down (${reason})`);
  parentMonitor?.stop();
  await broker.close().catch(console.error);
  log?.close();
  process.exit(0);
}

process.on("SIGINT", () => void shutdown("SIGINT"));
process.on("SIGTERM", () => void shutdown("SIGTERM"));
