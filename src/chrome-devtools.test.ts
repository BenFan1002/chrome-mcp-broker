import assert from "node:assert/strict";
import { join } from "node:path";
import test from "node:test";
import { resolveServerCommand } from "./chrome-devtools.js";

const FLAGS = [
  "--autoConnect",
  "--channel=stable",
  "--categoryExtensions",
  "--no-usage-statistics",
];

test("without a local install, npx runs the pinned version", () => {
  assert.deepEqual(
    resolveServerCommand({}, () => false),
    {
      command: "npx",
      args: ["-y", "chrome-devtools-mcp@1.12.0", ...FLAGS],
    },
  );
});

test("a local install is preferred to npx", () => {
  const server = resolveServerCommand({ LOCALAPPDATA: "/local" }, () => true);
  const modules = join("/local", "mcp-servers", "node_modules");
  assert.deepEqual(server, {
    command: process.execPath,
    args: [join(modules, "chrome-devtools-mcp/build/src/bin/chrome-devtools-mcp.js"), ...FLAGS],
  });
});

test("the environment can replace the whole command", () => {
  const server = resolveServerCommand({
    CHROME_MCP_COMMAND: "node",
    CHROME_MCP_ARGS_JSON: '["/tools/chrome-devtools-mcp.js", "--autoConnect"]',
    CHROME_MCP_CWD: "/tools",
  });
  assert.deepEqual(server, {
    command: "node",
    args: ["/tools/chrome-devtools-mcp.js", "--autoConnect"],
    cwd: "/tools",
  });
});

test("a protocol log is passed on to chrome-devtools-mcp", () => {
  const { args } = resolveServerCommand({ CHROME_MCP_LOG_FILE: "/logs/chrome.log" }, () => false);
  assert.deepEqual(args.slice(-2), ["--logFile", "/logs/chrome.log"]);
});

test("malformed arguments fail at startup", () => {
  for (const json of ["not-json", '{"x":1}', "[1]"]) {
    assert.throws(() => resolveServerCommand({ CHROME_MCP_ARGS_JSON: json }), /array of strings/);
  }
});
