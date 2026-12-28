// Codes the MCP SDK raises on this side of the connection. Any other code came from the server.
const CONNECTION_CLOSED = -32000;
const REQUEST_TIMED_OUT = -32001;

/**
 * What a failed request says about the peer:
 * - `timeout`: it did not answer in time, but may still be working;
 * - `reply`: it answered with an error, so it is alive;
 * - `disconnected`: it is gone.
 */
export type PeerFailure = "timeout" | "reply" | "disconnected";

export function classifyFailure(error: unknown): PeerFailure {
  switch (mcpErrorCode(error)) {
    case REQUEST_TIMED_OUT:
      return "timeout";
    case CONNECTION_CLOSED:
    case undefined:
      return "disconnected";
    default:
      return "reply";
  }
}

function mcpErrorCode(error: unknown): number | undefined {
  const message = error instanceof Error ? error.message : "";
  const code = /MCP error\s+(-?\d+):/i.exec(message)?.[1];
  return code === undefined ? undefined : Number(code);
}
