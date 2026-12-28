import type { McpToolDefinition } from "../mcp-peer.js";

const NEW_PAGE = [
  "Opens the page in a background tab, inside a collapsed tab group, without taking browser focus.",
  "The tab is leased: calls with its pageId keep it open, and it closes by itself after sitting idle.",
  "Only three leased tabs can exist at once.",
  "If the tab controller extension is unavailable, an ordinary background page opens instead and the result says so.",
  "Set tabOwnership='user' for a tab that a person will use; it has no group, limit or automatic closing.",
  "To switch to a page that is already open, call select_page instead.",
].join(" ");

const SELECT_PAGE =
  "Switches to a page that is already open. Prefer this to closing a page and opening it again.";

const TAB_OWNERSHIP = {
  type: "string",
  enum: ["agent", "user"],
  description: "Who the tab is for: 'agent' (default) opens a leased tab, 'user' an ordinary one.",
};

/** Adds the broker's tab rules to the tool descriptions, which is where agents read them. */
export function describeTabRules(tool: McpToolDefinition): McpToolDefinition {
  if (tool.name === "select_page") return prefixDescription(tool, SELECT_PAGE);
  if (tool.name !== "new_page") return tool;
  const properties = tool.inputSchema.properties as Record<string, unknown> | undefined;
  return {
    ...prefixDescription(tool, NEW_PAGE),
    inputSchema: {
      ...tool.inputSchema,
      properties: { ...properties, tabOwnership: TAB_OWNERSHIP },
    },
  };
}

function prefixDescription(tool: McpToolDefinition, guidance: string): McpToolDefinition {
  return { ...tool, description: [guidance, tool.description].filter(Boolean).join(" ") };
}
