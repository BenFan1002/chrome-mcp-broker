import assert from "node:assert/strict";
import test from "node:test";
import {
  defaultChromeConnectorConfig,
  resolveChromeConnectorConfig,
} from "./chrome-connector.js";

test("fallback connector pins chrome-devtools-mcp 1.12.0", () => {
  assert.deepEqual(defaultChromeConnectorConfig({}, () => false, "node"), {
    command: "npx",
    args: [
      "-y",
      "chrome-devtools-mcp@1.12.0",
      "--autoConnect",
      "--channel=stable",
      "--categoryExtensions",
      "--no-usage-statistics",
    ],
  });
});

test("default connector prefers the installed local chrome MCP binary", () => {
  assert.deepEqual(
    defaultChromeConnectorConfig(
      { LOCALAPPDATA: "C:\\Users\\me\\AppData\\Local" },
      () => true,
      "C:\\node\\node.exe",
    ),
    {
      command: "C:\\node\\node.exe",
      args: [
        "C:\\Users\\me\\AppData\\Local\\mcp-servers\\node_modules\\chrome-devtools-mcp\\build\\src\\bin\\chrome-devtools-mcp.js",
        "--autoConnect",
        "--channel=stable",
        "--categoryExtensions",
        "--no-usage-statistics",
      ],
    },
  );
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

test("connector can enable chrome-devtools-mcp debug logging", () => {
  const config = resolveChromeConnectorConfig({
    LOCALAPPDATA: "C:\\Users\\me\\AppData\\Local",
    CHROME_MCP_LOG_FILE: "C:\\logs\\chrome-devtools-mcp.log",
  });

  assert.deepEqual(config.args.slice(-2), [
    "--logFile",
    "C:\\logs\\chrome-devtools-mcp.log",
  ]);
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
