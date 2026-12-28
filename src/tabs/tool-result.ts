import type { McpToolCallResult } from "../mcp-peer.js";

export function textOf(result: McpToolCallResult): string {
  return result.content
    .map((part) => (part as { text?: unknown } | null)?.text)
    .filter((text) => typeof text === "string" && text !== "")
    .join("\n");
}

export function errorResult(message: string): McpToolCallResult {
  return { isError: true, content: [{ type: "text", text: message }] };
}

export function withNote(result: McpToolCallResult, note: string): McpToolCallResult {
  return { ...result, content: [...result.content, { type: "text", text: note }] };
}
