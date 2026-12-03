// The real ChromeApi, over chrome.windows / chrome.tabs / chrome.tabGroups.
import type { ChromeApi, TabInfo } from "./applier.ts";

declare const chrome: any;

const info = (t: any): TabInfo => ({
  id: t.id,
  windowId: t.windowId,
  index: t.index,
  url: t.url || t.pendingUrl || "",
  groupId: t.groupId ?? -1,
  splitViewId: t.splitViewId ?? -1,
  active: !!t.active,
  title: t.title ?? "",
});

export function chromeApi(): ChromeApi {
  const hasSplit = typeof chrome.tabs.createSplit === "function" && typeof chrome.tabs.unsplit === "function";
  return {
    async snapshot() {
      // Normal windows only: popups and app windows never hold shared groups.
      const windows: number[] = (await chrome.windows.getAll({ windowTypes: ["normal"] })).map((w: any) => w.id);
      const focused = await chrome.windows.getLastFocused({ windowTypes: ["normal"] }).catch(() => null);
      const tabs = (await chrome.tabs.query({})).filter((t: any) => windows.includes(t.windowId)).map(info);
      tabs.sort((a: TabInfo, b: TabInfo) => a.windowId - b.windowId || a.index - b.index);
      const groups = (await chrome.tabGroups.query({})).filter((g: any) => windows.includes(g.windowId)).map((g: any) => ({ id: g.id, windowId: g.windowId, title: g.title ?? "" }));
      return { windows, focusedWindowId: focused && windows.includes(focused.id) ? focused.id : null, tabs, groups, splitApi: hasSplit };
    },
    async createWindow(url) {
      const w = await chrome.windows.create({ url, focused: true });
      return { windowId: w.id, tabId: w.tabs[0].id };
    },
    async createTab(windowId, url) {
      return (await chrome.tabs.create({ windowId, url, active: false })).id;
    },
    async navigate(id, url) {
      await chrome.tabs.update(id, { url });
    },
    async removeTabs(ids) {
      await chrome.tabs.remove(ids);
    },
    async moveTabs(ids, windowId, index) {
      await chrome.tabs.move(ids, { windowId, index });
    },
    async group(tabIds, groupId, windowId) {
      return groupId !== null ? chrome.tabs.group({ tabIds, groupId }) : chrome.tabs.group({ tabIds, createProperties: { windowId } });
    },
    async updateGroup(id, title) {
      await chrome.tabGroups.update(id, { title, collapsed: false });
    },
    async moveGroup(id, index) {
      await chrome.tabGroups.move(id, { index });
    },
    createSplit: hasSplit ? (ids) => chrome.tabs.createSplit(ids) : undefined,
    unsplit: hasSplit ? (sv) => chrome.tabs.unsplit(sv) : undefined,
  };
}
