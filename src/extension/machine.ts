// The extension's state machine. Every input (a model from the core, a tab event, a user action,
// an op's or an apply's outcome) is an Event; `step` turns the state, the event and a snapshot of
// Chrome into the next state and the Effects to carry out. It's pure: the service worker runs the
// effects and feeds their outcomes back in as events, one at a time.

import { groupsOf, type Model, type SessionGroup } from "../core/model.ts";
import type { Op, OpResult } from "../core/ops.ts";
import { acceptableUrl } from "../core/url.ts";
import { NONE, type AdapterState, type TabInfo, type World } from "./reconcile.ts";
import { beforeWindowFor, blockOf, planGroupFix, planGroupOrder, sessionOfGroup, type GroupTab } from "./sync.ts";

export interface SyncState {
  mapping: AdapterState;
  /** The model this browser's tabs were last brought in line with. The user's changes are judged
   * against this one: Chrome only matches the applied one, so comparing with a newer model would
   * send another browser's change back to Rex as this user's. */
  applied: Model | null;
  /** Models with a lower seq were published before an op finished: they predate its effect, and
   * applying one would undo what the user just did. The core always publishes one after an op. */
  minSeq: number;
  /** Sessions with an op whose result hasn't been applied yet: plan nothing more for them. */
  waiting: string[];
  /** Sessions to compare with Rex again once the next model is applied. */
  recheck: string[];
  /** Saved tab and group IDs may be from an earlier browser session; check them on the next apply. */
  verify: boolean;
  disableSplit: boolean;
}

export const initialState = (mapping: AdapterState, verify: boolean): SyncState => ({ mapping, applied: null, minSeq: 0, waiting: [], recheck: [], verify, disableSplit: false });

/** What an op was for, so its result can be recorded. */
export type OpContext =
  | { kind: "share"; groupId: number; tabs: Array<Array<{ tabId: number; url: string }>> }
  | { kind: "addTab"; tabId: number; url: string }
  /** The tab left its shared group: its page is being closed in Rex. */
  | { kind: "leave"; blockId: string; tabId: number }
  | { kind: "arrange"; sessionId: string }
  | { kind: "plain" };

export type Event =
  /** A new connection: its models count from 1 again. */
  | { type: "connected" }
  | { type: "model"; model: Model }
  | { type: "applied"; model: Model; mapping: AdapterState }
  /** `seq` is the core's last published model when the op finished. */
  | { type: "opDone"; op: Op; ctx: OpContext; result: OpResult; seq: number }
  | { type: "opFailed"; op: Op; ctx: OpContext; error: string; seq: number }
  | { type: "tabUrl"; tabId: number; url: string; now: number }
  | { type: "tabLoaded"; tabId: number }
  /** The tab joined or left a group (or was created in one). */
  | { type: "tabGroupChanged"; tabId: number }
  /** The tab moved, or its split view changed. */
  | { type: "tabArranged"; tabId: number }
  | { type: "tabRemoved"; tabId: number; windowClosing: boolean }
  | { type: "groupRenamed"; groupId: number; title: string }
  | { type: "groupMoved"; windowId: number }
  | { type: "share"; groupId: number }
  | { type: "unshare"; sessionId: string }
  | { type: "newGroup" }
  | { type: "setDisableSplit"; value: boolean };

export type Effect =
  | { kind: "apply"; model: Model; mapping: AdapterState; verify: boolean; disableSplit: boolean }
  | { kind: "op"; op: Op; ctx: OpContext }
  /** Put a tab in a new group of its own, then share that group. */
  | { kind: "groupAndShare"; tabId: number; windowId: number }
  /** Take a tab out of its group: it isn't in Rex, so it mustn't look shared. */
  | { kind: "ungroup"; tabId: number }
  /** Tell whoever asked (the popup) that it didn't work. */
  | { kind: "fail"; message: string }
  /** The saved IDs have been checked in this browser session. */
  | { kind: "verified" };

export interface Step {
  state: SyncState;
  effects: Effect[];
}

/** How long a load this extension started can take before its URL changes count as the user's. */
export const PULL_MS = 30_000;

const live = (m: Model | null, sid: string): SessionGroup | null => groupsOf(m).find((g) => g.sessionId === sid && g.status === "live") ?? null;
const groupTabs = (world: World, groupId: number): GroupTab[] => world.tabs.filter((t) => t.groupId === groupId).map((t) => ({ tabId: t.id, index: t.index, splitViewId: t.splitViewId }));
const without = (xs: string[], x: string) => xs.filter((y) => y !== x);
const withX = (xs: string[], x: string) => (xs.includes(x) ? xs : [...xs, x]);

export function step(prev: SyncState, ev: Event, world: World): Step {
  const s: SyncState = structuredClone(prev);
  const effects: Effect[] = [];
  const op = (o: Op, ctx: OpContext = { kind: "plain" }) => effects.push({ kind: "op", op: o, ctx });
  const fail = (message: string) => effects.push({ kind: "fail", message });
  const splitAvailable = world.splitApi && !s.disableSplit;

  /** Bring Rex in line with how the user arranged a shared group (splits, order). */
  const arrange = (sid: string) => {
    if (s.waiting.includes(sid)) {
      s.recheck = withX(s.recheck, sid);
      return;
    }
    const g = live(s.applied, sid);
    const gid = s.mapping.groups[sid];
    if (!g || gid === undefined) return;
    const fix = planGroupFix(g, groupTabs(world, gid), s.mapping, splitAvailable);
    if (!fix) return;
    s.waiting = withX(s.waiting, sid);
    op(fix, { kind: "arrange", sessionId: sid });
  };

  /** A tab in a shared group that Rex doesn't have yet: it becomes a page there. */
  const join = (tab: TabInfo) => {
    const sid = tab.groupId !== NONE ? sessionOfGroup(s.mapping, tab.groupId) : null;
    const g = sid ? live(s.applied, sid) : null;
    const url = tab.url || "about:blank";
    if (!sid || !g || blockOf(s.mapping, tab.id) || !acceptableUrl(url)) return;
    op({ kind: "addTab", sessionId: sid, url, beforeRexWindowId: beforeWindowFor(g, groupTabs(world, tab.groupId), s.mapping, tab.id) }, { kind: "addTab", tabId: tab.id, url });
  };

  switch (ev.type) {
    case "connected":
      s.minSeq = 0;
      s.waiting = [];
      s.recheck = [];
      break;

    case "model":
      if (ev.model.seq < s.minSeq) break; // predates an op's effect
      effects.push({ kind: "apply", model: ev.model, mapping: s.mapping, verify: s.verify, disableSplit: s.disableSplit });
      break;

    case "applied": {
      s.mapping = ev.mapping;
      if (ev.model.rex.state !== "ready") break;
      s.applied = ev.model;
      if (s.verify) {
        s.verify = false;
        effects.push({ kind: "verified" });
      }
      s.waiting = [];
      const again = s.recheck;
      s.recheck = [];
      for (const sid of again) arrange(sid);
      break;
    }

    case "opDone": {
      s.minSeq = Math.max(s.minSeq, ev.seq + 1);
      const r = ev.result;
      if (ev.ctx.kind === "share" && r.kind === "createGroup") {
        s.mapping.groups[r.sessionId] = ev.ctx.groupId;
        const tabs = ev.ctx.tabs;
        r.tabs.forEach((rt, i) => rt.blockIds.forEach((b, j) => (s.mapping.tabs[b] = { tabId: tabs[i][j].tabId, sessionId: r.sessionId, url: tabs[i][j].url })));
      } else if (ev.ctx.kind === "addTab" && r.kind === "addTab" && ev.op.kind === "addTab") {
        s.mapping.tabs[r.blockId] = { tabId: ev.ctx.tabId, sessionId: ev.op.sessionId, url: ev.ctx.url };
      } else if (ev.ctx.kind === "leave") {
        const { blockId, tabId } = ev.ctx;
        if (s.mapping.tabs[blockId]?.tabId === tabId) delete s.mapping.tabs[blockId];
        // Now that it's out of its old group in Rex, it can join the shared group it was moved to.
        const tab = world.tabs.find((t) => t.id === tabId);
        if (tab) join(tab);
      } else if (ev.ctx.kind === "arrange") {
        // The page restarted in its own Rex window under a new block; the tab stays the same.
        if (ev.op.kind === "unsplit" && r.kind === "unsplit") {
          const m = s.mapping.tabs[ev.op.blockId];
          if (m) {
            delete s.mapping.tabs[ev.op.blockId];
            s.mapping.tabs[r.blockId] = m;
          }
        }
        s.recheck = withX(s.recheck, ev.ctx.sessionId); // there may be more to do once Rex reflects it
      }
      break;
    }

    case "opFailed":
      s.minSeq = Math.max(s.minSeq, ev.seq + 1);
      // Nothing changed in Rex; the next model shows how things stand.
      if (ev.ctx.kind === "arrange") s.waiting = without(s.waiting, ev.ctx.sessionId);
      // Rex still has the page: put the tab back in its group, as Rex has it. (The mapping was kept
      // for this, and no other Rex group was told about the tab.)
      if (ev.ctx.kind === "leave" && s.applied) effects.push({ kind: "apply", model: s.applied, mapping: s.mapping, verify: s.verify, disableSplit: s.disableSplit });
      // Rex doesn't have it: it mustn't sit in a shared group looking synced.
      if (ev.ctx.kind === "addTab") effects.push({ kind: "ungroup", tabId: ev.ctx.tabId });
      fail(ev.error);
      break;

    case "tabUrl": {
      const b = blockOf(s.mapping, ev.tabId);
      if (!b) break;
      const m = s.mapping.tabs[b];
      // A redirect of a page this extension is loading: Rex keeps the URL it asked for. (Reporting
      // the redirect would send every other browser there, and sites that redirect each visit to a
      // fresh URL would bounce between browsers.)
      if (m.pulling && ev.now - m.pulling.since < PULL_MS) break;
      if (m.url === ev.url || !acceptableUrl(ev.url)) break;
      m.url = ev.url;
      delete m.pulling;
      // If this fails, Rex keeps the old URL and the next model brings the tab back to it.
      op({ kind: "navigate", sessionId: m.sessionId, blockId: b, url: ev.url });
      break;
    }

    case "tabLoaded": {
      // URL changes from now on are the user's.
      const b = blockOf(s.mapping, ev.tabId);
      if (b) delete s.mapping.tabs[b].pulling;
      break;
    }

    case "tabGroupChanged": {
      const tab = world.tabs.find((t) => t.id === ev.tabId);
      if (!tab) break;
      const b = blockOf(s.mapping, tab.id);
      if (b) {
        const m = s.mapping.tabs[b];
        if (s.mapping.groups[m.sessionId] === tab.groupId) break;
        // Taken out of its shared group: its page leaves Rex (the tab itself stays). The mapping is
        // kept until Rex has closed the page, and only then may the tab join another shared group
        // (opDone); if the close fails, the tab goes back where Rex still has it (opFailed).
        op({ kind: "closePane", sessionId: m.sessionId, blockId: b }, { kind: "leave", blockId: b, tabId: tab.id });
        break;
      }
      join(tab);
      break;
    }

    case "tabArranged": {
      const tab = world.tabs.find((t) => t.id === ev.tabId);
      const sid = tab && tab.groupId !== NONE ? sessionOfGroup(s.mapping, tab.groupId) : null;
      if (sid) arrange(sid);
      break;
    }

    case "tabRemoved": {
      const b = blockOf(s.mapping, ev.tabId);
      if (!b) break;
      const m = s.mapping.tabs[b];
      delete s.mapping.tabs[b];
      // Closing a window (or quitting) only closes this browser's view; Rex keeps the page.
      if (!ev.windowClosing) op({ kind: "closePane", sessionId: m.sessionId, blockId: b });
      break;
    }

    case "groupRenamed": {
      const sid = sessionOfGroup(s.mapping, ev.groupId);
      const g = sid ? live(s.applied, sid) : null;
      if (sid && g && ev.title && ev.title !== g.label) op({ kind: "rename", sessionId: sid, label: ev.title.slice(0, 128) });
      break;
    }

    case "groupMoved": {
      // If this window's shared groups are now in a different order, tell Rex.
      const groups = groupsOf(s.applied);
      if (groups.length < 2) break;
      const windowGroups: Array<{ sessionId: string; firstIndex: number }> = [];
      for (const g of groups) {
        const gid = s.mapping.groups[g.sessionId];
        const at = world.tabs.filter((t) => t.windowId === ev.windowId && t.groupId === gid).map((t) => t.index);
        if (gid !== undefined && at.length) windowGroups.push({ sessionId: g.sessionId, firstIndex: Math.min(...at) });
      }
      const o = planGroupOrder(groups.map((g) => g.sessionId), windowGroups);
      if (o) op(o);
      break;
    }

    case "share": {
      if (sessionOfGroup(s.mapping, ev.groupId)) {
        fail("That group is already shared.");
        break;
      }
      const group = world.groups.find((g) => g.id === ev.groupId);
      if (!group) {
        fail("That group isn't open anymore.");
        break;
      }
      // Neighbouring tabs in one split view become one Rex window with two pages.
      const tabs: Array<Array<{ tabId: number; url: string; splitViewId: number }>> = [];
      for (const t of world.tabs.filter((x) => x.groupId === ev.groupId)) {
        const url = acceptableUrl(t.url) ? t.url : "about:blank";
        const last = tabs[tabs.length - 1];
        if (last && t.splitViewId !== NONE && last.length === 1 && last[0].splitViewId === t.splitViewId) last.push({ tabId: t.id, url, splitViewId: t.splitViewId });
        else tabs.push([{ tabId: t.id, url, splitViewId: t.splitViewId }]);
      }
      op(
        { kind: "createGroup", ...(group.title ? { label: group.title.slice(0, 128) } : {}), tabs: tabs.map((ts) => ts.map((t) => t.url)) },
        { kind: "share", groupId: ev.groupId, tabs: tabs.map((ts) => ts.map(({ tabId, url }) => ({ tabId, url }))) },
      );
      break;
    }

    case "unshare":
      if (live(s.applied, ev.sessionId)) op({ kind: "unshare", sessionId: ev.sessionId });
      else fail("That group isn't shared.");
      break;

    case "newGroup": {
      // Start a new shared group from the current tab.
      const tab = world.tabs.find((t) => t.active && t.windowId === world.focusedWindowId);
      if (!tab) fail("No tab to start the group with.");
      else if (blockOf(s.mapping, tab.id)) fail("This tab is already in a shared group.");
      else if (tab.groupId !== NONE) fail("This tab is already in a group. Share that group instead.");
      else effects.push({ kind: "groupAndShare", tabId: tab.id, windowId: tab.windowId });
      break;
    }

    case "setDisableSplit":
      s.disableSplit = ev.value;
      if (s.applied) effects.push({ kind: "apply", model: s.applied, mapping: s.mapping, verify: s.verify, disableSplit: s.disableSplit });
      break;
  }
  return { state: s, effects };
}
