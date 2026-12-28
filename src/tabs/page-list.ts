import type { McpPeer } from "../mcp-peer.js";
import { textOf } from "./tool-result.js";

/** A tab as chrome-devtools-mcp numbers it. The number is unrelated to Chrome's own tab id. */
export interface Page {
  pageId: number;
  url: string;
}

export async function listPages(peer: McpPeer): Promise<Page[]> {
  return parsePages(textOf(await peer.callTool("list_pages", {})));
}

/** Reads lines such as `3: Title (https://example.com/) [selected]` or `3: https://example.com/`. */
export function parsePages(listing: string): Page[] {
  return listing.split(/\r?\n/).flatMap((line) => {
    const entry = /^\s*(\d+)\s*:\s*(.*?)(?:\s+\[selected\])?\s*$/.exec(line);
    if (!entry) return [];
    const [, pageId, label] = entry;
    const url = /\((https?:\/\/[^)]+)\)$/.exec(label!)?.[1] ?? /^https?:\/\/\S+$/.exec(label!)?.[0];
    return url ? [{ pageId: Number(pageId), url }] : [];
  });
}
