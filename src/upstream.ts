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

export interface ChromeUpstreamHealth {
  transport: "idle" | "connecting" | "connected";
  chrome: "unknown" | "healthy" | "degraded" | "unreachable";
  consecutiveTimeouts: number;
  lastSuccessfulToolCallAt: string | null;
}

export interface ChromeUpstreamOptions {
  timeoutUnreachableThreshold?: number;
  now?: () => Date;
  clockMs?: () => number;
  diagnosticLog?: (entry: Record<string, unknown>) => void;
}

export class ChromeUpstream {
  private connection: Promise<McpPeer> | undefined;
  private connectionState: "idle" | "connecting" | "connected" = "idle";
  private consecutiveTimeouts = 0;
  private chromeState: "unknown" | "healthy" | "degraded" | "unreachable" = "unknown";
  private lastSuccessfulToolCallAt: string | null = null;
  private nextRequestId = 1;

  constructor(
    private readonly connectPeer: McpConnector,
    private readonly options: ChromeUpstreamOptions = {},
  ) {}

  get status(): "idle" | "connecting" | "connected" {
    return this.connectionState;
  }

  get health(): ChromeUpstreamHealth {
    return {
      transport: this.connectionState,
      chrome: this.chromeState,
      consecutiveTimeouts: this.consecutiveTimeouts,
      lastSuccessfulToolCallAt: this.lastSuccessfulToolCallAt,
    };
  }

  async listTools(): Promise<McpToolDefinition[]> {
    return await this.withPeer(
      (peer) => peer.listTools(),
      { retryTransportOnce: true, trackChrome: false },
    );
  }

  async callTool(
    name: string,
    args: Record<string, unknown>,
  ): Promise<McpToolCallResult> {
    const requestId = this.nextRequestId++;
    const startedAt = this.options.clockMs?.() ?? Date.now();
    this.options.diagnosticLog?.({
      event: "tool-call-start",
      tool: name,
      requestId,
    });
    const retrySafe = isSafeReadOnlyTool(name);
    try {
      const result = await this.withPeer(
        (peer) => peer.callTool(name, args),
        {
          retryTransportOnce: retrySafe,
          trackChrome: true,
        },
      );
      this.options.diagnosticLog?.({
        event: "tool-call-success",
        tool: name,
        requestId,
        elapsedMs: (this.options.clockMs?.() ?? Date.now()) - startedAt,
      });
      return result;
    } catch (error) {
      const elapsedMs = (this.options.clockMs?.() ?? Date.now()) - startedAt;
      if (isRequestTimeout(error)) {
        this.options.diagnosticLog?.({
          event: "tool-call-timeout",
          tool: name,
          requestId,
          elapsedMs,
          consecutiveTimeouts: this.consecutiveTimeouts,
        });
      } else {
        this.options.diagnosticLog?.({
          event: "tool-call-error",
          tool: name,
          requestId,
          elapsedMs,
          error: error instanceof Error ? error.message : String(error),
        });
      }
      throw error;
    }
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

  private async withPeer<T>(
    operation: (peer: McpPeer) => Promise<T>,
    behavior: {
      retryTransportOnce: boolean;
      trackChrome: boolean;
    },
    retriesRemaining = 1,
  ): Promise<T> {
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
      const result = await operation(peer);
      if (behavior.trackChrome) this.markChromeSuccess();
      return result;
    } catch (error) {
      if (isRequestTimeout(error)) {
        if (behavior.trackChrome) {
          this.consecutiveTimeouts += 1;
          const threshold = this.options.timeoutUnreachableThreshold ?? 3;
          this.chromeState = this.consecutiveTimeouts >= threshold
            ? "unreachable"
            : "degraded";
        }
        throw error;
      }

      if (behavior.trackChrome) this.chromeState = "degraded";
      await this.evictPeer(pending, peer);
      if (behavior.retryTransportOnce && retriesRemaining > 0) {
        return await this.withPeer(operation, behavior, retriesRemaining - 1);
      }
      throw error;
    }
  }

  private async evictPeer(pending: Promise<McpPeer>, peer: McpPeer): Promise<void> {
    if (this.connection === pending) {
      this.connection = undefined;
      this.connectionState = "idle";
    }
    await peer.close().catch(() => undefined);
  }

  private markChromeSuccess(): void {
    this.consecutiveTimeouts = 0;
    this.chromeState = "healthy";
    this.lastSuccessfulToolCallAt = (this.options.now?.() ?? new Date()).toISOString();
  }

}

function isRequestTimeout(error: unknown): boolean {
  return error instanceof Error
    && /MCP error\s+-32001:\s*Request timed out/i.test(error.message);
}

function isSafeReadOnlyTool(name: string): boolean {
  return name === "list_pages";
}
