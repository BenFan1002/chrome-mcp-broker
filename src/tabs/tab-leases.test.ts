import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import vm from "node:vm";

type Tab = { id: number; windowId: number; groupId: number; active: boolean; url: string };
interface Harness {
  api: {
    create(args: { url: string; idleMs: number }): Promise<Record<string, unknown>>;
    bind(args: { tabId: number; pageId: number }): Promise<Record<string, unknown>>;
    abort(args: { tabId: number; groupId: number; url: string }): Promise<Record<string, unknown>>;
    touch(args: { pageId: number }): Promise<Record<string, unknown>>;
    sweep(): Promise<{ removed: number }>;
  };
  tabs: Map<number, Tab>;
  groups: Map<number, { title: string; collapsed: boolean }>;
  storage: Record<string, unknown>;
  advance(ms: number): void;
  alarm(): void;
  activate(tabId: number): void;
}

function harness(options: { canCollapse?: boolean; failGrouping?: boolean } = {}): Harness {
  let now = 100_000;
  let nextTab = 100;
  let nextGroup = 300;
  const tabs = new Map<number, Tab>();
  const groups = new Map<number, { title: string; collapsed: boolean }>();
  const storage: Record<string, unknown> = {};
  const alarmHandlers: Array<(alarm: { name: string }) => void> = [];
  const activatedHandlers: Array<(info: { tabId: number }) => void> = [];
  const removedHandlers: Array<(tabId: number) => void> = [];
  const chrome = {
    storage: {
      local: {
        get: async (key: string) => ({ [key]: structuredClone(storage[key]) }),
        set: async (record: Record<string, unknown>) => {
          for (const [key, value] of Object.entries(record)) storage[key] = structuredClone(value);
        },
      },
      session: {
        get: async (key: string) => ({ [key]: structuredClone(storage[key]) }),
        set: async (record: Record<string, unknown>) => {
          for (const [key, value] of Object.entries(record)) storage[key] = structuredClone(value);
        },
      },
    },
    windows: { getLastFocused: async () => ({ id: 7 }) },
    tabs: {
      create: async ({
        url,
        windowId,
        active,
      }: {
        url: string;
        windowId: number;
        active: boolean;
      }) => {
        const tab = { id: ++nextTab, windowId, active, url, groupId: -1 };
        tabs.set(tab.id, tab);
        return tab;
      },
      query: async ({ windowId }: { windowId: number }) =>
        [...tabs.values()].filter((t) => t.windowId === windowId),
      group: async ({ tabIds, groupId }: { tabIds: number[]; groupId?: number }) => {
        if (options.failGrouping) throw new Error("cannot group");
        const id = groupId ?? ++nextGroup;
        for (const tabId of tabIds) tabs.get(tabId)!.groupId = id;
        return id;
      },
      get: async (id: number) => {
        const tab = tabs.get(id);
        if (!tab) throw new Error("Tab not found");
        return { ...tab };
      },
      remove: async (id: number) => {
        if (!tabs.has(id)) throw new Error("Tab not found");
        tabs.delete(id);
        for (const handler of removedHandlers) handler(id);
      },
      onRemoved: {
        addListener: (listener: (tabId: number) => void) => removedHandlers.push(listener),
      },
      onUpdated: { addListener: () => {} },
      onActivated: {
        addListener: (listener: (info: { tabId: number }) => void) =>
          activatedHandlers.push(listener),
      },
    },
    ...(options.canCollapse === false
      ? {}
      : {
          tabGroups: {
            update: async (id: number, settings: { title: string; collapsed: boolean }) => {
              groups.set(id, settings);
            },
          },
        }),
    alarms: {
      create: () => {},
      onAlarm: {
        addListener: (listener: (alarm: { name: string }) => void) => alarmHandlers.push(listener),
      },
    },
  };
  class FakeDate extends Date {
    static override now() {
      return now;
    }
  }
  const context = vm.createContext({ chrome, Date: FakeDate, console, structuredClone });
  vm.runInContext(readFileSync(join(process.cwd(), "extension", "tab-leases.js"), "utf8"), context);
  const api = (context as unknown as { __controllerAgentTabs: Harness["api"] })
    .__controllerAgentTabs;
  return {
    api,
    tabs,
    groups,
    storage,
    advance: (ms) => {
      now += ms;
    },
    alarm: () => {
      for (const handler of alarmHandlers) handler({ name: "agent-tabs/sweep" });
    },
    activate: (tabId) => {
      const tab = tabs.get(tabId)!;
      tab.active = true;
      for (const handler of activatedHandlers) handler({ tabId });
    },
  };
}

test("leased tabs are created inactive, grouped and collapsed, and capped at three", async () => {
  const h = harness();
  for (let i = 0; i < 3; i++) {
    const result = await h.api.create({ url: "https://example.com/" + i, idleMs: 600_000 });
    assert.equal(result.ok, true);
    assert.equal(h.tabs.get(Number(result.tabId))?.active, false);
    assert.deepEqual(JSON.parse(JSON.stringify(h.groups.get(Number(result.groupId)))), {
      title: "Agent",
      collapsed: true,
    });
  }
  assert.equal(h.groups.size, 1, "reuse one collapsed group");
  const fourth = await h.api.create({ url: "https://example.com/fourth", idleMs: 600_000 });
  assert.match(String(fourth.reason), /3\/3/);
  assert.equal(h.tabs.size, 3);
});

test("page operations extend expiry; the alarm closes only idle leased pages", async () => {
  const h = harness();
  const result = await h.api.create({ url: "https://example.com/", idleMs: 600_000 });
  const tabId = Number(result.tabId);
  assert.equal((await h.api.bind({ tabId, pageId: 42 })).ok, true);
  h.advance(9 * 60_000);
  assert.equal((await h.api.touch({ pageId: 42 })).owned, true);
  h.advance(2 * 60_000);
  assert.equal((await h.api.sweep()).removed, 0, "original expiry must not close a renewed tab");
  h.advance(9 * 60_000);
  assert.equal((await h.api.sweep()).removed, 1);
  assert.equal(h.tabs.has(tabId), false);
});

test("user activation releases lease; the former agent tab is never auto-deleted", async () => {
  const h = harness();
  const result = await h.api.create({ url: "https://example.com/", idleMs: 600_000 });
  const tabId = Number(result.tabId);
  await h.api.bind({ tabId, pageId: 42 });
  h.activate(tabId);
  await new Promise((resolve) => setTimeout(resolve, 0));
  h.advance(15 * 60_000);
  assert.equal((await h.api.sweep()).removed, 0);
  assert.equal(h.tabs.has(tabId), true);
  assert.equal((await h.api.touch({ pageId: 42 })).owned, false);
});

test("grouping failure removes the created tab instead of stranding an orphan", async () => {
  const h = harness({ failGrouping: true });
  await assert.rejects(
    h.api.create({ url: "https://example.com/", idleMs: 600_000 }),
    /cannot group/,
  );
  assert.equal(h.tabs.size, 0);
});

test("without tabGroups permission, fail before creating any tab", async () => {
  const h = harness({ canCollapse: false });
  await assert.rejects(
    h.api.create({ url: "https://example.com/", idleMs: 600_000 }),
    /tabGroups permission/,
  );
  assert.equal(h.tabs.size, 0);
});

test("periodic Chrome alarm expires tabs without a broker request", async () => {
  const h = harness();
  const result = await h.api.create({ url: "https://example.com/", idleMs: 600_000 });
  h.advance(11 * 60_000);
  h.alarm();
  await new Promise((resolve) => setTimeout(resolve, 10));
  assert.equal(h.tabs.has(Number(result.tabId)), false);
});

test("moving a tab out of the agent group relinquishes ownership", async () => {
  const h = harness();
  const result = await h.api.create({ url: "https://example.com/", idleMs: 600_000 });
  const tabId = Number(result.tabId);
  h.tabs.get(tabId)!.groupId = -1;
  h.advance(11 * 60_000);
  assert.equal((await h.api.sweep()).removed, 0);
  assert.equal(h.tabs.has(tabId), true);
});

test("an unbound agent tab is safely rolled back when the broker cannot bind it", async () => {
  const h = harness();
  const url = "https://example.com/rollback";
  const created = await h.api.create({ url, idleMs: 600_000 });
  const tabId = Number(created.tabId);
  const result = await h.api.abort({ tabId, groupId: Number(created.groupId), url });
  assert.equal(result.closed, true);
  assert.equal(h.tabs.has(tabId), false);
  assert.equal(Object.keys((h.storage["agent-tabs/leases"] ?? {}) as object).length, 0);
});

test("rollback never closes an adopted or already bound user tab", async () => {
  const h = harness();
  const url = "https://example.com/retained";
  const created = await h.api.create({ url, idleMs: 600_000 });
  const tabId = Number(created.tabId);
  assert.equal(
    (await h.api.abort({ tabId, groupId: Number(created.groupId), url: url + "/wrong" })).closed,
    false,
  );
  assert.equal(h.tabs.has(tabId), true);
  assert.equal((await h.api.bind({ tabId, pageId: 42 })).ok, true);
  assert.equal((await h.api.abort({ tabId, groupId: Number(created.groupId), url })).closed, false);
  h.activate(tabId);
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.equal((await h.api.abort({ tabId, groupId: Number(created.groupId), url })).closed, false);
  assert.equal(h.tabs.has(tabId), true);
});

test("creation receipt allows safe rollback after an unbound lease is lost", async () => {
  const h = harness();
  const url = "https://example.com/lost-lease";
  const created = await h.api.create({ url, idleMs: 600_000 });
  const tabId = Number(created.tabId);
  const leases = h.storage["agent-tabs/leases"] as Record<string, unknown>;
  delete leases[String(tabId)];
  const rollback = await h.api.abort({ tabId, groupId: Number(created.groupId), url });
  assert.equal(rollback.closed, true);
  assert.equal(h.tabs.has(tabId), false);
});

test("orphan with a missing lease expires from creation receipt after grace period", async () => {
  const h = harness();
  const created = await h.api.create({ url: "https://example.com/orphan", idleMs: 600_000 });
  const tabId = Number(created.tabId);
  const leases = h.storage["agent-tabs/leases"] as Record<string, unknown>;
  delete leases[String(tabId)];
  h.advance(181_000);
  assert.equal((await h.api.sweep()).removed, 1);
  assert.equal(h.tabs.has(tabId), false);
});

test("an adopted tab is never closed by a leftover creation receipt", async () => {
  const h = harness();
  const url = "https://example.com/adopted-receipt";
  const created = await h.api.create({ url, idleMs: 600_000 });
  const tabId = Number(created.tabId);
  const leases = h.storage["agent-tabs/leases"] as Record<string, unknown>;
  delete leases[String(tabId)];
  h.activate(tabId);
  await new Promise((resolve) => setTimeout(resolve, 0));
  h.tabs.get(tabId)!.active = false;
  h.advance(181_000);
  assert.equal((await h.api.sweep()).removed, 0);
  assert.equal(h.tabs.has(tabId), true);
  assert.equal((await h.api.abort({ tabId, groupId: Number(created.groupId), url })).closed, false);
});

test("a tab the user activates after expiry but before the sweep is kept", async () => {
  const h = harness();
  const created = await h.api.create({ url: "https://example.com/", idleMs: 600_000 });
  const tabId = Number(created.tabId);
  await h.api.bind({ tabId, pageId: 42 });
  h.advance(11 * 60_000);
  h.activate(tabId);
  h.alarm();
  await new Promise((resolve) => setTimeout(resolve, 10));
  assert.equal(h.tabs.has(tabId), true);
});
