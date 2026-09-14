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

export interface McpPeer {
  listTools(): Promise<McpToolDefinition[]>;
  callTool(name: string, args: Record<string, unknown>): Promise<McpToolCallResult>;
  close(): Promise<void>;
}

export type McpConnector = () => Promise<McpPeer>;

export class ChromeUpstream {
  private connection: Promise<McpPeer> | undefined;

  constructor(private readonly connectPeer: McpConnector) {}

  async listTools(): Promise<McpToolDefinition[]> {
    return await this.withPeer((peer) => peer.listTools());
  }

  async callTool(
    name: string,
    args: Record<string, unknown>,
  ): Promise<McpToolCallResult> {
    return await this.withPeer((peer) => peer.callTool(name, args));
  }

  async close(): Promise<void> {
    const pending = this.connection;
    this.connection = undefined;
    if (!pending) return;
    try {
      const peer = await pending;
      await peer.close().catch(() => undefined);
    } catch {
      // A failed connection has nothing durable left to close.
    }
  }

  private getPeer(): Promise<McpPeer> {
    if (this.connection) return this.connection;
    const pending = this.connectPeer().catch((error) => {
      if (this.connection === pending) this.connection = undefined;
      throw error;
    });
    this.connection = pending;
    return pending;
  }

  private async withPeer<T>(operation: (peer: McpPeer) => Promise<T>): Promise<T> {
    const pending = this.getPeer();
    let peer: McpPeer;
    try {
      peer = await pending;
    } catch (error) {
      if (this.connection === pending) this.connection = undefined;
      throw error;
    }

    try {
      return await operation(peer);
    } catch (error) {
      if (isRequestTimeout(error)) throw error;
      if (this.connection === pending) this.connection = undefined;
      await peer.close().catch(() => undefined);
      throw error;
    }
  }
}

function isRequestTimeout(error: unknown): boolean {
  return error instanceof Error
    && /MCP error\s+-32001:\s*Request timed out/i.test(error.message);
}
