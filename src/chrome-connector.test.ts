import assert from "node:assert/strict";
import test from "node:test";
import {
  defaultChromeConnectorConfig,
  resolveChromeConnectorConfig,
} from "./chrome-connector.js";

test("default connector pins chrome-devtools-mcp 1.9.0", () => {
  assert.deepEqual(defaultChromeConnectorConfig(), {
    command: "npx",
    args: [
      "-y",
      "chrome-devtools-mcp@1.9.0",
      "--autoConnect",
      "--channel=stable",
      "--no-usage-statistics",
    ],
  });
});

test("environment can replace the fixed startup command without MCP input", () => {
  const config = resolveChromeConnectorConfig({
    CHROME_MCP_COMMAND: "node",
    CHROME_MCP_ARGS_JSON: JSON.stringify([
      "C:/tools/chrome-devtools-mcp.js",
      "--autoConnect",
      "--channel=stable",
    ]),
    CHROME_MCP_CWD: "C:/tools",
  });

  assert.deepEqual(config, {
    command: "node",
    args: [
      "C:/tools/chrome-devtools-mcp.js",
      "--autoConnect",
      "--channel=stable",
    ],
    cwd: "C:/tools",
  });
});

test("invalid CHROME_MCP_ARGS_JSON fails fast", () => {
  assert.throws(
    () => resolveChromeConnectorConfig({ CHROME_MCP_ARGS_JSON: "not-json" }),
    /CHROME_MCP_ARGS_JSON/,
  );
  assert.throws(
    () => resolveChromeConnectorConfig({ CHROME_MCP_ARGS_JSON: '{"x":1}' }),
    /array of strings/i,
  );
});
