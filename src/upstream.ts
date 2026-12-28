import { ChromeHealth, type ChromeHealthSnapshot } from "./chrome-health.js";
import type { McpConnector, McpPeer, McpToolCallResult, McpToolDefinition } from "./mcp-peer.js";
import { classifyFailure } from "./peer-failure.js";

// Safe to share between callers and to repeat after a lost connection, because it changes nothing.
const READ_ONLY_TOOLS = new Set(["list_pages"]);

export interface ChromeUpstreamHealth extends ChromeHealthSnapshot {
  transport: "idle" | "connecting" | "connected";
}

export interface ChromeUpstreamOptions {
  now?: () => number;
  diagnosticLog?: (entry: Record<string, unknown>) => void;
}

/**
 * The single connection to Chrome that every client shares.
 *
 * It connects on first use and is replaced only once it is known to be dead. A new connection can make
 * Chrome ask the user to allow remote debugging again, so a slow or failing call never triggers one.
 */
export class ChromeUpstream {
  private connection: Promise<McpPeer> | undefined;
  private transport: ChromeUpstreamHealth["transport"] = "idle";
  private nextRequestId = 1;
  private readonly chrome = new ChromeHealth();
  private readonly sharedReads = new Map<string, Promise<McpToolCallResult>>();
  private readonly now: () => number;
  private readonly log: (entry: Record<string, unknown>) => void;

  constructor(
    private readonly connectPeer: McpConnector,
    options: ChromeUpstreamOptions = {},
  ) {
    this.now = options.now ?? Date.now;
    this.log = options.diagnosticLog ?? (() => undefined);
  }

  get health(): ChromeUpstreamHealth {
    return { transport: this.transport, ...this.chrome.snapshot() };
  }

  async listTools(): Promise<McpToolDefinition[]> {
    return await this.withPeer((peer) => peer.listTools(), { repeatable: true });
  }

  async callTool(name: string, args: Record<string, unknown>): Promise<McpToolCallResult> {
    if (!READ_ONLY_TOOLS.has(name)) return await this.trackedCall(name, args);

    const key = `${name}:${JSON.stringify(args)}`;
    let read = this.sharedReads.get(key);
    if (!read) {
      read = this.trackedCall(name, args).finally(() => this.sharedReads.delete(key));
      this.sharedReads.set(key, read);
    }
    return await read;
  }

  async close(): Promise<void> {
    const connection = this.connection;
    if (!connection) return;
    this.forget(connection);
    const peer = await connection.catch(() => undefined);
    await peer?.close().catch(() => undefined);
  }

  private async trackedCall(
    name: string,
    args: Record<string, unknown>,
  ): Promise<McpToolCallResult> {
    const call = { tool: name, requestId: this.nextRequestId++ };
    const startedAt = this.now();
    this.log({ event: "tool-call-start", ...call });
    try {
      const result = await this.withPeer((peer) => peer.callTool(name, args), {
        repeatable: READ_ONLY_TOOLS.has(name),
      });
      const finishedAt = this.now();
      this.chrome.recordSuccess(new Date(finishedAt));
      this.log({ event: "tool-call-success", ...call, elapsedMs: finishedAt - startedAt });
      return result;
    } catch (error) {
      const failure = classifyFailure(error);
      this.chrome.recordFailure(failure);
      this.log({
        event: failure === "timeout" ? "tool-call-timeout" : "tool-call-error",
        ...call,
        elapsedMs: this.now() - startedAt,
        ...(failure === "timeout"
          ? { consecutiveTimeouts: this.chrome.snapshot().consecutiveTimeouts }
          : { error: error instanceof Error ? error.message : String(error) }),
      });
      throw error;
    }
  }

  /** Runs one request, replacing a dead peer. Only repeatable requests are tried again on the new one. */
  private async withPeer<T>(
    request: (peer: McpPeer) => Promise<T>,
    { repeatable }: { repeatable: boolean },
  ): Promise<T> {
    const connection = this.connect();
    const peer = await connection;
    try {
      return await request(peer);
    } catch (error) {
      if (classifyFailure(error) !== "disconnected") throw error;
      this.forget(connection);
      await peer.close().catch(() => undefined);
      if (!repeatable) throw error;
    }
    return await this.withPeer(request, { repeatable: false });
  }

  private connect(): Promise<McpPeer> {
    if (this.connection) return this.connection;
    const connection = this.connectPeer().then(
      (peer) => {
        if (this.connection === connection) this.transport = "connected";
        return peer;
      },
      (error) => {
        this.forget(connection);
        throw error;
      },
    );
    this.connection = connection;
    this.transport = "connecting";
    return connection;
  }

  // A later request may already have opened a new connection, which must stay.
  private forget(connection: Promise<McpPeer>): void {
    if (this.connection !== connection) return;
    this.connection = undefined;
    this.transport = "idle";
  }
}
