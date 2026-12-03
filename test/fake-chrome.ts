// In-memory Chrome tabs/groups/splits that follow the rules measured on Helium 0.22.5.1
// (Chromium 158): createSplit needs adjacent, unsplit, same-group tabs; moving a split tab
// silently unsplits it and drops it from its group.
import type { ChromeApi, TabInfo, World } from "../src/extension/applier.ts";

interface T { id: number; windowId: number; url: string; groupId: number; splitViewId: number; loads: number }

export class FakeChrome implements ChromeApi {
  tabs: T[] = []; // global order; index = position within its window
  groups = new Map<number, { windowId: number; title: string }>();
  windows = new Set<number>();
  /** The window the user last focused: the newest one, unless a test says otherwise. */
  focused: number | null = null;
  calls: string[] = [];
  private next = 100;
  createSplit?: (ids: [number, number]) => Promise<number>;
  unsplit?: (sv: number) => Promise<void>;

  constructor(opts: { split?: boolean } = {}) {
    if (opts.split !== false) {
      this.createSplit = async ([a, b]) => {
        this.calls.push(`split ${a},${b}`);
        const ta = this.t(a), tb = this.t(b);
        if (ta.splitViewId !== -1 || tb.splitViewId !== -1) throw new Error("already in a split view");
        if (ta.groupId !== tb.groupId || ta.windowId !== tb.windowId) throw new Error("mismatching groupId");
        if (Math.abs(this.index(a) - this.index(b)) !== 1) throw new Error("non-adjacent");
        const sv = this.next++;
        ta.splitViewId = tb.splitViewId = sv;
        return sv;
      };
      this.unsplit = async (sv) => {
        this.calls.push(`unsplit ${sv}`);
        for (const t of this.tabs) if (t.splitViewId === sv) t.splitViewId = -1;
      };
    }
  }

  // helpers
  t(id: number) {
    const t = this.tabs.find((x) => x.id === id);
    if (!t) throw new Error(`no tab ${id}`);
    return t;
  }
  inWindow(w: number) {
    return this.tabs.filter((t) => t.windowId === w);
  }
  index(id: number) {
    const t = this.t(id);
    return this.inWindow(t.windowId).indexOf(t);
  }
  info(t: T): TabInfo {
    return { id: t.id, windowId: t.windowId, index: this.index(t.id), url: t.url, groupId: t.groupId, splitViewId: t.splitViewId, active: false };
  }
  addForeignWindow(urls: string[]) {
    const w = this.next++;
    this.windows.add(w);
    this.focused = w;
    for (const url of urls) this.tabs.push({ id: this.next++, windowId: w, url, groupId: -1, splitViewId: -1, loads: 1 });
    return w;
  }
  private dropSplit(t: T) {
    if (t.splitViewId === -1) return;
    for (const o of this.tabs) if (o.splitViewId === t.splitViewId) o.splitViewId = -1;
    t.groupId = -1; // observed: moving a split tab also ungroups it
  }

  // ChromeApi
  async snapshot(): Promise<World> {
    const tabs = [...this.windows].flatMap((w) => this.inWindow(w).map((t) => this.info(t)));
    return { windows: [...this.windows], focusedWindowId: this.focused, tabs, groups: await this.allGroups(), splitApi: !!this.createSplit };
  }
  async createWindow(url: string) {
    this.calls.push(`window ${url}`);
    const w = this.next++;
    this.windows.add(w);
    this.focused = w;
    const id = this.next++;
    this.tabs.push({ id, windowId: w, url, groupId: -1, splitViewId: -1, loads: 1 });
    return { windowId: w, tabId: id };
  }
  async getTab(id: number) {
    const t = this.tabs.find((x) => x.id === id);
    return t ? this.info(t) : null;
  }
  async windowTabs(w: number) {
    return this.inWindow(w).map((t) => this.info(t));
  }
  async createTab(windowId: number, url: string) {
    this.calls.push(`create ${url}`);
    const id = this.next++;
    this.tabs.push({ id, windowId, url, groupId: -1, splitViewId: -1, loads: 1 });
    return id;
  }
  async navigate(id: number, url: string) {
    this.calls.push(`navigate ${id}`);
    const t = this.t(id);
    t.url = url;
    t.loads++;
  }
  async removeTabs(ids: number[]) {
    this.calls.push(`remove ${ids}`);
    for (const id of ids) this.dropSplit(this.t(id));
    this.tabs = this.tabs.filter((t) => !ids.includes(t.id));
  }
  async moveTabs(ids: number[], windowId: number, index: number) {
    this.calls.push(`move ${ids}`);
    const moving = ids.map((id) => this.t(id));
    for (const t of moving) {
      this.dropSplit(t);
      t.groupId = -1;
    }
    this.tabs = this.tabs.filter((t) => !ids.includes(t.id));
    const w = this.inWindow(windowId);
    const at = index < 0 || index >= w.length ? (w.length ? this.tabs.indexOf(w[w.length - 1]) + 1 : this.tabs.length) : this.tabs.indexOf(w[index]);
    this.tabs.splice(at, 0, ...moving.map((t) => Object.assign(t, { windowId })));
  }
  async group(ids: number[], groupId: number | null, windowId: number) {
    this.calls.push(`group ${ids}`);
    const g = groupId ?? this.next++;
    if (!this.groups.has(g)) this.groups.set(g, { windowId, title: "" });
    for (const id of ids) this.t(id).groupId = g;
    return g;
  }
  async getGroup(id: number) {
    const g = this.groups.get(id);
    return g && this.tabs.some((t) => t.groupId === id) ? g : null;
  }
  async updateGroup(id: number, title: string) {
    this.calls.push(`title ${title}`);
    this.groups.get(id)!.title = title;
  }
  async allGroups() {
    return [...this.groups].filter(([id]) => this.tabs.some((t) => t.groupId === id)).map(([id, g]) => ({ id, windowId: g.windowId, title: g.title }));
  }
  /** A browser restart: every tab and group comes back under a new ID. */
  restart() {
    const groupIds = new Map<number, number>();
    for (const [id, g] of [...this.groups]) {
      const n = this.next++;
      groupIds.set(id, n);
      this.groups.set(n, g);
      this.groups.delete(id);
    }
    for (const t of this.tabs) {
      t.id = this.next++;
      if (t.groupId !== -1) t.groupId = groupIds.get(t.groupId)!;
    }
  }
  async moveGroup(id: number, index: number) {
    // As measured on Helium: the group's first tab ends up at index; splits and grouping survive.
    this.calls.push(`moveGroup ${id}`);
    const members = this.tabs.filter((t) => t.groupId === id);
    const w = members[0].windowId;
    this.tabs = this.tabs.filter((t) => t.groupId !== id);
    const rest = this.inWindow(w);
    const at = index >= rest.length ? (rest.length ? this.tabs.indexOf(rest[rest.length - 1]) + 1 : this.tabs.length) : this.tabs.indexOf(rest[index]);
    this.tabs.splice(at, 0, ...members);
  }
  // user actions
  userClose(id: number) {
    this.tabs = this.tabs.filter((t) => t.id !== id);
  }
}
