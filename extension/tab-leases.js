/* global chrome */

/**
 * Leases background tabs to agents.
 *
 * An agent's tab lives in a collapsed group and is closed once its lease runs out. The user always wins:
 * activating a tab or moving it out of the group makes it theirs, and it is never closed after that.
 *
 * Service workers are stopped when idle, so leases are kept in storage and expired by an alarm.
 */
(() => {
  const LEASES = "agent-tabs/leases";
  const RECEIPTS = "agent-tabs/receipts";
  const GROUPS = "agent-tabs/groups";
  const SWEEP_ALARM = "agent-tabs/sweep";

  const TAB_LIMIT = 3;
  const GROUP_TITLE = "Agent";
  const MIN_IDLE_MS = 60_000;
  const MAX_IDLE_MS = 120 * 60_000;
  const RECEIPT_MS = 3 * 60_000;

  // Every operation reads, changes and writes back whole records, so they must not overlap.
  let lastOperation = Promise.resolve();
  function inTurn(operation) {
    const result = lastOperation.then(operation);
    lastOperation = result.catch(() => {});
    return result;
  }

  const read = async (key, area = chrome.storage.local) => (await area.get(key))[key] ?? {};
  const write = (key, value, area = chrome.storage.local) => area.set({ [key]: value });
  const getTab = (tabId) => chrome.tabs.get(tabId).catch(() => undefined);

  const belongsToAgent = (tab, record) =>
    Boolean(tab) &&
    !tab.active &&
    tab.groupId === record.groupId &&
    tab.windowId === record.windowId;

  async function forget(key, tabId) {
    const records = await read(key);
    if (!(tabId in records)) return;
    delete records[tabId];
    await write(key, records);
  }

  async function forgetTab(tabId) {
    await forget(LEASES, tabId);
    await forget(RECEIPTS, tabId);
  }

  /** Closes a tab. Returns false if it is still open, so that its record is kept for the next sweep. */
  async function closeTab(tabId) {
    try {
      await chrome.tabs.remove(tabId);
      return true;
    } catch {
      return !(await getTab(tabId));
    }
  }

  /** Drops the records that `settle` reports as done, and counts the tabs that were closed. */
  async function sweepRecords(key, settle) {
    const records = await read(key);
    let removed = 0;
    for (const [id, record] of Object.entries(records)) {
      const outcome = await settle(record);
      if (outcome === "keep") continue;
      if (outcome === "closed") removed++;
      delete records[id];
    }
    await write(key, records);
    return removed;
  }

  async function sweep() {
    const now = Date.now();
    const expiredLeases = await sweepRecords(LEASES, async (lease) => {
      if (!belongsToAgent(await getTab(lease.tabId), lease)) return "released";
      if (lease.expiresAt > now) return "keep";
      return (await closeTab(lease.tabId)) ? "closed" : "keep";
    });

    // A receipt outlives a lease that was lost before the broker could bind it to a page.
    const leases = await read(LEASES);
    const abandoned = await sweepRecords(RECEIPTS, async (receipt) => {
      const lease = leases[receipt.tabId];
      const tab = await getTab(receipt.tabId);
      if (!belongsToAgent(tab, receipt) || tab.url !== receipt.url) return "released";
      if (lease && lease.pageId !== null) return "released";
      if (lease || receipt.expiresAt > now) return "keep";
      return (await closeTab(receipt.tabId)) ? "closed" : "keep";
    });
    return { removed: expiredLeases + abandoned };
  }

  /** Adds the tab to the window's agent group, or starts a new group if the user is inside that one. */
  async function addToGroup(tab) {
    const groups = await read(GROUPS, chrome.storage.session);
    const existing = groups[tab.windowId];
    const members = (await chrome.tabs.query({ windowId: tab.windowId })).filter(
      ({ groupId }) => groupId === existing,
    );
    const reusable = members.length > 0 && !members.some(({ active }) => active);
    const groupId = await chrome.tabs.group({
      tabIds: [tab.id],
      ...(reusable ? { groupId: existing } : {}),
    });
    await chrome.tabGroups.update(groupId, { title: GROUP_TITLE, collapsed: true });
    await write(GROUPS, { ...groups, [tab.windowId]: groupId }, chrome.storage.session);
    return groupId;
  }

  async function create({ url, idleMs }) {
    if (!/^https?:\/\//i.test(url)) throw new Error("Agent tabs need an http(s) URL.");
    if (!chrome.tabGroups?.update) throw new Error("The tabGroups permission is missing.");
    if (!Number.isSafeInteger(idleMs) || idleMs < MIN_IDLE_MS || idleMs > MAX_IDLE_MS) {
      throw new Error("The idle time is out of range.");
    }

    await sweep();
    const leases = await read(LEASES);
    const open = Object.keys(leases).length;
    if (open >= TAB_LIMIT) {
      return { ok: false, reason: `Agent tab limit reached (${open}/${TAB_LIMIT}).` };
    }

    const { id: windowId } = await chrome.windows.getLastFocused({ windowTypes: ["normal"] });
    const tab = await chrome.tabs.create({ url, active: false, windowId });
    try {
      const groupId = await addToGroup(tab);
      const record = { tabId: tab.id, groupId, windowId };
      const expiresAt = Date.now() + idleMs;
      const receipt = { ...record, url, expiresAt: Date.now() + RECEIPT_MS };
      await write(LEASES, { ...leases, [tab.id]: { ...record, idleMs, expiresAt, pageId: null } });
      await write(RECEIPTS, { ...(await read(RECEIPTS)), [tab.id]: receipt });
      return { ok: true, tabId: tab.id, groupId, expiresAt };
    } catch (error) {
      await closeTab(tab.id);
      throw error;
    }
  }

  /** Records which DevTools page the tab turned out to be. Later calls know it only by that id. */
  async function bind({ tabId, pageId }) {
    const leases = await read(LEASES);
    const lease = leases[tabId];
    if (!lease) return { ok: false, reason: "The lease is gone; the user may have taken the tab." };
    lease.pageId = pageId;
    await write(LEASES, leases);
    await forget(RECEIPTS, tabId);
    return { ok: true, expiresAt: lease.expiresAt };
  }

  /** Closes a tab that was never bound, provided that it is still exactly as it was created. */
  async function abort({ tabId, groupId, url }) {
    const lease = (await read(LEASES))[tabId];
    const receipt = (await read(RECEIPTS))[tabId];
    if (!lease && !receipt) {
      return { closed: false, reason: "The tab is no longer leased; the user may have taken it." };
    }
    const bound = lease && lease.pageId !== null;
    const otherTab = [lease, receipt].some((record) => record && record.groupId !== groupId);
    if (bound || otherTab || (receipt && receipt.url !== url)) {
      return { closed: false, reason: "The lease no longer describes an unbound tab." };
    }

    const tab = await getTab(tabId);
    if (tab && (!belongsToAgent(tab, lease ?? receipt) || tab.url !== url)) {
      return { closed: false, reason: "The tab has changed since it was created." };
    }
    if (tab && !(await closeTab(tabId))) {
      return { closed: false, reason: "Chrome could not close the tab." };
    }
    await forgetTab(tabId);
    return { closed: true };
  }

  async function touch({ pageId }) {
    const leases = await read(LEASES);
    const lease = Object.values(leases).find((candidate) => candidate.pageId === pageId);
    if (!lease) return { owned: false };
    if (!belongsToAgent(await getTab(lease.tabId), lease)) {
      await forgetTab(lease.tabId);
      return { owned: false };
    }
    lease.expiresAt = Date.now() + lease.idleMs;
    await write(LEASES, leases);
    return { owned: true, expiresAt: lease.expiresAt };
  }

  async function release({ pageId }) {
    const leases = Object.values(await read(LEASES));
    const lease = leases.find((candidate) => candidate.pageId === pageId);
    if (lease) await forgetTab(lease.tabId);
    return { released: Boolean(lease) };
  }

  // The broker calls these by evaluating code in this service worker. Agents cannot reach them.
  globalThis.__controllerAgentTabs = Object.freeze({
    version: 1,
    create: (args) => inTurn(() => create(args)),
    bind: (args) => inTurn(() => bind(args)),
    abort: (args) => inTurn(() => abort(args)),
    touch: (args) => inTurn(() => touch(args)),
    release: (args) => inTurn(() => release(args)),
    sweep: () => inTurn(sweep),
  });

  chrome.alarms.create(SWEEP_ALARM, { periodInMinutes: 1 });
  chrome.alarms.onAlarm.addListener(({ name }) => {
    if (name === SWEEP_ALARM) void inTurn(sweep);
  });
  chrome.tabs.onRemoved.addListener((tabId) => void inTurn(() => forgetTab(tabId)));
  chrome.tabs.onActivated.addListener(({ tabId }) => void inTurn(() => forgetTab(tabId)));
  chrome.tabs.onUpdated.addListener((tabId, { groupId }) => {
    if (groupId === undefined) return;
    void inTurn(async () => {
      const record = (await read(LEASES))[tabId] ?? (await read(RECEIPTS))[tabId];
      if (record && record.groupId !== groupId) await forgetTab(tabId);
    });
  });
})();
