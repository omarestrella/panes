// What this browser's tabs need, to match Rex's model: one tab group per Rex session, one tab per
// page block, and a native split for each Rex window that holds two pages. Pure: it reads a snapshot
// of Chrome (the World) and the mapping, and returns the mapping it implies plus the next batch of
// Chrome commands. The applier runs the batch, takes a new snapshot, and plans again until there's
// nothing left to do. Rex block IDs are the identity; Chrome tab and group IDs are disposable.

import type { SessionGroup } from "../core/model.ts";

export const NONE = -1;

export interface TabInfo {
  id: number;
  windowId: number;
  /** Position within its window. */
  index: number;
  /** The tab's URL, or the one it's loading. */
  url: string;
  groupId: number;
  splitViewId: number;
  active: boolean;
  title?: string;
}

export interface GroupInfo {
  id: number;
  windowId: number;
  title: string;
}

/** This browser as one snapshot: its normal windows, their tabs (in window order) and groups. */
export interface World {
  windows: number[];
  /** The normal window the user last focused, if any. */
  focusedWindowId: number | null;
  tabs: TabInfo[];
  groups: GroupInfo[];
  /** The browser has the Split View API. */
  splitApi: boolean;
}

export interface TabMapping {
  tabId: number;
  sessionId: string;
  /** The page's URL in Rex, as this tab follows it. The tab itself may show a redirect of it. */
  url: string;
  /**
   * Set while a load this extension started (opening the tab, or following Rex to a new URL) is
   * in progress. URL changes during it are that load's redirects, not the user's navigation, so
   * they aren't sent to Rex. Cleared when the load completes.
   */
  pulling?: { since: number };
}

export interface AdapterState {
  serverId: string;
  /** sessionId -> tab group id */
  groups: Record<string, number>;
  /** blockId -> tab */
  tabs: Record<string, TabMapping>;
}

export const emptyState = (serverId = ""): AdapterState => ({ serverId, groups: {}, tabs: {} });

/** A group's pages in Rex order, with the block each one splits with (if any). */
export function pagesOf(g: SessionGroup): Array<{ blockId: string; url: string | null; pairWith: string | null; rexWindowId: string }> {
  return g.tabs.flatMap((t) =>
    t.panes.map((p, i) => ({ blockId: p.blockId, url: p.url, rexWindowId: t.rexWindowId, pairWith: t.panes.length === 2 ? t.panes[1 - i].blockId : null })),
  );
}

export type Command =
  | { kind: "createWindow"; url: string; blockId: string; sessionId: string }
  | { kind: "createTab"; windowId: number; url: string; blockId: string; sessionId: string }
  | { kind: "navigate"; tabId: number; url: string; blockId: string }
  | { kind: "close"; tabId: number }
  | { kind: "move"; tabIds: number[]; windowId: number; index: number }
  | { kind: "group"; tabIds: number[]; groupId: number | null; windowId: number; sessionId: string }
  | { kind: "split"; tabIds: [number, number]; label: string }
  | { kind: "unsplit"; splitViewId: number }
  | { kind: "retitle"; groupId: number; title: string }
  | { kind: "moveGroup"; groupId: number; index: number };

/** What a command returned, for the ones whose result the mapping needs. */
export type CommandResult = { windowId: number; tabId: number } | number | void;

export interface PlanOptions {
  /**
   * The saved IDs may be from an earlier browser session: trust a saved tab only if it still shows
   * its page, and adopt groups that are already open. Only on an apply's first plan: a tab mid-load
   * or redirected doesn't show its page.
   */
  verify?: boolean;
  /** Split View can be used (the API exists, and it isn't turned off for testing). */
  splitAvailable: boolean;
  /** Splits already attempted during this apply (by splitKey): a failed one isn't retried. */
  tried: ReadonlySet<string>;
}

export interface Plan {
  mapping: AdapterState;
  commands: Command[];
  warnings: string[];
}

export const splitKey = (a: number, b: number) => `${a}:${b}`;

/** The next batch of commands toward the model's groups (empty: Chrome matches). */
export function plan(groups: SessionGroup[], prev: AdapterState, world: World, opts: PlanOptions): Plan {
  const mapping: AdapterState = structuredClone(prev);
  const warnings: string[] = [];
  const tabById = new Map(world.tabs.map((t) => [t.id, t]));
  const groupById = new Map(world.groups.map((g) => [g.id, g]));

  // 1. Forget tabs and groups that no longer exist. Tab and group IDs are only unique within a
  // browser session, so when verifying, a saved tab must also still show its page and a saved
  // group must still hold one of its tabs; then groups already open are adopted, not reopened.
  for (const [b, m] of Object.entries(mapping.tabs)) {
    const t = tabById.get(m.tabId);
    if (!t || (opts.verify && t.url !== m.url)) delete mapping.tabs[b];
  }
  for (const [sid, gid] of Object.entries(mapping.groups)) {
    const held = !opts.verify || Object.values(mapping.tabs).some((m) => m.sessionId === sid && tabById.get(m.tabId)?.groupId === gid);
    if (!held || !groupById.has(gid)) delete mapping.groups[sid];
  }
  if (opts.verify) adopt(world, mapping, groups);

  // 2. Close tabs whose page left Rex. A session that is only stale keeps its tabs as they are, and
  // one that ended (unshared, or ended in Rex) leaves them as an ordinary group of this browser.
  const commands: Command[] = [];
  const bySession = new Map(groups.map((g) => [g.sessionId, g]));
  const wanted = new Set(groups.flatMap((g) => g.tabs.flatMap((t) => t.panes.map((p) => p.blockId))));
  for (const [b, m] of Object.entries(mapping.tabs)) {
    const g = bySession.get(m.sessionId);
    if (!g) {
      delete mapping.tabs[b];
      continue;
    }
    if (g.status !== "live" || wanted.has(b)) continue;
    delete mapping.tabs[b]; // first, so the tab-removed event isn't taken for the user closing it
    commands.push({ kind: "close", tabId: m.tabId });
  }
  for (const sid of Object.keys(mapping.groups)) if (!bySession.has(sid)) delete mapping.groups[sid];

  // 3. Each live group's pages: follow Rex's URL, or open a tab in the group's window.
  let openingWindow = false;
  for (const g of groups) {
    if (g.status !== "live") continue;
    const windowId = windowFor(world, mapping, g);
    for (const p of pagesOf(g)) {
      const m = mapping.tabs[p.blockId];
      if (m) {
        if (p.url && m.url !== p.url) commands.push({ kind: "navigate", tabId: m.tabId, url: p.url, blockId: p.blockId });
        continue;
      }
      if (!p.url) continue; // not known yet
      if (windowId !== null) commands.push({ kind: "createTab", windowId, url: p.url, blockId: p.blockId, sessionId: g.sessionId });
      else if (!openingWindow) {
        // No window to open it in: open one; everything else follows into it on the next plan.
        commands.push({ kind: "createWindow", url: p.url, blockId: p.blockId, sessionId: g.sessionId });
        openingWindow = true;
      }
    }
  }
  if (commands.length) return { mapping, commands, warnings };

  // 4. Arrange each group's tabs: in order, grouped, split as Rex has them. One group per plan,
  // since moving tabs changes the indexes the next group's plan reads.
  for (const g of groups) {
    if (g.status !== "live") continue;
    const cmds = layout(world, mapping, g, opts, warnings);
    if (cmds.length) return { mapping, commands: cmds, warnings };
  }

  // 5. Titles.
  for (const g of groups) {
    if (g.status !== "live") continue;
    const info = groupById.get(mapping.groups[g.sessionId]);
    if (info && info.title !== g.label) commands.push({ kind: "retitle", groupId: info.id, title: g.label });
  }
  if (commands.length) return { mapping, commands, warnings };

  // 6. Groups that share a window follow Rex's session order.
  const move = orderGroups(world, mapping, groups);
  return { mapping, commands: move ? [move] : [], warnings };
}

/** The mapping after a command succeeded. */
export function recordResult(prev: AdapterState, cmd: Command, result: CommandResult, now: number): AdapterState {
  const mapping: AdapterState = structuredClone(prev);
  switch (cmd.kind) {
    case "createWindow":
    case "createTab": {
      const tabId = cmd.kind === "createWindow" ? (result as { tabId: number }).tabId : (result as number);
      mapping.tabs[cmd.blockId] = { tabId, sessionId: cmd.sessionId, url: cmd.url, pulling: { since: now } };
      break;
    }
    case "navigate": {
      const m = mapping.tabs[cmd.blockId];
      if (m) {
        m.url = cmd.url;
        m.pulling = { since: now };
      }
      break;
    }
    case "group":
      mapping.groups[cmd.sessionId] = result as number;
      break;
  }
  return mapping;
}

/**
 * The window a group lives in: its own; else its tabs'; else the window that already shows shared
 * groups (the most of them, the focused one on a tie); else the window the user last focused. Null
 * only when there's no window at all.
 */
export function windowFor(world: World, mapping: AdapterState, g: SessionGroup): number | null {
  const own = world.groups.find((x) => x.id === mapping.groups[g.sessionId]);
  if (own) return own.windowId;
  for (const p of pagesOf(g)) {
    const m = mapping.tabs[p.blockId];
    const t = m && world.tabs.find((x) => x.id === m.tabId);
    if (t) return t.windowId;
  }
  const count = new Map<number, number>();
  for (const gid of Object.values(mapping.groups)) {
    const info = world.groups.find((x) => x.id === gid);
    if (info) count.set(info.windowId, (count.get(info.windowId) ?? 0) + 1);
  }
  if (count.size) {
    const rank = (w: number) => count.get(w)! * 2 + (w === world.focusedWindowId ? 1 : 0);
    return [...count.keys()].sort((a, b) => rank(b) - rank(a))[0];
  }
  return world.focusedWindowId ?? world.windows[0] ?? null;
}

function layout(world: World, mapping: AdapterState, g: SessionGroup, opts: PlanOptions, warnings: string[]): Command[] {
  const windowId = windowFor(world, mapping, g);
  if (windowId === null) return [];
  const tabById = new Map(world.tabs.map((t) => [t.id, t]));
  const pages = pagesOf(g);
  const present = pages.filter((p) => mapping.tabs[p.blockId] && tabById.has(mapping.tabs[p.blockId].tabId)).map((p) => ({ ...p, tabId: mapping.tabs[p.blockId].tabId }));
  if (present.length === 0) return [];
  const ids = present.map((p) => p.tabId);
  const byBlock = new Map(present.map((p) => [p.blockId, p.tabId]));

  // Pairs to split: both halves present. Left is the first in Rex order.
  const pairs: Array<[number, number]> = [];
  if (opts.splitAvailable) {
    present.forEach((p, i) => {
      const other = p.pairWith ? byBlock.get(p.pairWith) : undefined;
      if (other !== undefined && present.findIndex((q) => q.tabId === other) > i) pairs.push([p.tabId, other]);
    });
  }

  const gid: number | null = mapping.groups[g.sessionId] ?? null;
  const all = world.tabs.filter((t) => t.windowId === windowId);
  const info = new Map(all.map((t) => [t.id, t]));
  const ours = new Set(Object.values(mapping.tabs).map((m) => m.tabId));

  const inWindow = ids.every((id) => info.has(id));
  const pos = ids.map((id) => info.get(id)?.index ?? -1);
  const ordered = inWindow && pos.every((p, i) => i === 0 || p > pos[i - 1]);
  const inGroup = gid !== null && ids.every((id) => info.get(id)?.groupId === gid);
  const wantPairs = new Set(pairs.map(([a, b]) => splitKey(a, b)));
  const together = (a: number, b: number) => info.get(a)!.splitViewId !== NONE && info.get(a)!.splitViewId === info.get(b)!.splitViewId;
  const splitOk =
    inWindow &&
    ids.every((id) => {
      const pair = pairs.find(([a, b]) => a === id || b === id);
      return pair ? together(pair[0], pair[1]) : info.get(id)!.splitViewId === NONE;
    });
  if (ordered && inGroup && splitOk) return []; // already right: change nothing

  const cmds: Command[] = [];
  // Undo splits of our tabs that aren't wanted (only when both halves are ours).
  const seen = new Set<number>();
  for (const id of ids) {
    const sv = info.get(id)?.splitViewId ?? NONE;
    if (sv === NONE || seen.has(sv)) continue;
    seen.add(sv);
    const members = all.filter((t) => t.splitViewId === sv).map((t) => t.id);
    if (members.length === 2 && wantPairs.has(splitKey(members[0], members[1])) && ordered && inGroup) continue;
    if (!members.every((m) => ours.has(m))) {
      warnings.push(`A ${g.label} tab is split with a tab that isn't part of the group; leaving that split alone.`);
      continue;
    }
    if (world.splitApi) cmds.push({ kind: "unsplit", splitViewId: sv });
  }
  if (!ordered || !inWindow) {
    // Keep the group where it is: put its tabs, in order, at its first tab's position.
    const at = pos.filter((p) => p >= 0);
    cmds.push({ kind: "move", tabIds: ids, windowId, index: at.length ? Math.min(...at) : -1 });
  }
  if (!ordered || !inWindow || !inGroup) {
    cmds.push({ kind: "group", tabIds: ids, groupId: gid, windowId, sessionId: g.sessionId });
    return cmds; // splits once the tabs are in place
  }
  for (const [a, b] of pairs) if (!together(a, b) && !opts.tried.has(splitKey(a, b))) cmds.push({ kind: "split", tabIds: [a, b], label: g.label });
  return cmds;
}

/** The first move that puts a window's shared groups closer to the model's order, or null. */
function orderGroups(world: World, mapping: AdapterState, groups: SessionGroup[]): Command | null {
  const byWindow = new Map<number, number[]>(); // window → group IDs in model order
  for (const g of groups) {
    const info = world.groups.find((x) => x.id === mapping.groups[g.sessionId]);
    if (info) byWindow.set(info.windowId, [...(byWindow.get(info.windowId) ?? []), info.id]);
  }
  for (const [windowId, gids] of byWindow) {
    const tabs = world.tabs.filter((t) => t.windowId === windowId);
    const span = (gid: number) => {
      const at = tabs.filter((t) => t.groupId === gid).map((t) => t.index);
      return { first: Math.min(...at), last: Math.max(...at), size: at.length };
    };
    for (let i = 1; i < gids.length; i++) {
      const prev = span(gids[i - 1]);
      const cur = span(gids[i]);
      if (cur.first > prev.last) continue;
      // Right after the previous group. It's ahead of that group now, so removing it shifts it left.
      return { kind: "moveGroup", groupId: gids[i], index: prev.last - cur.size + 1 };
    }
  }
  return null;
}

/** Maps unmapped shared groups to existing tab groups with the same title and matching URLs. */
function adopt(world: World, mapping: AdapterState, shared: SessionGroup[]) {
  const missing = shared.filter((g) => g.status === "live" && mapping.groups[g.sessionId] === undefined);
  if (missing.length === 0) return;
  const taken = new Set(Object.values(mapping.groups));
  const mappedTabs = new Set(Object.values(mapping.tabs).map((m) => m.tabId));
  for (const g of missing) {
    const pages = pagesOf(g).filter((p) => p.url && !mapping.tabs[p.blockId]);
    let best: { gid: number; pairs: Array<[string, TabInfo]> } | null = null;
    for (const c of world.groups) {
      if (taken.has(c.id) || c.title !== g.label) continue;
      const free = world.tabs.filter((t) => t.groupId === c.id && !mappedTabs.has(t.id));
      const pairs: Array<[string, TabInfo]> = [];
      for (const p of pages) {
        const i = free.findIndex((t) => t.url === p.url);
        if (i >= 0) pairs.push([p.blockId, free.splice(i, 1)[0]]);
      }
      if (pairs.length && (!best || pairs.length > best.pairs.length)) best = { gid: c.id, pairs };
    }
    if (!best) continue;
    taken.add(best.gid);
    mapping.groups[g.sessionId] = best.gid;
    for (const [blockId, t] of best.pairs) {
      mapping.tabs[blockId] = { tabId: t.id, sessionId: g.sessionId, url: t.url };
      mappedTabs.add(t.id);
    }
  }
}
