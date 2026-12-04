import type {
  McpConnector,
  McpPeer,
  McpToolCallResult,
  McpToolDefinition,
} from "./upstream.js";

const CONTROLLER_EXTENSION_NAME = "ChatGPT Controller";
const MAX_AGENT_TABS = 3;
const DEFAULT_AGENT_IDLE_MINUTES = 10;

const TAB_LIFECYCLE_TOOLS = new Set([
  "new_page",
  "close_page",
  "select_page",
  "list_pages",
]);

export interface BrowserBackendRouterOptions {
  legacy: McpConnector;
  controllerExtensionName?: string;
  agentTabIdleMinutes?: number;
}

/**
 * A single-backend browser router.
 *
 * Agent new_page delegates to the Controller's Chrome API to create an
 * inactive, grouped and collapsed leased tab, then discovers its pageId from
 * the shared native chrome-devtools-mcp process. Ordinary browser tools still
 * use the native CDP process, with targeted page operations renewing leases.
 *
 * This keeps native chrome-devtools-mcp page ids authoritative and avoids the
 * Claude extension's debugger attachment or separate page-id domain.
 */
export class BrowserBackendRouter implements McpPeer {
  private peer: Promise<McpPeer> | undefined;
  private cachedTools: McpToolDefinition[] | undefined;
  private closed = false;
  private tabLifecycle: Promise<void> = Promise.resolve();
  private readonly controllerExtensionName: string;
  private readonly agentTabIdleMinutes: number;
  private agentWorkerId: string | undefined;
  // MCP page ids belong to one upstream process; never trust a persisted id
  // from an earlier broker/CDP process to identify the same Chrome tab.
  private readonly agentPageIds = new Set<number>();

  constructor(private readonly options: BrowserBackendRouterOptions) {
    this.controllerExtensionName = options.controllerExtensionName ?? CONTROLLER_EXTENSION_NAME;
    this.agentTabIdleMinutes = options.agentTabIdleMinutes ?? DEFAULT_AGENT_IDLE_MINUTES;
    if (!Number.isInteger(this.agentTabIdleMinutes) || this.agentTabIdleMinutes < 1 || this.agentTabIdleMinutes > 120) {
      throw new Error("agentTabIdleMinutes must be an integer from 1 to 120.");
    }
  }

  async listTools(): Promise<McpToolDefinition[]> {
    if (this.cachedTools) return this.cachedTools;
    const peer = await this.getPeer();
    const tools = (await peer.listTools()).map((tool) => {
      if (tool.name === "select_page") {
        return {
          ...annotateTool(tool, "Native Chrome DevTools MCP"),
          description:
            "[Native Chrome DevTools MCP] Switch to an already-open tab/page in place. "
            + "Prefer this over close_page + new_page whenever the target already exists; switching must not recreate tabs. "
            + (tool.description ?? ""),
        };
      }
      if (tool.name !== "new_page") return annotateTool(tool, "Native Chrome DevTools MCP");
      const inputSchema = {
        ...tool.inputSchema,
        properties: {
          ...((tool.inputSchema.properties as Record<string, unknown> | undefined) ?? {}),
          tabOwnership: {
            type: "string",
            enum: ["agent", "user"],
            description:
              "Ownership policy for the new tab. 'agent' (default) uses agent grouping/policy; "
              + `'user' creates a user-interactive tab that bypasses agent grouping, the ${MAX_AGENT_TABS}-tab agent cap, and cleanup policy.`,
          },
        },
      };
      return {
        ...annotateTool(tool, "Native Chrome DevTools MCP"),
        inputSchema,
        description:
          "[Native Chrome DevTools MCP + Controller tab leases] Agent-owned pages are opened inactive, "
          + "immediately grouped and collapsed without taking browser focus. "
          + "Each agent page has a sliding idle lease; operations on its pageId renew the lease. "
          + "Idle agent tabs are closed automatically by the Controller extension. "
          + "If the Controller is unavailable, an ordinary unleased background page is opened instead and the result says so. "
          + "Set tabOwnership='user' for a human-interactive tab (for example a rotator replacement); "
          + `user-owned tabs bypass agent grouping, the ${MAX_AGENT_TABS}-tab agent cap, and agent cleanup. `
          + "Do not use new_page merely to switch tabs: use select_page for an existing page. "
          + "If this is accidentally called for an already-open concrete ChatGPT conversation, the broker selects that existing page instead of opening a duplicate. "
          + "No Claude browser backend or persistent group anchor is used. "
          + (tool.description ?? ""),
      };
    });
    this.cachedTools = tools;
    return tools;
  }

  async callTool(name: string, args: Record<string, unknown>): Promise<McpToolCallResult> {
    const peer = await this.getPeer();
    if (name === "new_page") {
      return await this.runTabLifecycle(() => this.openPage(peer, args));
    }
    const pageId = typeof args.pageId === "number" && Number.isInteger(args.pageId)
      ? args.pageId : undefined;
    const operation = async () => {
      const agentOwned = pageId === undefined ? false : await this.renewAgentLease(peer, pageId);
      const forwarded = name === "select_page" && agentOwned
        ? { ...args, bringToFront: false } : args;
      let result: McpToolCallResult | undefined;
      try {
        result = await peer.callTool(name, forwarded);
        return result;
      } finally {
        if (pageId !== undefined) {
          if (name === "close_page" && result && !result.isError) {
            await this.releaseAgentLease(peer, pageId);
            this.agentPageIds.delete(pageId);
          }
          else {
            await this.renewAgentLease(peer, pageId);
          }
        }
      }
    };
    if (!TAB_LIFECYCLE_TOOLS.has(name)) return await operation();
    return await this.runTabLifecycle(operation);
  }

  backendForTool(_name: string): "legacy-cdp" {
    return "legacy-cdp";
  }

  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    const pending = this.peer;
    this.peer = undefined;
    if (!pending) return;
    try {
      const peer = await pending;
      await peer.close().catch(() => undefined);
    } catch {
      // A failed child connection has nothing durable to close.
    }
  }

  private getPeer(): Promise<McpPeer> {
    if (this.closed) throw new Error("Browser backend router is closed.");
    if (!this.peer) {
      const pending = this.options.legacy().catch((error) => {
        if (this.peer === pending) this.peer = undefined;
        throw error;
      });
      this.peer = pending;
    }
    return this.peer;
  }

  private async runTabLifecycle<T>(operation: () => Promise<T>): Promise<T> {
    const run = this.tabLifecycle.then(operation);
    this.tabLifecycle = run.then(() => undefined, () => undefined);
    return await run;
  }

  private async openPage(
    peer: McpPeer,
    args: Record<string, unknown>,
  ): Promise<McpToolCallResult> {
    const ownership = args.tabOwnership ?? "agent";
    if (ownership !== "agent" && ownership !== "user") {
      return policyError("new_page tabOwnership must be either 'agent' or 'user'.");
    }
    const upstreamArgs = { ...args };
    delete upstreamArgs.tabOwnership;

    if (ownership === "agent" && typeof args.isolatedContext === "string" && args.isolatedContext.trim()) {
      return policyError(
        "new_page isolatedContext is disabled by the tab-group policy: isolated browser-context pages "
        + "cannot be reliably matched to an ordinary Chrome tab for grouping.",
      );
    }
    const url = typeof args.url === "string" ? args.url.trim() : "";
    if (!url) return policyError("new_page requires a non-empty url.");

    const existingConversation = await findOpenConversationPage(peer, url);
    if (existingConversation) {
      const bringToFront = ownership === "user" && args.background !== true;
      await peer.callTool("select_page", {
        pageId: existingConversation.pageId,
        bringToFront,
      });
      return appendText(
        await peer.callTool("list_pages", {}),
        `Reused existing ChatGPT conversation page ${existingConversation.pageId}; switched in place with no tab close/open.`,
      );
    }

    if (ownership === "user") {
      const nativeResult = await peer.callTool("new_page", upstreamArgs);
      if (nativeResult.isError) return nativeResult;
      return appendText(
        nativeResult,
        "Opened user-interactive native CDP page; agent grouping, tab limits, and agent cleanup policy were bypassed.",
      );
    }

    let controller = await findControllerServiceWorkers(peer, this.controllerExtensionName);
    // A worker that is restarting (extension reload or update) is briefly
    // absent from list_pages even though the extension is enabled.
    for (let attempt = 0; controller.enabled && controller.workers.length === 0 && attempt < 3; attempt++) {
      await new Promise((resolve) => setTimeout(resolve, 500));
      controller = await findControllerServiceWorkers(peer, this.controllerExtensionName);
    }
    if (controller.workers.length === 0) {
      const nativeResult = await peer.callTool("new_page", { ...upstreamArgs, background: true });
      if (nativeResult.isError) return nativeResult;
      return appendText(
        nativeResult,
        `The '${this.controllerExtensionName}' extension `
          + (controller.enabled ? "is enabled but its service worker is unavailable" : "is not installed or not enabled")
          + ", so this is an ordinary native background page: it is not leased, grouped or auto-closed. "
          + "Close it with close_page when finished.",
      );
    }

    const workerId = controller.workers[0]!;
    this.agentWorkerId = workerId;
    const beforePages = parseNativePages(textContent(await peer.callTool("list_pages", {})));
    const created = await callControllerLeaseApi(peer, workerId, "create", {
      url,
      idleMs: this.agentTabIdleMinutes * 60_000,
    });
    if (created.ok !== true || typeof created.tabId !== "number") {
      return policyError(typeof created.reason === "string"
        ? created.reason
        : "Could not open a leased agent tab. Reload the updated Controller extension.");
    }

    // Native CDP page ids are not Chrome tab ids. Discover the new page
    // without selecting it or bringing Chrome to the foreground.
    const beforeIds = new Set(beforePages.map((page) => page.pageId));
    for (let attempt = 0; attempt < 12; attempt++) {
      if (attempt > 0) await new Promise((resolve) => setTimeout(resolve, 350));
      try {
        const nativePages = await peer.callTool("list_pages", {});
        const fresh = parseNativePages(textContent(nativePages))
          .filter((page) => !beforeIds.has(page.pageId));
        // Never bind by page-id novelty alone. A page that existed before
        // may have been reported as a bare URL or changed its title during
        // discovery. That must not become an agent-owned page.
        const expectedUrl = new URL(url).href;
        const exact = fresh.filter((page) => {
          try { return new URL(page.url).href === expectedUrl; }
          catch { return false; }
        });
        const matched = exact.length === 1 ? exact[0] : undefined;
        if (!matched) continue;
        const bound = await callControllerLeaseApi(peer, workerId, "bind", {
          tabId: created.tabId,
          pageId: matched.pageId,
        });
        if (bound.ok !== true) {
          const rollback = await this.abortUnboundAgentTab(peer, workerId, created, url);
          return policyError(
            "Agent tab could not bind to the native pageId"
              + (typeof bound.reason === "string" ? ": " + bound.reason : ".")
              + " " + rollback,
          );
        }
        this.agentPageIds.add(matched.pageId);
        return appendText(
          nativePages,
          "Created background agent pageId " + matched.pageId
            + " (Chrome tab " + created.tabId + ") in collapsed group " + created.groupId
            + "; idle lease " + this.agentTabIdleMinutes + " minutes; expires "
            + new Date(Number(created.expiresAt)).toISOString()
            + " if untouched. Browser focus was not requested.",
        );
      } catch {
        // Discovery can lag behind chrome.tabs.create; retry within bounds.
      }
    }
    const rollback = await this.abortUnboundAgentTab(peer, workerId, created, url);
    return policyError(
      "CDP did not discover a matching pageId for the newly created agent tab. " + rollback,
    );
  }

  private async abortUnboundAgentTab(
    peer: McpPeer,
    workerId: string,
    created: Record<string, unknown>,
    url: string,
  ): Promise<string> {
    try {
      const result = await callControllerLeaseApi(peer, workerId, "abort", {
        tabId: created.tabId,
        groupId: created.groupId,
        url,
      });
      if (result.closed === true)
        return "Unbound agent tab safely rolled back; you may retry new_page.";
      return "Tab was NOT deleted because ownership could not be verified"
        + (typeof result.reason === "string" ? " (" + result.reason + ")" : "")
        + "; inspect list_pages before retrying.";
    } catch {
      return "Rollback was unavailable; inspect list_pages before retrying.";
    }
  }

  private async renewAgentLease(peer: McpPeer, pageId: number): Promise<boolean> {
    if (!this.agentPageIds.has(pageId)) return false;
    try {
      const workerId = await this.controllerWorker(peer);
      if (!workerId) return false;
      const touched = await callControllerLeaseApi(peer, workerId, "touch", { pageId });
      if (touched.ok === false && typeof touched.reason === "string") this.agentWorkerId = undefined;
      else if (touched.owned === false) this.agentPageIds.delete(pageId);
      return touched.owned === true;
    } catch {
      this.agentWorkerId = undefined;
      // An extension reload must not break ordinary, non-leased CDP tools.
      return false;
    }
  }

  private async releaseAgentLease(peer: McpPeer, pageId: number): Promise<void> {
    try {
      const workerId = await this.controllerWorker(peer);
      if (workerId) {
        await callControllerLeaseApi(peer, workerId, "release", { pageId });
      }
    } catch {
      // close_page has already run; Controller onRemoved also drops leases.
    }
  }

  private async controllerWorker(peer: McpPeer): Promise<string | undefined> {
    if (this.agentWorkerId) return this.agentWorkerId;
    const { workers } = await findControllerServiceWorkers(peer, this.controllerExtensionName);
    this.agentWorkerId = workers[0];
    return this.agentWorkerId;
  }
}

type AgentTabAction = "create" | "bind" | "touch" | "release" | "abort";

async function callControllerLeaseApi(
  peer: McpPeer,
  serviceWorkerId: string,
  action: AgentTabAction,
  args: Record<string, unknown>,
): Promise<Record<string, unknown>> {
  const source =
    "async () => {"
    + "const api = globalThis.__controllerAgentTabs;"
    + "if (!api || api.version !== 1) return {ok:false,reason:'Controller agent-tab lifecycle unavailable; reload the updated extension.'};"
    + "try { return await api[" + JSON.stringify(action) + "](" + JSON.stringify(args) + "); }"
    + "catch(e) { return {ok:false,reason:e instanceof Error ? e.message : String(e)}; }"
    + "}";
  const result = await peer.callTool("evaluate_script", {
    serviceWorkerId,
    function: source,
    waitForStableDom: false,
  });
  if (result.isError) return { ok: false, reason: textContent(result) };
  const parsed = parseEvaluateResult(textContent(result));
  return parsed && typeof parsed === "object" && !Array.isArray(parsed)
    ? parsed as Record<string, unknown> : { ok: false, reason: "Invalid Controller lifecycle result" };
}

interface NativePage {
  pageId: number;
  url: string;
}

async function findOpenConversationPage(
  peer: McpPeer,
  targetUrl: string,
): Promise<NativePage | undefined> {
  const targetConversationId = chatGptConversationId(targetUrl);
  if (!targetConversationId) return undefined;
  const pages = parseNativePages(textContent(await peer.callTool("list_pages", {})));
  return pages.find((page) => chatGptConversationId(page.url) === targetConversationId);
}

function parseNativePages(text: string): NativePage[] {
  const pages: NativePage[] = [];
  for (const line of text.split(/\r?\n/)) {
    const match = /^\s*(\d+)\s*:\s*(.*?)(?:\s+\[selected\])?\s*$/.exec(line);
    if (!match) continue;
    const pageId = Number(match[1]);
    const label = match[2]?.trim() ?? "";
    const url = /\((https?:\/\/[^)]+)\)$/.exec(label)?.[1]
      ?? (/^https?:\/\/\S+$/.test(label) ? label : undefined);
    if (!Number.isInteger(pageId) || !url) continue;
    pages.push({ pageId, url });
  }
  return pages;
}

function chatGptConversationId(value: string): string | undefined {
  try {
    const url = new URL(value);
    if (url.protocol !== "https:") return undefined;
    if (url.hostname !== "chatgpt.com" && url.hostname !== "chat.openai.com") return undefined;
    const match = /(?:^|\/)c\/([^/?#]+)/i.exec(url.pathname);
    return match?.[1] || undefined;
  } catch {
    return undefined;
  }
}

async function findControllerServiceWorkers(
  peer: McpPeer,
  extensionName: string,
): Promise<{ enabled: boolean; workers: string[] }> {
  const extensions = textContent(await peer.callTool("list_extensions", {}));
  const escapedName = escapeRegex(extensionName);
  const extensionMatch = new RegExp(
    `^\\s*id=(\\S+)\\s+"${escapedName}"\\s+v\\S+\\s+Enabled\\s*$`,
    "im",
  ).exec(extensions);
  const extensionId = extensionMatch?.[1];
  if (!extensionId) return { enabled: false, workers: [] };

  const pages = textContent(await peer.callTool("list_pages", {}));
  const workerPattern = new RegExp(
    `^\\s*(sw-\\d+)\\s*:\\s*chrome-extension://${escapeRegex(extensionId)}/\\S+\\s*$`,
    "gim",
  );
  const workers = [...pages.matchAll(workerPattern)]
    .map((match) => match[1])
    .filter((value): value is string => Boolean(value))
    .reverse();
  return { enabled: true, workers };
}

function textContent(result: McpToolCallResult): string {
  return (result.content ?? [])
    .map((part) => {
      if (!part || typeof part !== "object") return "";
      const text = (part as Record<string, unknown>).text;
      return typeof text === "string" ? text : "";
    })
    .filter(Boolean)
    .join("\n");
}

function parseEvaluateResult(text: string): unknown {
  const fenced = /```(?:json)?\s*([\s\S]*?)\s*```/i.exec(text)?.[1]?.trim();
  const marker = /(?:^|\n)\s*(?:Script result|Result|Script ran on page and returned)\s*:?\s*/i.exec(text);
  const afterMarker = marker ? text.slice(marker.index + marker[0].length).trim() : undefined;
  for (const candidate of [fenced, afterMarker, text.trim()]) {
    if (!candidate) continue;
    try {
      return JSON.parse(candidate);
    } catch {
      // Try the next representation.
    }
  }
  return undefined;
}

function policyError(message: string): McpToolCallResult {
  return {
    isError: true,
    content: [{ type: "text", text: message }],
  };
}

function appendText(result: McpToolCallResult, ...messages: string[]): McpToolCallResult {
  return {
    ...result,
    content: [
      ...(result.content ?? []),
      ...messages.map((text) => ({ type: "text", text })),
    ],
  };
}

function annotateTool(tool: McpToolDefinition, prefix: string): McpToolDefinition {
  return {
    ...tool,
    description: tool.description ? `[${prefix}] ${tool.description}` : `[${prefix}]`,
  };
}

function escapeRegex(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}
