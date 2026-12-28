export interface McpToolDefinition {
  name: string;
  description?: string;
  inputSchema: Record<string, unknown>;
  [key: string]: unknown;
}

export interface McpToolCallResult {
  content: unknown[];
  isError?: boolean;
  [key: string]: unknown;
}

/** What the broker needs from an MCP server: list its tools, call them, hang up. */
export interface McpPeer {
  listTools(): Promise<McpToolDefinition[]>;
  callTool(name: string, args: Record<string, unknown>): Promise<McpToolCallResult>;
  close(): Promise<void>;
}

export type McpConnector = () => Promise<McpPeer>;
