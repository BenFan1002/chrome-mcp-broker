import { readFile } from "node:fs/promises";
import { join } from "node:path";
import WebSocket from "ws";

export interface CdpSocketLike {
  addEventListener(name: string, handler: (event: unknown) => void): void;
  removeEventListener(name: string, handler: (event: unknown) => void): void;
  send(payload: string): void;
  close(): void;
}

export interface ChromeCdpHealthProbeOptions {
  userDataDir?: string;
  timeoutMs?: number;
  readActivePort?: () => Promise<string>;
  openSocket?: (url: string) => CdpSocketLike;
}

export function probeChromeCdpHealth(
  options: ChromeCdpHealthProbeOptions = {},
): () => Promise<boolean> {
  const timeoutMs = options.timeoutMs ?? 2_500;
  const readActivePort = options.readActivePort ?? (async () => {
    const userDataDir = options.userDataDir ?? defaultChromeUserDataDir();
    if (!userDataDir) throw new Error("Chrome user data directory is unavailable.");
    return await readFile(join(userDataDir, "DevToolsActivePort"), "utf8");
  });
  const openSocket = options.openSocket ?? ((url) => new WebSocket(url, [], {
    headers: {
      "User-Agent": "Puppeteer chrome-mcp-broker-health",
    },
  }));

  return async () => {
    let socket: CdpSocketLike | undefined;
    let timer: NodeJS.Timeout | undefined;
    try {
      const endpoint = parseDevToolsActivePort(await readActivePort());
      if (!endpoint) return false;
      socket = openSocket(endpoint);

      return await new Promise<boolean>((resolve) => {
        let settled = false;
        const finish = (healthy: boolean) => {
          if (settled) return;
          settled = true;
          if (timer) clearTimeout(timer);
          cleanupDataListeners();
          try {
            socket?.close();
          } catch {
            cleanupFailureListeners();
          }
          resolve(healthy);
        };
        const onOpen = () => {
          try {
            socket?.send(JSON.stringify({ id: 1, method: "Target.getTargets" }));
          } catch {
            finish(false);
          }
        };
        const onMessage = (event: unknown) => {
          const data = eventData(event);
          if (data === undefined) return;
          try {
            const parsed = JSON.parse(data) as { id?: unknown; result?: unknown; error?: unknown };
            if (parsed.id !== 1) return;
            finish(parsed.error === undefined && parsed.result !== undefined);
          } catch {
            // Ignore unrelated or malformed browser events until timeout.
          }
        };
        const onFailure = () => {
          if (settled) {
            cleanupFailureListeners();
            return;
          }
          finish(false);
        };
        const cleanupDataListeners = () => {
          socket?.removeEventListener("open", onOpen);
          socket?.removeEventListener("message", onMessage);
        };
        const cleanupFailureListeners = () => {
          socket?.removeEventListener("error", onFailure);
          socket?.removeEventListener("close", onFailure);
        };

        socket?.addEventListener("open", onOpen);
        socket?.addEventListener("message", onMessage);
        socket?.addEventListener("error", onFailure);
        socket?.addEventListener("close", onFailure);
        timer = setTimeout(() => finish(false), timeoutMs);
        timer.unref?.();
      });
    } catch {
      if (timer) clearTimeout(timer);
      try { socket?.close(); } catch {}
      return false;
    }
  };
}

function parseDevToolsActivePort(raw: string): string | undefined {
  const [portLine, pathLine] = raw.split(/\r?\n/);
  const port = Number(portLine?.trim());
  const browserPath = pathLine?.trim();
  if (!Number.isInteger(port) || port < 1 || port > 65535) return undefined;
  if (!browserPath || !browserPath.startsWith("/devtools/browser/")) return undefined;
  return `ws://127.0.0.1:${port}${browserPath}`;
}

function eventData(event: unknown): string | undefined {
  if (!event || typeof event !== "object" || !("data" in event)) return undefined;
  const data = (event as { data?: unknown }).data;
  return typeof data === "string" ? data : undefined;
}

function defaultChromeUserDataDir(): string | undefined {
  const override = process.env.CHROME_USER_DATA_DIR?.trim();
  if (override) return override;
  const localAppData = process.env.LOCALAPPDATA?.trim();
  if (!localAppData) return undefined;
  return join(localAppData, "Google", "Chrome", "User Data");
}
