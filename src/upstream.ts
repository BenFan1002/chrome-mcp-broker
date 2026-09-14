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
  private connectionState: "idle" | "connecting" | "connected" = "idle";

  constructor(private readonly connectPeer: McpConnector) {}

  get status(): "idle" | "connecting" | "connected" {
    return this.connectionState;
  }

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
    this.connectionState = "idle";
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
    this.connectionState = "connecting";
    const pending = this.connectPeer()
      .then((peer) => {
        if (this.connection === pending) this.connectionState = "connected";
        return peer;
      })
      .catch((error) => {
        if (this.connection === pending) {
          this.connection = undefined;
          this.connectionState = "idle";
        }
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
      if (this.connection === pending) {
        this.connection = undefined;
        this.connectionState = "idle";
      }
      throw error;
    }

    try {
      return await operation(peer);
    } catch (error) {
      if (isRequestTimeout(error)) throw error;
      if (this.connection === pending) {
        this.connection = undefined;
        this.connectionState = "idle";
      }
      await peer.close().catch(() => undefined);
      throw error;
    }
  }
}

function isRequestTimeout(error: unknown): boolean {
  return error instanceof Error
    && /MCP error\s+-32001:\s*Request timed out/i.test(error.message);
}
