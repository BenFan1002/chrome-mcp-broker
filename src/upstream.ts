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
  timeoutRecycleThreshold?: number;
  timeoutRecycleCooldownMs?: number;
  cdpHealthProbe?: () => Promise<boolean>;
  now?: () => Date;
}

export class ChromeUpstream {
  private connection: Promise<McpPeer> | undefined;
  private connectionState: "idle" | "connecting" | "connected" = "idle";
  private consecutiveTimeouts = 0;
  private chromeState: "unknown" | "healthy" | "degraded" | "unreachable" = "unknown";
  private lastSuccessfulToolCallAt: string | null = null;
  private lastTimeoutRecycleAt = Number.NEGATIVE_INFINITY;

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
    const retrySafe = isSafeReadOnlyTool(name);
    return await this.withPeer(
      (peer) => peer.callTool(name, args),
      {
        retryTransportOnce: retrySafe,
        retryAfterTimeoutRecycleOnce: retrySafe,
        trackChrome: true,
      },
    );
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
      retryAfterTimeoutRecycleOnce?: boolean;
      trackChrome: boolean;
    },
    retriesRemaining = 1,
    afterTimeoutRecycle = false,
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
          this.chromeState = afterTimeoutRecycle ? "unreachable" : "degraded";
        }
        const threshold = this.options.timeoutRecycleThreshold ?? 3;
        const now = this.options.now?.() ?? new Date();
        const cooldownMs = this.options.timeoutRecycleCooldownMs ?? 300_000;
        const cooldownElapsed = now.getTime() - this.lastTimeoutRecycleAt >= cooldownMs;
        if (
          behavior.trackChrome
          && this.consecutiveTimeouts >= threshold
          && cooldownElapsed
        ) {
          const cdpHealthy = await this.probeCdpHealth();
          if (!cdpHealthy) {
            this.chromeState = "unreachable";
            throw error;
          }
          this.lastTimeoutRecycleAt = now.getTime();
          await this.evictPeer(pending, peer);
          this.consecutiveTimeouts = 0;
          if (behavior.retryAfterTimeoutRecycleOnce && retriesRemaining > 0) {
            return await this.withPeer(operation, behavior, retriesRemaining - 1, true);
          }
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

  private async probeCdpHealth(): Promise<boolean> {
    if (!this.options.cdpHealthProbe) return true;
    try {
      return await this.options.cdpHealthProbe();
    } catch {
      return false;
    }
  }
}

function isRequestTimeout(error: unknown): boolean {
  return error instanceof Error
    && /MCP error\s+-32001:\s*Request timed out/i.test(error.message);
}

function isSafeReadOnlyTool(name: string): boolean {
  return name === "list_pages";
}
