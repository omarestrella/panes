// Turns what the user did to a shared group in this browser into Rex ops. Pure: it compares
// Chrome's current state with the core's model and the adapter's mapping, so changes the adapter
// itself made (which already match the model) produce no ops.

import type { SessionGroup } from "../core/model.ts";
import type { Op } from "../core/ops.ts";
import { NONE, pagesOf, type AdapterState } from "./applier.ts";

export interface GroupTab {
  tabId: number;
  index: number;
  splitViewId: number;
}

/** blockId for a tab, if the tab is one of ours. */
export function blockOf(state: AdapterState, tabId: number): string | null {
  for (const [b, m] of Object.entries(state.tabs)) if (m.tabId === tabId) return b;
  return null;
}

/** The shared session a tab group belongs to. */
export function sessionOfGroup(state: AdapterState, groupId: number): string | null {
  for (const [sid, gid] of Object.entries(state.groups)) if (gid === groupId) return sid;
  return null;
}

/**
 * One op that brings Rex closer to how the user arranged the group's tabs, or null if Rex
 * already matches. Splits first, then order; call again after each op's model arrives.
 */
export function planGroupFix(g: SessionGroup, tabs: GroupTab[], state: AdapterState, splitAvailable: boolean): Op | null {
  const sorted = [...tabs].sort((a, b) => a.index - b.index);
  const mapped = sorted.map((t) => ({ ...t, blockId: blockOf(state, t.tabId) })).filter((t): t is GroupTab & { blockId: string } => !!t.blockId);
  const pages = pagesOf(g);
  const page = new Map(pages.map((p) => [p.blockId, p]));
  const known = mapped.filter((t) => page.has(t.blockId));

  if (splitAvailable) {
    // Two of our tabs split together in Chrome, but not one Rex window: join them.
    const bySplit = new Map<number, typeof known>();
    for (const t of known) if (t.splitViewId !== NONE) bySplit.set(t.splitViewId, [...(bySplit.get(t.splitViewId) ?? []), t]);
    for (const pair of bySplit.values()) {
      if (pair.length !== 2) continue;
      const [left, right] = pair;
      if (page.get(left.blockId)!.pairWith !== right.blockId) return { kind: "split", sessionId: g.sessionId, blockId: right.blockId, anchorBlockId: left.blockId };
    }
    // A Rex split whose two tabs are no longer split together in Chrome: separate them.
    for (const p of pages) {
      if (!p.pairWith) continue;
      const a = known.find((t) => t.blockId === p.blockId);
      const b = known.find((t) => t.blockId === p.pairWith);
      if (!a || !b) continue;
      const together = a.splitViewId !== NONE && a.splitViewId === b.splitViewId;
      // Unsplit the right-hand page (the second in Rex order).
      if (!together && pages.indexOf(p) > pages.findIndex((q) => q.blockId === p.pairWith)) return { kind: "unsplit", sessionId: g.sessionId, blockId: p.blockId };
    }
  }

  // Window order: Chrome's order of our tabs, by the Rex window each belongs to.
  const chromeOrder: string[] = [];
  for (const t of known) {
    const w = page.get(t.blockId)!.rexWindowId;
    if (chromeOrder[chromeOrder.length - 1] !== w && !chromeOrder.includes(w)) chromeOrder.push(w);
  }
  const rexOrder = g.tabs.map((t) => t.rexWindowId).filter((w, i, a) => a.indexOf(w) === i && chromeOrder.includes(w));
  if (chromeOrder.join() !== rexOrder.join()) {
    // Windows Chrome doesn't show keep their place at the front; the shown ones follow in Chrome's order.
    return { kind: "reorder", sessionId: g.sessionId, rexWindowIds: chromeOrder };
  }
  return null;
}

/** Where a tab the user added to a shared group goes in Rex: before the next shared tab's window. */
export function beforeWindowFor(g: SessionGroup, tabs: GroupTab[], state: AdapterState, tabId: number): string | null {
  const sorted = [...tabs].sort((a, b) => a.index - b.index);
  const me = sorted.findIndex((t) => t.tabId === tabId);
  const page = new Map(pagesOf(g).map((p) => [p.blockId, p]));
  for (const t of sorted.slice(me + 1)) {
    const b = blockOf(state, t.tabId);
    if (b && page.has(b)) return page.get(b)!.rexWindowId;
  }
  return null;
}

/**
 * A reorderGroups op if the user put this window's shared groups in a different order from Rex's,
 * else null. `windowGroups` are the window's shared groups with their first tab's index.
 */
export function planGroupOrder(modelOrder: string[], windowGroups: Array<{ sessionId: string; firstIndex: number }>): Op | null {
  const here = new Set(windowGroups.map((g) => g.sessionId));
  const rex = modelOrder.filter((s) => here.has(s));
  const chrome = [...windowGroups].sort((a, b) => a.firstIndex - b.firstIndex).map((g) => g.sessionId).filter((s) => rex.includes(s));
  if (chrome.length < 2 || chrome.every((s, i) => s === rex[i])) return null;
  return { kind: "reorderGroups", sessionIds: chrome };
}
