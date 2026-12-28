// Runs the built broker against a throwaway headless Chrome, with two clients sharing it.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createServer } from "node:http";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { resolveServerCommand } from "../dist/chrome-devtools.js";

const PORT = 8799;
const BROKER = `http://127.0.0.1:${PORT}`;
const root = fileURLToPath(new URL("..", import.meta.url));

const chrome = resolveServerCommand();
const chromeArgs = chrome.args.filter((arg) => !/^--(autoConnect|channel)/.test(arg));
const site = createServer((req, res) => res.end(`page ${req.url}`));
const broker = spawn(process.execPath, ["dist/main.js"], {
  cwd: root,
  stdio: ["ignore", "ignore", "inherit"],
  env: {
    ...process.env,
    CHROME_MCP_BROKER_PORT: String(PORT),
    CHROME_MCP_COMMAND: chrome.command,
    CHROME_MCP_ARGS_JSON: JSON.stringify([...chromeArgs, "--isolated", "--headless"]),
    CHROME_MCP_GROUP_EXTENSION_NAME: "Agent Tab Controller",
  },
});

const clients = [];
try {
  await new Promise((resolve) => site.listen(0, "127.0.0.1", resolve));
  const page = (path) => `http://127.0.0.1:${site.address().port}/${path}`;
  await until(async () => (await health()).ok);

  clients.push(await connect("first"), await connect("second"));
  const [first, second] = clients;

  await step("two clients list the same pages", async () => {
    const listings = await Promise.all([call(first, "list_pages"), call(second, "list_pages")]);
    assert.equal(listings[0].text, listings[1].text);
  });
  await step("without the extension, an agent page is ordinary", async () => {
    assert.match((await call(first, "new_page", { url: page("plain") })).text, /not leased/);
  });
  await step("with the extension, an agent page is leased", async () => {
    await call(first, "install_extension", {
      path: fileURLToPath(new URL("../extension", import.meta.url)),
    });
    await openLeased(first, page("one"));
  });
  await step("a fourth leased page is refused, and closing one makes room", async () => {
    const id = await openLeased(first, page("two"));
    await openLeased(second, page("three"));
    const refused = await call(second, "new_page", { url: page("four") });
    assert.equal(refused.isError, true);
    assert.match(refused.text, /limit reached \(3\/3\)/);
    await call(first, "close_page", { pageId: id });
    await openLeased(second, page("four"));
  });
  await step("the broker reports a healthy Chrome", async () => {
    assert.equal((await health()).chrome, "healthy");
  });
} finally {
  await Promise.allSettled(clients.map((client) => client.close()));
  broker.kill();
  site.close();
  site.closeAllConnections();
}

async function step(name, run) {
  await run();
  console.log(`ok - ${name}`);
}

async function connect(name) {
  const client = new Client({ name, version: "1.0.0" });
  await client.connect(
    new StdioClientTransport({
      command: process.execPath,
      args: ["dist/stdio-proxy.js"],
      cwd: root,
      env: { ...process.env, CHROME_MCP_BROKER_URL: `${BROKER}/mcp` },
    }),
  );
  return client;
}

async function call(client, name, args = {}) {
  const result = await client.callTool({ name, arguments: args });
  return { isError: result.isError, text: result.content.map(({ text }) => text ?? "").join("\n") };
}

async function openLeased(client, url) {
  const { text } = await call(client, "new_page", { url });
  const id = /Opened agent page (\d+)/.exec(text)?.[1];
  assert.ok(id, `expected a leased page, got: ${text}`);
  return Number(id);
}

async function health() {
  return await (await fetch(`${BROKER}/healthz`)).json();
}

async function until(condition) {
  for (let attempt = 0; attempt < 50; attempt++) {
    if (await condition().catch(() => false)) return;
    await new Promise((resolve) => setTimeout(resolve, 200));
  }
  throw new Error("The broker did not start.");
}
