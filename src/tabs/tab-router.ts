import type { McpPeer, McpToolCallResult, McpToolDefinition } from "../mcp-peer.js";
import { AgentTabs, type AgentTabsOptions } from "./agent-tabs.js";
import { conversationId } from "./conversation.js";
import { listPages, type Page } from "./page-list.js";
import { TabError } from "./tab-controller.js";
import { describeTabRules } from "./tool-guidance.js";
import { errorResult, withNote } from "./tool-result.js";

// These read or change the set of open tabs, so they run one at a time.
const TAB_SET_TOOLS = new Set(["new_page", "close_page", "select_page", "list_pages"]);

/**
 * Lets agents share the user's browser without getting in the way. Tabs opened by agents stay in the
 * background and expire; everything else goes to chrome-devtools-mcp unchanged.
 */
export class TabRouter implements McpPeer {
  private readonly agentTabs: AgentTabs;
  private tools: McpToolDefinition[] | undefined;
  private lastTabChange: Promise<unknown> = Promise.resolve();

  constructor(
    private readonly peer: McpPeer,
    options: AgentTabsOptions,
  ) {
    this.agentTabs = new AgentTabs(peer, options);
  }

  async listTools(): Promise<McpToolDefinition[]> {
    this.tools ??= (await this.peer.listTools()).map(describeTabRules);
    return this.tools;
  }

  async callTool(name: string, args: Record<string, unknown>): Promise<McpToolCallResult> {
    const call = () => (name === "new_page" ? this.newPage(args) : this.forward(name, args));
    return await (TAB_SET_TOOLS.has(name) ? this.inTurn(call) : call());
  }

  async close(): Promise<void> {
    await this.peer.close();
  }

  private async inTurn<T>(change: () => Promise<T>): Promise<T> {
    const result = this.lastTabChange.then(change);
    this.lastTabChange = result.catch(() => undefined);
    return await result;
  }

  private async newPage(args: Record<string, unknown>): Promise<McpToolCallResult> {
    try {
      return await this.openPage(args);
    } catch (error) {
      if (error instanceof TabError) return errorResult(error.message);
      throw error;
    }
  }

  private async openPage(args: Record<string, unknown>): Promise<McpToolCallResult> {
    const { tabOwnership: owner = "agent", ...pageArgs } = args;
    if (owner !== "agent" && owner !== "user") {
      throw new TabError("tabOwnership must be 'agent' or 'user'.");
    }
    if (owner === "agent" && pageArgs.isolatedContext) {
      throw new TabError(
        "isolatedContext needs tabOwnership='user': a page in an isolated context cannot be leased.",
      );
    }
    const url = typeof pageArgs.url === "string" ? pageArgs.url.trim() : "";
    if (!URL.canParse(url)) throw new TabError("new_page needs a valid url.");

    const openAlready = await this.findConversation(url);
    if (openAlready) {
      return await this.switchTo(openAlready, owner === "user" && pageArgs.background !== true);
    }
    return owner === "user"
      ? await this.peer.callTool("new_page", pageArgs)
      : await this.agentTabs.open({ ...pageArgs, url });
  }

  // Agents tend to reopen a conversation just to get back to it, so an open one is reused.
  private async findConversation(url: string): Promise<Page | undefined> {
    const id = conversationId(url);
    if (!id) return undefined;
    return (await listPages(this.peer)).find((page) => conversationId(page.url) === id);
  }

  private async switchTo({ pageId }: Page, bringToFront: boolean): Promise<McpToolCallResult> {
    await this.peer.callTool("select_page", { pageId, bringToFront });
    return withNote(
      await this.peer.callTool("list_pages", {}),
      `This conversation was already open as page ${pageId}, so it was selected instead of opened twice.`,
    );
  }

  /** Forwards a call, renewing the page's lease before and after so that a long call cannot outlive it. */
  private async forward(name: string, args: Record<string, unknown>): Promise<McpToolCallResult> {
    const { pageId } = args;
    if (typeof pageId !== "number") return await this.peer.callTool(name, args);

    const leased = await this.agentTabs.renew(pageId);
    const staysInBackground = leased && name === "select_page";
    let closed = false;
    try {
      const result = await this.peer.callTool(
        name,
        staysInBackground ? { ...args, bringToFront: false } : args,
      );
      closed = name === "close_page" && !result.isError;
      return result;
    } finally {
      await (closed ? this.agentTabs.release(pageId) : this.agentTabs.renew(pageId));
    }
  }
}
