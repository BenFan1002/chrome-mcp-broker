import assert from "node:assert/strict";
import test from "node:test";
import { loadConfig } from "./config.js";

test("an empty environment gives a local-only broker", () => {
  const { host, port, agentTabs, exitWithParent, logFile } = loadConfig({});
  assert.deepEqual(
    { host, port, agentTabs, exitWithParent, logFile },
    {
      host: "127.0.0.1",
      port: 8790,
      agentTabs: { extensionName: "Agent Tab Controller", idleMinutes: 10 },
      exitWithParent: false,
      logFile: undefined,
    },
  );
});

test("numbers out of range fail at startup and name the variable", () => {
  for (const port of ["0", "70000", "80.5", "http"]) {
    assert.throws(() => loadConfig({ CHROME_MCP_BROKER_PORT: port }), /CHROME_MCP_BROKER_PORT/);
  }
  assert.throws(
    () => loadConfig({ CHROME_MCP_AGENT_TAB_IDLE_MINUTES: "121" }),
    /CHROME_MCP_AGENT_TAB_IDLE_MINUTES must be an integer from 1 to 120/,
  );
});
