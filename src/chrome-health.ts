import type { PeerFailure } from "./peer-failure.js";

const UNREACHABLE_AFTER_TIMEOUTS = 3;

export interface ChromeHealthSnapshot {
  chrome: "unknown" | "healthy" | "degraded" | "unreachable";
  consecutiveTimeouts: number;
  lastSuccessfulToolCallAt: string | null;
}

/** Judges Chrome by its tool calls: an open connection alone does not prove that Chrome responds. */
export class ChromeHealth {
  private state: ChromeHealthSnapshot = {
    chrome: "unknown",
    consecutiveTimeouts: 0,
    lastSuccessfulToolCallAt: null,
  };

  snapshot(): ChromeHealthSnapshot {
    return { ...this.state };
  }

  recordSuccess(at: Date): void {
    this.state = {
      chrome: "healthy",
      consecutiveTimeouts: 0,
      lastSuccessfulToolCallAt: at.toISOString(),
    };
  }

  recordFailure(failure: PeerFailure): void {
    if (failure === "disconnected") this.state.chrome = "degraded";
    if (failure !== "timeout") return;
    this.state.consecutiveTimeouts += 1;
    this.state.chrome =
      this.state.consecutiveTimeouts >= UNREACHABLE_AFTER_TIMEOUTS ? "unreachable" : "degraded";
  }
}
