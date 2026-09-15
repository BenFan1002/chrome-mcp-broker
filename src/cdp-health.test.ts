import assert from "node:assert/strict";
import test from "node:test";
import { probeChromeCdpHealth, type CdpSocketLike } from "./cdp-health.js";

test("raw CDP health probe sends Target.getTargets and accepts its response", async () => {
  let openedUrl = "";
  let sent = "";
  const probe = probeChromeCdpHealth({
    readActivePort: async () => "63020\n/devtools/browser/abc123\n",
    openSocket: (url) => {
      openedUrl = url;
      const socket = new FakeSocket();
      queueMicrotask(() => socket.emit("open", {}));
      socket.onSend = (payload) => {
        sent = payload;
        queueMicrotask(() => socket.emit("message", {
          data: JSON.stringify({ id: 1, result: { targetInfos: [] } }),
        }));
      };
      return socket;
    },
    timeoutMs: 100,
  });

  assert.equal(await probe(), true);
  assert.equal(openedUrl, "ws://127.0.0.1:63020/devtools/browser/abc123");
  assert.deepEqual(JSON.parse(sent), { id: 1, method: "Target.getTargets" });
});

test("raw CDP health probe returns false when the websocket cannot open", async () => {
  const probe = probeChromeCdpHealth({
    readActivePort: async () => "63020\n/devtools/browser/abc123\n",
    openSocket: () => {
      const socket = new FakeSocket();
      queueMicrotask(() => socket.emit("error", {}));
      return socket;
    },
    timeoutMs: 100,
  });

  assert.equal(await probe(), false);
});

test("raw CDP health probe closes a timed-out socket while its error handler is still attached", async () => {
  let closedWithoutErrorHandler = false;
  const probe = probeChromeCdpHealth({
    readActivePort: async () => "63020\n/devtools/browser/abc123\n",
    openSocket: () => {
      const socket = new FakeSocket();
      socket.close = () => {
        closedWithoutErrorHandler = (socket.listeners.get("error")?.size ?? 0) === 0;
      };
      return socket;
    },
    timeoutMs: 1,
  });

  assert.equal(await probe(), false);
  assert.equal(closedWithoutErrorHandler, false);
});

test("raw CDP health probe returns false for an invalid DevToolsActivePort", async () => {
  const probe = probeChromeCdpHealth({
    readActivePort: async () => "not-a-port\n/devtools/browser/abc123\n",
    openSocket: () => {
      throw new Error("must not open a socket");
    },
  });

  assert.equal(await probe(), false);
});

class FakeSocket implements CdpSocketLike {
  readonly listeners = new Map<string, Set<(event: unknown) => void>>();
  onSend?: (payload: string) => void;

  addEventListener(name: string, handler: (event: unknown) => void): void {
    const handlers = this.listeners.get(name) ?? new Set();
    handlers.add(handler);
    this.listeners.set(name, handlers);
  }

  removeEventListener(name: string, handler: (event: unknown) => void): void {
    this.listeners.get(name)?.delete(handler);
  }

  send(payload: string): void {
    this.onSend?.(payload);
  }

  close(): void {}

  emit(name: string, event: unknown): void {
    for (const handler of this.listeners.get(name) ?? []) handler(event);
  }
}
