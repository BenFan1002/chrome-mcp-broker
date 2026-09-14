import assert from "node:assert/strict";
import test from "node:test";
import { ChromeUpstream, type McpPeer } from "./upstream.js";

test("reuses one connected peer across multiple calls", async () => {
  let connects = 0;
  const calls: string[] = [];
  const peer: McpPeer = {
    async listTools() {
      calls.push("listTools");
      return [{ name: "list_pages", inputSchema: { type: "object" } }];
    },
    async callTool(name) {
      calls.push(name);
      return { content: [{ type: "text", text: "ok" }], isError: false };
    },
    async close() {},
  };
  const upstream = new ChromeUpstream(async () => {
    connects += 1;
    return peer;
  });

  await upstream.listTools();
  await upstream.callTool("list_pages", {});
  await upstream.callTool("evaluate_script", { pageId: 1 });

  assert.equal(connects, 1);
  assert.deepEqual(calls, ["listTools", "list_pages", "evaluate_script"]);
});

test("transport failure evicts the cached peer before the next call", async () => {
  let connects = 0;
  let firstClosed = 0;
  const first: McpPeer = {
    async listTools() {
      throw new Error("transport closed");
    },
    async callTool() {
      throw new Error("transport closed");
    },
    async close() {
      firstClosed += 1;
    },
  };
  const second: McpPeer = {
    async listTools() {
      return [{ name: "list_pages", inputSchema: { type: "object" } }];
    },
    async callTool() {
      return { content: [{ type: "text", text: "recovered" }], isError: false };
    },
    async close() {},
  };
  const upstream = new ChromeUpstream(async () => {
    connects += 1;
    return connects === 1 ? first : second;
  });

  await assert.rejects(() => upstream.listTools(), /transport closed/);
  assert.equal(firstClosed, 1);

  const tools = await upstream.listTools();
  assert.equal(connects, 2);
  assert.equal(tools[0]?.name, "list_pages");
});

test("concurrent first callers share the same pending connection", async () => {
  let connects = 0;
  let release!: (peer: McpPeer) => void;
  const pending = new Promise<McpPeer>((resolve) => {
    release = resolve;
  });
  const peer: McpPeer = {
    async listTools() {
      return [];
    },
    async callTool() {
      return { content: [], isError: false };
    },
    async close() {},
  };
  const upstream = new ChromeUpstream(async () => {
    connects += 1;
    return pending;
  });

  const first = upstream.listTools();
  const second = upstream.callTool("list_pages", {});
  release(peer);
  await Promise.all([first, second]);

  assert.equal(connects, 1);
});
