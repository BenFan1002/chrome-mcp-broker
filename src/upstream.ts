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
  backendForTool?(name: string): "fast-extension" | "legacy-cdp" | undefined;
  close(): Promise<void>;
}

export type McpConnector = () => Promise<McpPeer>;

export interface ChromeUpstreamHealth {
  transport: "idle" | "connecting" | "connected";
  chrome: "unknown" | "healthy" | "degraded" | "unreachable";
  consecutiveTimeouts: number;
  lastSuccessfulToolCallAt: string | null;
  backends: {
    fastExtension: BackendHealthSnapshot;
    legacyCdp: BackendHealthSnapshot;
  };
}

export interface BackendHealthSnapshot {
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
  private readonly backendHealth = {
    "fast-extension": freshBackendHealth(),
    "legacy-cdp": freshBackendHealth(),
  };
  private nextRequestId = 1;
  private readonly inFlightReadTools = new Map<string, Promise<McpToolCallResult>>();

  constructor(
    private readonly connectPeer: McpConnector,
    private readonly options: ChromeUpstreamOptions = {},
  ) {}

  get status(): "idle" | "connecting" | "connected" {
    return this.connectionState;
  }

  get health(): ChromeUpstreamHealth {
    const fast = this.backendHealth["fast-extension"];
    const legacy = this.backendHealth["legacy-cdp"];
    return {
      transport: this.connectionState,
      chrome: worstChromeState(fast.chrome, legacy.chrome),
      consecutiveTimeouts: Math.max(fast.consecutiveTimeouts, legacy.consecutiveTimeouts),
      lastSuccessfulToolCallAt: latestIso(fast.lastSuccessfulToolCallAt, legacy.lastSuccessfulToolCallAt),
      backends: {
        fastExtension: { ...fast },
        legacyCdp: { ...legacy },
      },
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
    if (isSafeReadOnlyTool(name)) {
      const key = `${name}:${stableJson(args)}`;
      const existing = this.inFlightReadTools.get(key);
      if (existing) return await existing;
      const pending = this.callToolUncoalesced(name, args).finally(() => {
        if (this.inFlightReadTools.get(key) === pending) this.inFlightReadTools.delete(key);
      });
      this.inFlightReadTools.set(key, pending);
      return await pending;
    }
    return await this.callToolUncoalesced(name, args);
  }

  private async callToolUncoalesced(
    name: string,
    args: Record<string, unknown>,
  ): Promise<McpToolCallResult> {
    const backend = await this.resolveBackend(name);
    const requestId = this.nextRequestId++;
    const startedAt = this.options.clockMs?.() ?? Date.now();
    this.options.diagnosticLog?.({
      event: "tool-call-start",
      tool: name,
      requestId,
      backend,
    });
    const retrySafe = isSafeReadOnlyTool(name);
    try {
      const result = await this.withPeer(
        (peer) => peer.callTool(name, args),
        {
          retryTransportOnce: retrySafe,
          trackChrome: true,
          backend,
        },
      );
      this.options.diagnosticLog?.({
        event: "tool-call-success",
        tool: name,
        requestId,
        backend,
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
          backend,
          consecutiveTimeouts: backend ? this.backendHealth[backend].consecutiveTimeouts : this.health.consecutiveTimeouts,
        });
      } else {
        this.options.diagnosticLog?.({
          event: "tool-call-error",
          tool: name,
          requestId,
          backend,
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
      backend?: "fast-extension" | "legacy-cdp";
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
      if (behavior.trackChrome) this.markChromeSuccess(behavior.backend);
      return result;
    } catch (error) {
      if (isRequestTimeout(error)) {
        if (behavior.trackChrome) this.markChromeTimeout(behavior.backend);
        throw error;
      }
      // The peer answered (unknown tool, invalid arguments, ...), so it is alive. Replacing it would
      // open a new remote-debugging connection that Chrome must authorize again.
      if (isPeerErrorReply(error)) throw error;

      if (behavior.trackChrome) this.markChromeError(behavior.backend);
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

  private async resolveBackend(name: string): Promise<"fast-extension" | "legacy-cdp" | undefined> {
    try {
      const peer = await this.getPeer();
      let backend = peer.backendForTool?.(name);
      if (!backend && peer.backendForTool) {
        await peer.listTools();
        backend = peer.backendForTool(name);
      }
      return backend ?? "legacy-cdp";
    } catch {
      return undefined;
    }
  }

  private markChromeSuccess(backend: "fast-extension" | "legacy-cdp" | undefined): void {
    if (!backend) return;
    const health = this.backendHealth[backend];
    health.consecutiveTimeouts = 0;
    health.chrome = "healthy";
    health.lastSuccessfulToolCallAt = (this.options.now?.() ?? new Date()).toISOString();
  }

  private markChromeTimeout(backend: "fast-extension" | "legacy-cdp" | undefined): void {
    if (!backend) return;
    const health = this.backendHealth[backend];
    health.consecutiveTimeouts += 1;
    const threshold = this.options.timeoutUnreachableThreshold ?? 3;
    health.chrome = health.consecutiveTimeouts >= threshold ? "unreachable" : "degraded";
  }

  private markChromeError(backend: "fast-extension" | "legacy-cdp" | undefined): void {
    if (!backend) return;
    this.backendHealth[backend].chrome = "degraded";
  }

}

function freshBackendHealth(): BackendHealthSnapshot {
  return { chrome: "unknown", consecutiveTimeouts: 0, lastSuccessfulToolCallAt: null };
}

function worstChromeState(
  left: BackendHealthSnapshot["chrome"],
  right: BackendHealthSnapshot["chrome"],
): BackendHealthSnapshot["chrome"] {
  const rank = { unknown: 0, healthy: 1, degraded: 2, unreachable: 3 } as const;
  return rank[left] >= rank[right] ? left : right;
}

function latestIso(left: string | null, right: string | null): string | null {
  if (!left) return right;
  if (!right) return left;
  return Date.parse(left) >= Date.parse(right) ? left : right;
}

function stableJson(value: unknown): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map((item) => stableJson(item)).join(",")}]`;
  return `{${Object.entries(value as Record<string, unknown>)
    .sort(([left], [right]) => left.localeCompare(right))
    .map(([key, item]) => `${JSON.stringify(key)}:${stableJson(item)}`)
    .join(",")}}`;
}

function isRequestTimeout(error: unknown): boolean {
  return error instanceof Error
    && /MCP error\s+-32001:\s*Request timed out/i.test(error.message);
}

// A JSON-RPC error reply from the peer, as opposed to the SDK's own connection-closed (-32000) or
// request-timeout (-32001) errors.
function isPeerErrorReply(error: unknown): boolean {
  if (!(error instanceof Error)) return false;
  const match = error.message.match(/MCP error\s+(-?\d+):/i);
  return Boolean(match) && !["-32000", "-32001"].includes(match![1]);
}

function isSafeReadOnlyTool(name: string): boolean {
  return name === "list_pages";
}
