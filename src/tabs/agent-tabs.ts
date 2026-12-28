import { setTimeout as sleep } from "node:timers/promises";
import type { McpPeer, McpToolCallResult } from "../mcp-peer.js";
import { type Page, parsePages } from "./page-list.js";
import {
  type ControllerLookup,
  findTabController,
  type LeasedTab,
  type TabController,
  TabError,
} from "./tab-controller.js";
import { textOf, withNote } from "./tool-result.js";

const CONTROLLER_RETRIES = 3;
const CONTROLLER_RETRY_MS = 500;
const DISCOVERY_ATTEMPTS = 12;
const DISCOVERY_RETRY_MS = 350;

export interface AgentTabsOptions {
  extensionName: string;
  idleMinutes: number;
}

/** Tabs opened for agents: in the background, grouped, and closed after sitting idle. */
export class AgentTabs {
  private controller: TabController | undefined;
  // Page ids mean nothing after a reconnect, so they are kept here and never stored.
  private readonly leasedPages = new Set<number>();

  constructor(
    private readonly peer: McpPeer,
    private readonly options: AgentTabsOptions,
  ) {}

  /** Opens a leased tab, or an ordinary background tab when the extension is unavailable. */
  async open(args: { url: string } & Record<string, unknown>): Promise<McpToolCallResult> {
    const { enabled, controller } = await this.waitForController();
    if (!controller) return await this.openUnleased(args, enabled);
    this.controller = controller;

    const { url } = args;
    const { idleMinutes } = this.options;
    const before = parsePages(textOf(await this.peer.callTool("list_pages", {})));
    const tab = await controller.create(url, idleMinutes * 60_000);
    try {
      const { page, listing } = await this.discoverPage(url, before);
      await controller.bind(tab, page.pageId);
      this.leasedPages.add(page.pageId);
      return withNote(
        listing,
        `Opened agent page ${page.pageId} in the background, in tab group ${tab.groupId}. ` +
          `It closes after ${idleMinutes} idle minutes; calls with its pageId keep it open.`,
      );
    } catch (error) {
      const outcome = await rollBack(controller, tab, url);
      throw error instanceof TabError ? new TabError(`${error.message} ${outcome}`) : error;
    }
  }

  /** Extends the lease of an agent page. Returns false for a page that is not, or no longer, leased. */
  async renew(pageId: number): Promise<boolean> {
    if (!this.leasedPages.has(pageId)) return false;
    try {
      const controller = await this.currentController();
      if (!controller) return false;
      const owned = await controller.touch(pageId);
      if (!owned) this.leasedPages.delete(pageId);
      return owned;
    } catch {
      // The extension may be reloading. The page still works without a renewed lease.
      this.controller = undefined;
      return false;
    }
  }

  async release(pageId: number): Promise<void> {
    if (!this.leasedPages.delete(pageId)) return;
    try {
      await (await this.currentController())?.release(pageId);
    } catch {
      // The page is already closed, and the extension drops leases of closed tabs itself.
    }
  }

  private async openUnleased(
    args: Record<string, unknown>,
    enabled: boolean,
  ): Promise<McpToolCallResult> {
    const result = await this.peer.callTool("new_page", { ...args, background: true });
    if (result.isError) return result;
    const problem = enabled ? "is enabled but its service worker is unavailable" : "is not enabled";
    return withNote(
      result,
      `The "${this.options.extensionName}" extension ${problem}, so this is an ordinary background page: ` +
        "it is not leased, grouped or closed automatically. Close it with close_page when finished.",
    );
  }

  // A reloading extension is enabled for a moment before its worker is back.
  private async waitForController(): Promise<ControllerLookup> {
    let lookup = await findTabController(this.peer, this.options.extensionName);
    for (let retry = 0; retry < CONTROLLER_RETRIES; retry++) {
      if (lookup.controller || !lookup.enabled) break;
      await sleep(CONTROLLER_RETRY_MS);
      lookup = await findTabController(this.peer, this.options.extensionName);
    }
    return lookup;
  }

  private async currentController(): Promise<TabController | undefined> {
    this.controller ??= (await findTabController(this.peer, this.options.extensionName)).controller;
    return this.controller;
  }

  /**
   * Finds the DevTools page of a tab Chrome has just opened. A new page id is not proof enough, because
   * the user may open a tab at the same moment, so its URL has to match and only one page may qualify.
   */
  private async discoverPage(
    url: string,
    before: Page[],
  ): Promise<{ page: Page; listing: McpToolCallResult }> {
    const known = new Set(before.map((page) => page.pageId));
    const target = new URL(url).href;
    for (let attempt = 0; attempt < DISCOVERY_ATTEMPTS; attempt++) {
      if (attempt > 0) await sleep(DISCOVERY_RETRY_MS);
      try {
        const listing = await this.peer.callTool("list_pages", {});
        const [page, ...others] = parsePages(textOf(listing)).filter(
          ({ pageId, url }) =>
            !known.has(pageId) && URL.canParse(url) && new URL(url).href === target,
        );
        if (page && others.length === 0) return { page, listing };
      } catch {
        // Listing can fail while a page is still loading.
      }
    }
    throw new TabError("Chrome opened the tab, but no page with a matching URL appeared.");
  }
}

async function rollBack(controller: TabController, tab: LeasedTab, url: string): Promise<string> {
  try {
    const { closed, reason } = await controller.abort(tab, url);
    if (closed) return "The tab was closed again; you may retry new_page.";
    return `The tab was left open${reason ? ` (${reason})` : ""}; check list_pages before retrying.`;
  } catch {
    return "The tab could not be closed again; check list_pages before retrying.";
  }
}
