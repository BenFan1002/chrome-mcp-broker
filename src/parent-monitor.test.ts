import assert from "node:assert/strict";
import test from "node:test";
import { createParentMonitor } from "./parent-monitor.js";

test("parent monitor triggers shutdown once when launcher disappears", async () => {
  let alive = true;
  let shutdowns = 0;
  let tick: (() => void) | undefined;

  const monitor = createParentMonitor({
    parentPid: 1234,
    isProcessAlive: () => alive,
    onParentGone: async () => {
      shutdowns += 1;
    },
    schedule: (callback) => {
      tick = callback;
      return { unref() {} } as NodeJS.Timeout;
    },
    cancel: () => {},
  });

  assert.ok(tick);
  tick();
  await Promise.resolve();
  assert.equal(shutdowns, 0);

  alive = false;
  tick();
  await Promise.resolve();
  assert.equal(shutdowns, 1);

  tick();
  await Promise.resolve();
  assert.equal(shutdowns, 1);

  monitor.stop();
});
