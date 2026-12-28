import assert from "node:assert/strict";
import test from "node:test";
import type { McpPeer, McpToolCallResult } from "../mcp-peer.js";
import { TabRouter } from "./tab-router.js";

const OPTIONS = { extensionName: "Agent Tab Controller", idleMinutes: 10 };

function textResult(text: string): McpToolCallResult {
  return { content: [{ type: "text", text }] };
}

function nativePeer(
  calls: string[],
  options: {
    extensionEnabled?: boolean;
    serviceWorkers?: string[];
    workerAppearsAfterListCalls?: number;
    pages?: string[];
    agentTabCount?: number;
    grouped?: { tabId: number; groupId: number } | { reason: string };
    newPageError?: boolean;
    ownedPageIds?: number[];
    undiscoverable?: boolean;
    changeExistingTitleAfterCreate?: boolean;
    bindFailure?: boolean;
    abortRefused?: boolean;
  } = {},
): McpPeer {
  let createdUrl: string | undefined;
  let listCalls = 0;
  return {
    async listTools() {
      return [
        "list_pages",
        "new_page",
        "select_page",
        "close_page",
        "evaluate_script",
        "list_extensions",
        "click",
      ].map((name) => ({
        name,
        description: `native:${name}`,
        inputSchema: { type: "object", properties: {} },
      }));
    },
    async callTool(name, args) {
      calls.push(`${name}:${JSON.stringify(args)}`);
      if (name === "list_extensions") {
        return textResult(
          options.extensionEnabled === false
            ? '## Extensions\nid=controller "Agent Tab Controller" v0.10.11 Disabled'
            : '## Extensions\nid=controller "Agent Tab Controller" v0.10.11 Enabled',
        );
      }
      if (name === "list_pages") {
        listCalls++;
        const workers =
          listCalls <= (options.workerAppearsAfterListCalls ?? 0)
            ? []
            : (options.serviceWorkers ?? ["sw-9"]);
        const pageLines = (options.pages ?? ["1: Existing (https://example.com/)"]).map((line) =>
          createdUrl && options.changeExistingTitleAfterCreate
            ? line.replace("2: https://chatgpt.com/", "2: ChatGPT (https://chatgpt.com/") +
              (line.startsWith("2: https://chatgpt.com/") ? ")" : "")
            : line,
        );
        return textResult(
          [
            "## Pages",
            ...pageLines,
            ...(createdUrl && !options.undiscoverable
              ? ["42: Leased tab (" + createdUrl + ")"]
              : []),
            "## Extension Service Workers",
            ...workers.map((id) => `${id}: chrome-extension://controller/background.js`),
          ].join("\n"),
        );
      }
      if (name === "evaluate_script") {
        const source = String(args.function ?? "");
        const action = /api\["(create|bind|touch|release|abort)"\]/.exec(source)?.[1];
        const json = (value: unknown) =>
          textResult(
            "Script ran on page and returned:\n```json\n" + JSON.stringify(value) + "\n```",
          );
        if (action === "create") {
          if (options.agentTabCount === 3)
            return json({ ok: false, reason: "Agent tab limit reached (3/3)." });
          if (options.grouped && "reason" in options.grouped) {
            return json({ ok: false, reason: options.grouped.reason });
          }
          const match = /"url":"([^"]+)"/.exec(source);
          createdUrl = match?.[1] ?? "https://example.com/new";
          return json({ ok: true, tabId: 12, groupId: 4, expiresAt: Date.now() + 600000 });
        }
        if (action === "bind")
          return json(
            options.bindFailure ? { ok: false, reason: "Lease no longer exists" } : { ok: true },
          );
        if (action === "abort")
          return json(
            options.abortRefused
              ? { closed: false, reason: "Tab was adopted by the user" }
              : { closed: true },
          );
        if (action === "touch") {
          const pageId = Number(/"pageId":(\d+)/.exec(source)?.[1]);
          return json({ owned: options.ownedPageIds?.includes(pageId) ?? pageId === 42 });
        }
        if (action === "release") return json({ released: true });
        throw new Error(`unexpected controller script: ${source}`);
      }
      if (name === "new_page") {
        return options.newPageError
          ? { isError: true, content: [{ type: "text", text: "native failed" }] }
          : textResult("Native page 42 opened");
      }
      return textResult(`native:${name}`);
    },
    async close() {},
  };
}

test("tools pass through with the tab rules added to their descriptions", async () => {
  const calls: string[] = [];
  const router = new TabRouter(nativePeer(calls), OPTIONS);
  const tools = await router.listTools();
  assert.deepEqual(
    tools.map((tool) => tool.name),
    [
      "list_pages",
      "new_page",
      "select_page",
      "close_page",
      "evaluate_script",
      "list_extensions",
      "click",
    ],
  );
  assert.match(tools.find((tool) => tool.name === "new_page")?.description ?? "", /leased/i);
  assert.match(
    tools.find((tool) => tool.name === "select_page")?.description ?? "",
    /already open/i,
  );
  const newPageSchema = tools.find((tool) => tool.name === "new_page")?.inputSchema as
    | {
        properties?: Record<string, unknown>;
      }
    | undefined;
  assert.ok(
    newPageSchema?.properties?.tabOwnership,
    "new_page must expose explicit user/agent ownership",
  );
  await router.callTool("click", { pageId: 1 });
  assert.ok(calls.some((call) => call.startsWith("click:")));
});

test("user-owned new_page bypasses agent grouping and strips broker-only ownership before native CDP", async () => {
  const calls: string[] = [];
  const router = new TabRouter(nativePeer(calls, { extensionEnabled: false }), OPTIONS);

  const result = await router.callTool("new_page", {
    url: "https://chatgpt.com/",
    tabOwnership: "user",
    background: false,
  });

  assert.equal(result.isError, undefined);
  assert.deepEqual(
    calls.map((call) => call.slice(0, call.indexOf(":"))),
    ["new_page"],
  );
  assert.equal(
    calls[0]?.includes("tabOwnership"),
    false,
    "broker-only ownership must not leak upstream",
  );
  assert.ok(calls[0]?.includes('"url":"https://chatgpt.com/"'));
});

test("user-owned tabs may use isolatedContext because no agent grouping is attempted", async () => {
  const calls: string[] = [];
  const router = new TabRouter(nativePeer(calls), OPTIONS);
  const result = await router.callTool("new_page", {
    url: "https://example.com/user",
    tabOwnership: "user",
    isolatedContext: "user-clean-room",
  });
  assert.equal(result.isError, undefined);
  assert.equal(calls.length, 1);
  assert.ok(calls[0]?.includes('"isolatedContext":"user-clean-room"'));
});

test("new_page switches to an already-open concrete ChatGPT conversation instead of recreating it", async () => {
  const calls: string[] = [];
  const router = new TabRouter(
    nativePeer(calls, {
      pages: [
        "1: Other (https://chatgpt.com/c/11111111-1111-1111-1111-111111111111)",
        "7: Target (https://chatgpt.com/c/aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee?src=history_search)",
      ],
    }),
    OPTIONS,
  );

  const result = await router.callTool("new_page", {
    url: "https://chatgpt.com/c/aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee",
  });

  assert.equal(result.isError, undefined);
  assert.deepEqual(
    calls.map((call) => call.slice(0, call.indexOf(":"))),
    ["list_pages", "select_page", "list_pages"],
  );
  assert.ok(calls[1]?.includes('"pageId":7'));
  assert.ok(calls[1]?.includes('"bringToFront":false'), "agent must not steal browser focus");
  assert.equal(
    calls.some((call) => call.startsWith("new_page:")),
    false,
  );
  assert.equal(
    calls.some((call) => call.startsWith("close_page:")),
    false,
  );
  assert.match((result.content.at(-1) as { text?: string })?.text ?? "", /already open as page 7/);
});

test("new_page recognizes a bare-URL list_pages entry as an existing conversation", async () => {
  const calls: string[] = [];
  const router = new TabRouter(
    nativePeer(calls, {
      pages: ["2: https://chatgpt.com/c/aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee"],
    }),
    OPTIONS,
  );
  await router.callTool("new_page", {
    url: "https://chatgpt.com/c/aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee",
  });
  assert.ok(calls.some((call) => call.startsWith("select_page:") && call.includes('"pageId":2')));
  assert.equal(
    calls.some((call) => call.includes('api[\\"create\\"]')),
    false,
  );
});

test("a renamed existing page is never mistaken for a new agent tab", async () => {
  const calls: string[] = [];
  const router = new TabRouter(
    nativePeer(calls, {
      pages: [
        "1: Existing (https://example.com/)",
        "2: https://chatgpt.com/c/aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee",
      ],
      changeExistingTitleAfterCreate: true,
      undiscoverable: true,
    }),
    OPTIONS,
  );
  const result = await router.callTool("new_page", { url: "https://example.com/new-page" });
  assert.equal(result.isError, true);
  assert.match(
    (result.content.at(-1) as { text?: string })?.text ?? "",
    /no page with a matching URL appeared/,
  );
  assert.equal(
    calls.some((call) => call.includes('api[\\"bind\\"]')),
    false,
  );
  assert.equal(
    calls.filter((call) => call.includes('api[\\"abort\\"]')).length,
    1,
    "a page that cannot be discovered must be rolled back",
  );
});

test("failed lease binding safely rolls back the new tab", async () => {
  const calls: string[] = [];
  const router = new TabRouter(nativePeer(calls, { bindFailure: true }), OPTIONS);
  const result = await router.callTool("new_page", { url: "https://example.com/rollback" });
  assert.equal(result.isError, true);
  assert.match((result.content[0] as { text?: string }).text ?? "", /closed again; you may retry/);
  assert.equal(calls.filter((call) => call.includes('api[\\"abort\\"]')).length, 1);
});

test("failed binding preserves a tab that was adopted by the user", async () => {
  const calls: string[] = [];
  const router = new TabRouter(
    nativePeer(calls, { bindFailure: true, abortRefused: true }),
    OPTIONS,
  );
  const result = await router.callTool("new_page", { url: "https://example.com/adopted" });
  assert.equal(result.isError, true);
  assert.match((result.content[0] as { text?: string }).text ?? "", /left open/);
  assert.match((result.content[0] as { text?: string }).text ?? "", /adopted by the user/);
});

test("ordinary pages never renew a lease after a broker/CDP restart", async () => {
  const calls: string[] = [];
  const router = new TabRouter(nativePeer(calls), OPTIONS);
  await router.callTool("click", { pageId: 42, uid: "button" });
  assert.deepEqual(
    calls.map((call) => call.split(":")[0]),
    ["click"],
  );
});

test("generic ChatGPT new-page URLs create a fresh leased tab without native new_page", async () => {
  const calls: string[] = [];
  const router = new TabRouter(
    nativePeer(calls, {
      pages: ["7: Existing root (https://chatgpt.com/)"],
    }),
    OPTIONS,
  );
  await router.callTool("new_page", { url: "https://chatgpt.com/" });
  assert.ok(calls.some((call) => call.includes('api[\\"create\\"]')));
  assert.equal(
    calls.some((call) => call.startsWith("new_page:")),
    false,
  );
  assert.equal(
    calls.some((call) => call.startsWith("select_page:")),
    false,
  );
});

test("agent new_page creates and binds a collapsed leased tab through Controller", async () => {
  const calls: string[] = [];
  const router = new TabRouter(nativePeer(calls), OPTIONS);
  const result = await router.callTool("new_page", {
    url: "https://example.com/new",
    background: true,
  });
  assert.equal(result.isError, undefined);
  assert.deepEqual(
    calls.map((call) => call.slice(0, call.indexOf(":"))),
    [
      "list_extensions",
      "list_pages",
      "list_pages",
      "evaluate_script",
      "list_pages",
      "evaluate_script",
    ],
  );
  assert.ok(
    calls
      .filter((call) => call.startsWith("evaluate_script:"))
      .every((call) => call.includes('"waitForStableDom":false')),
    "service-worker evaluation must not wait for a DOM that does not exist",
  );
  assert.match((result.content.at(-1) as { text?: string })?.text ?? "", /tab group 4/);
  assert.match((result.content.at(-1) as { text?: string })?.text ?? "", /agent page 42/);
  assert.equal(
    calls.some((call) => call.startsWith("new_page:")),
    false,
  );
});

test("agent-owned new_page enforces the three-tab cap before creating anything", async () => {
  const calls: string[] = [];
  const router = new TabRouter(nativePeer(calls, { agentTabCount: 3 }), OPTIONS);
  const result = await router.callTool("new_page", { url: "https://example.com/fourth" });
  assert.equal(result.isError, true);
  assert.match(
    (result.content[0] as { text?: string })?.text ?? "",
    /Agent tab limit reached \(3\/3\)/,
  );
  assert.equal(
    calls.some((call) => call.startsWith("new_page:")),
    false,
  );
});

test("user-owned new_page bypasses the agent cap even when three agent tabs already exist", async () => {
  const calls: string[] = [];
  const router = new TabRouter(
    nativePeer(calls, { agentTabCount: 3, extensionEnabled: false }),
    OPTIONS,
  );
  const result = await router.callTool("new_page", {
    url: "https://example.com/user-over-cap",
    tabOwnership: "user",
  });
  assert.equal(result.isError, undefined);
  assert.deepEqual(
    calls.map((call) => call.slice(0, call.indexOf(":"))),
    ["new_page"],
  );
});

test("agent new_page falls back to an unleased native background page when Controller is not enabled", async () => {
  const calls: string[] = [];
  const router = new TabRouter(nativePeer(calls, { extensionEnabled: false }), OPTIONS);
  const result = await router.callTool("new_page", { url: "https://example.com/new" });
  assert.equal(result.isError, undefined);
  assert.match(
    JSON.stringify(result.content),
    /is not enabled.*not leased, grouped or closed automatically/,
  );
  assert.equal(calls.filter((call) => call.startsWith("list_pages:")).length, 0);
  assert.deepEqual(
    calls.filter((call) => call.startsWith("new_page:")),
    ['new_page:{"url":"https://example.com/new","background":true}'],
  );
  assert.equal(
    calls.some((call) => call.startsWith("evaluate_script:")),
    false,
  );
});

test("agent new_page waits for an enabled Controller whose service worker is briefly absent", async () => {
  const calls: string[] = [];
  const router = new TabRouter(nativePeer(calls, { workerAppearsAfterListCalls: 2 }), OPTIONS);
  const result = await router.callTool("new_page", { url: "https://example.com/new" });
  assert.equal(result.isError, undefined);
  assert.match(JSON.stringify(result.content), /Opened agent page 42/);
  assert.equal(
    calls.some((call) => call.startsWith("new_page:")),
    false,
  );
});

test("agent new_page falls back when an enabled Controller's service worker never appears", async () => {
  const calls: string[] = [];
  const router = new TabRouter(nativePeer(calls, { serviceWorkers: [] }), OPTIONS);
  const result = await router.callTool("new_page", {
    url: "https://example.com/new",
    tabOwnership: "agent",
  });
  assert.equal(result.isError, undefined);
  assert.match(JSON.stringify(result.content), /enabled but its service worker is unavailable/);
  assert.equal(calls.filter((call) => call.startsWith("list_pages:")).length, 4);
  assert.deepEqual(
    calls.filter((call) => call.startsWith("new_page:")),
    ['new_page:{"url":"https://example.com/new","background":true}'],
  );
  assert.equal(
    calls.some((call) => call.startsWith("evaluate_script:")),
    false,
  );
});

test("isolatedContext is rejected because it cannot be mapped to an ordinary grouped tab", async () => {
  const calls: string[] = [];
  const router = new TabRouter(nativePeer(calls), OPTIONS);
  const result = await router.callTool("new_page", {
    url: "https://example.com/new",
    isolatedContext: "clean-room",
  });
  assert.equal(result.isError, true);
  assert.match(
    (result.content[0] as { text?: string })?.text ?? "",
    /isolated context cannot be leased/,
  );
  assert.deepEqual(calls, []);
});

test("agent creation fails closed if grouping is unavailable", async () => {
  const calls: string[] = [];
  const router = new TabRouter(
    nativePeer(calls, { grouped: { reason: "ambiguous new tab" } }),
    OPTIONS,
  );
  const result = await router.callTool("new_page", { url: "https://example.com/new" });
  assert.equal(result.isError, true);
  assert.match((result.content[0] as { text?: string })?.text ?? "", /ambiguous new tab/);
  assert.equal(
    calls.some((call) => call.startsWith("new_page:")),
    false,
  );
});

test("native new_page errors are returned for user-owned tabs", async () => {
  const calls: string[] = [];
  const router = new TabRouter(nativePeer(calls, { newPageError: true }), OPTIONS);
  const result = await router.callTool("new_page", {
    url: "https://example.com/new",
    tabOwnership: "user",
  });
  assert.equal(result.isError, true);
  assert.equal(calls.filter((call) => call.startsWith("evaluate_script:")).length, 0);
});

test("select_page cannot foreground an agent-leased page and operations renew its lease", async () => {
  const calls: string[] = [];
  const router = new TabRouter(nativePeer(calls), OPTIONS);
  const opened = await router.callTool("new_page", {
    url: "https://example.com/new",
    background: false,
  });
  assert.equal(opened.isError, undefined);
  calls.length = 0;
  await router.callTool("select_page", { pageId: 42, bringToFront: true });
  const select = calls.find((call) => call.startsWith("select_page:"));
  assert.ok(select?.includes('"bringToFront":false'), "leased page must not steal focus");
  assert.equal(calls.filter((call) => call.includes('api[\\"touch\\"]')).length, 2);
  calls.length = 0;
  await router.callTool("click", { pageId: 42, uid: "button" });
  assert.equal(calls.filter((call) => call.includes('api[\\"touch\\"]')).length, 2);
});

test("user-owned select_page keeps caller-provided foreground behavior", async () => {
  const calls: string[] = [];
  const router = new TabRouter(nativePeer(calls), OPTIONS);
  await router.callTool("select_page", { pageId: 17, bringToFront: true });
  assert.ok(
    calls.some((call) => call.startsWith("select_page:") && call.includes('"bringToFront":true')),
  );
});

test("the idle time is set by the broker, not by the caller", async () => {
  const calls: string[] = [];
  const router = new TabRouter(nativePeer(calls), { ...OPTIONS, idleMinutes: 20 });
  await router.callTool("new_page", { url: "https://example.com/leased" });
  assert.ok(calls.some((call) => call.includes("1200000")));
});

test("closing a leased page releases its lease", async () => {
  const calls: string[] = [];
  const router = new TabRouter(nativePeer(calls), OPTIONS);
  await router.callTool("new_page", { url: "https://example.com/new" });
  await router.callTool("close_page", { pageId: 42 });
  assert.equal(calls.filter((call) => call.includes('api[\\"release\\"]')).length, 1);
  calls.length = 0;
  await router.callTool("click", { pageId: 42 });
  assert.deepEqual(
    calls.map((call) => call.split(":")[0]),
    ["click"],
  );
});

test("a lost connection while opening a tab reaches the caller as an error, not as a tool result", async () => {
  const peer = nativePeer([]);
  const callTool = peer.callTool.bind(peer);
  peer.callTool = async (name, args) => {
    if (String(args.function ?? "").includes('api["bind"]'))
      throw new Error("MCP error -32000: Connection closed");
    return await callTool(name, args);
  };
  const router = new TabRouter(peer, OPTIONS);
  await assert.rejects(
    router.callTool("new_page", { url: "https://example.com/new" }),
    /Connection closed/,
  );
});
