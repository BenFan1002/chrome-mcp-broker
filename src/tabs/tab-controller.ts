import type { McpPeer } from "../mcp-peer.js";
import { textOf } from "./tool-result.js";

/** Why a tab could not be opened, worded for the agent that asked for it. */
export class TabError extends Error {}

/** A tab the extension opened for an agent and will close once its lease runs out. */
export interface LeasedTab {
  tabId: number;
  groupId: number;
  expiresAt: number;
}

export interface ControllerLookup {
  enabled: boolean;
  controller?: TabController;
}

/**
 * Talks to the companion extension in `extension/`, which owns the tab leases.
 *
 * chrome-devtools-mcp cannot group tabs or open one without focusing it, but it can evaluate code in an
 * extension's service worker. That reaches Chrome's tab API without a second debugging connection.
 */
export class TabController {
  constructor(
    private readonly peer: McpPeer,
    private readonly workerId: string,
  ) {}

  async create(url: string, idleMs: number): Promise<LeasedTab> {
    return (await this.call("create", { url, idleMs })) as unknown as LeasedTab;
  }

  async bind(tab: LeasedTab, pageId: number): Promise<void> {
    await this.call("bind", { tabId: tab.tabId, pageId });
  }

  /** Extends the lease. Returns false once the tab belongs to the user or is gone. */
  async touch(pageId: number): Promise<boolean> {
    return (await this.call("touch", { pageId })).owned === true;
  }

  async release(pageId: number): Promise<void> {
    await this.call("release", { pageId });
  }

  /** Closes a tab that never got a page id, unless the user has taken it over. */
  async abort(tab: LeasedTab, url: string): Promise<{ closed: boolean; reason?: string }> {
    const { tabId, groupId } = tab;
    const { closed, reason } = await this.call("abort", { tabId, groupId, url });
    return { closed: closed === true, ...(typeof reason === "string" ? { reason } : {}) };
  }

  private async call(
    action: "create" | "bind" | "touch" | "release" | "abort",
    args: Record<string, unknown>,
  ): Promise<Record<string, unknown>> {
    const result = await this.peer.callTool("evaluate_script", {
      serviceWorkerId: this.workerId,
      function: controllerScript(action, args),
      waitForStableDom: false,
    });
    if (result.isError) throw new TabError(textOf(result));
    const reply = parseReply(textOf(result));
    if (!reply) throw new TabError("The tab controller extension returned an unreadable reply.");
    if (reply.ok === false)
      throw new TabError(String(reply.reason ?? "The tab controller refused."));
    return reply;
  }
}

/** Finds the extension by name. It can be enabled without a controller while its worker restarts. */
export async function findTabController(
  peer: McpPeer,
  extensionName: string,
): Promise<ControllerLookup> {
  const extensions = textOf(await peer.callTool("list_extensions", {}));
  const extensionId = new RegExp(
    `^\\s*id=(\\S+)\\s+"${escapeRegExp(extensionName)}"\\s+v\\S+\\s+Enabled\\s*$`,
    "im",
  ).exec(extensions)?.[1];
  if (!extensionId) return { enabled: false };

  const pages = textOf(await peer.callTool("list_pages", {}));
  const workers = pages.matchAll(
    new RegExp(
      `^\\s*(sw-\\d+)\\s*:\\s*chrome-extension://${escapeRegExp(extensionId)}/\\S+\\s*$`,
      "gim",
    ),
  );
  // A reloaded extension can still list its old worker; the newest comes last.
  const workerId = [...workers].at(-1)?.[1];
  return workerId
    ? { enabled: true, controller: new TabController(peer, workerId) }
    : { enabled: true };
}

function controllerScript(action: string, args: Record<string, unknown>): string {
  return `async () => {
    const api = globalThis.__controllerAgentTabs;
    if (api?.version !== 1) {
      return { ok: false, reason: "The tab controller extension is outdated. Update and reload it." };
    }
    try {
      return await api[${JSON.stringify(action)}](${JSON.stringify(args)});
    } catch (error) {
      return { ok: false, reason: error instanceof Error ? error.message : String(error) };
    }
  }`;
}

// chrome-devtools-mcp returns script results as a fenced JSON block inside prose.
function parseReply(text: string): Record<string, unknown> | undefined {
  const json = /```(?:json)?\s*([\s\S]*?)\s*```/i.exec(text)?.[1];
  try {
    const reply: unknown = JSON.parse(json ?? text);
    return reply !== null && typeof reply === "object" && !Array.isArray(reply)
      ? (reply as Record<string, unknown>)
      : undefined;
  } catch {
    return undefined;
  }
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}
