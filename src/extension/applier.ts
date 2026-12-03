// Brings this browser's tabs in line with the core's model: plans (reconcile.ts), runs the
// commands, looks again, and repeats until Chrome matches. The planning is pure; this file only
// carries out its commands and records what they made.

import type { Model } from "../core/model.ts";
import { emptyState, plan, recordResult, splitKey, type AdapterState, type Command, type CommandResult, type World } from "./reconcile.ts";

export { emptyState, NONE, pagesOf, type AdapterState, type TabInfo, type TabMapping, type World } from "./reconcile.ts";

/** The slice of chrome.* the applier uses. Injected so tests can run against a fake. */
export interface ChromeApi {
  snapshot(): Promise<World>;
  createWindow(url: string): Promise<{ windowId: number; tabId: number }>;
  createTab(windowId: number, url: string): Promise<number>;
  navigate(tabId: number, url: string): Promise<void>;
  removeTabs(tabIds: number[]): Promise<void>;
  moveTabs(tabIds: number[], windowId: number, index: number): Promise<void>;
  group(tabIds: number[], groupId: number | null, windowId: number): Promise<number>;
  updateGroup(groupId: number, title: string): Promise<void>;
  /** Moves a whole group so its first tab ends up at index. Keeps its split views (measured on Helium 0.22.6.1). */
  moveGroup(groupId: number, index: number): Promise<void>;
  /** Undefined when the browser has no Split View API. */
  createSplit?: (tabIds: [number, number]) => Promise<number>;
  unsplit?: (splitViewId: number) => Promise<void>;
}

export interface ApplyOptions {
  /** Pretend the Split View API is missing (for exercising the fallback). */
  disableSplit?: boolean;
  now?: number;
  /** The saved IDs may be from an earlier browser session: check them (see PlanOptions.verify). */
  verify?: boolean;
}

export interface ApplyResult {
  ops: { created: number; closed: number; navigated: number; moved: number; grouped: number; split: number; unsplit: number; retitled: number; reordered: number };
  warnings: string[];
  notes: string[];
  skipped?: string;
  splitAvailable: boolean;
}

/** A plan that never settles (Chrome refusing a change it reports as needed) stops here. */
const MAX_PLANS = 100;

const COUNTS: Record<Command["kind"], keyof ApplyResult["ops"]> = {
  createWindow: "created",
  createTab: "created",
  close: "closed",
  navigate: "navigated",
  move: "moved",
  group: "grouped",
  split: "split",
  unsplit: "unsplit",
  retitle: "retitled",
  moveGroup: "reordered",
};

function run(api: ChromeApi, c: Command): Promise<CommandResult> {
  switch (c.kind) {
    case "createWindow":
      return api.createWindow(c.url);
    case "createTab":
      return api.createTab(c.windowId, c.url);
    case "navigate":
      return api.navigate(c.tabId, c.url);
    case "close":
      return api.removeTabs([c.tabId]);
    case "move":
      return api.moveTabs(c.tabIds, c.windowId, c.index);
    case "group":
      return api.group(c.tabIds, c.groupId, c.windowId);
    case "split":
      return api.createSplit!(c.tabIds);
    case "unsplit":
      return api.unsplit!(c.splitViewId);
    case "retitle":
      return api.updateGroup(c.groupId, c.title);
    case "moveGroup":
      return api.moveGroup(c.groupId, c.index);
  }
}

export async function apply(api: ChromeApi, prev: AdapterState, model: Model, opts: ApplyOptions = {}): Promise<{ state: AdapterState; result: ApplyResult }> {
  const now = opts.now ?? Date.now();
  const result: ApplyResult = {
    ops: { created: 0, closed: 0, navigated: 0, moved: 0, grouped: 0, split: 0, unsplit: 0, retitled: 0, reordered: 0 },
    warnings: [],
    notes: [],
    splitAvailable: !!api.createSplit && !!api.unsplit && !opts.disableSplit,
  };
  if (!result.splitAvailable) {
    result.warnings.push(opts.disableSplit ? "Split View is turned off for testing; splits show as separate tabs." : "This browser has no Split View API; splits show as separate tabs.");
  }
  // Only a ready model has a complete group list. Anything else leaves tabs and the mapping as
  // they are: "not loaded yet" must never read as "every group was closed".
  if (model.rex.state !== "ready") {
    result.skipped = model.rex.state === "offline" ? "The connection to Rex is down; leaving tabs as they are." : "Still loading from Rex; leaving tabs as they are.";
    return { state: structuredClone(prev), result };
  }
  const { serverId, groups } = model.rex;
  result.notes = groups.flatMap((g) => g.notes.map((n) => `${g.label}: ${n}`));
  let mapping: AdapterState = prev.serverId === serverId ? structuredClone(prev) : emptyState(serverId);

  // Every command's effect is recorded as soon as Chrome makes it: if a call fails part way, the
  // next apply must not open the same tabs again, or take a group it created for the user's own.
  const warnings = new Set<string>();
  const tried = new Set<string>();
  try {
    for (let i = 0; ; i++) {
      if (i === MAX_PLANS) {
        warnings.add("Couldn't get the tabs to match Rex; stopped trying for now.");
        break;
      }
      const p = plan(groups, mapping, await api.snapshot(), { verify: opts.verify && i === 0, splitAvailable: result.splitAvailable, tried });
      mapping = p.mapping;
      for (const w of p.warnings) warnings.add(w);
      if (p.commands.length === 0) break;
      for (const c of p.commands) {
        if (c.kind === "split") {
          tried.add(splitKey(...c.tabIds));
          try {
            await run(api, c);
          } catch (e) {
            warnings.add(`Couldn't split two ${c.label} tabs: ${(e as Error).message}`);
            continue;
          }
        } else {
          mapping = recordResult(mapping, c, await run(api, c), now);
        }
        result.ops[COUNTS[c.kind]]++;
      }
    }
  } catch (e) {
    warnings.add(`Couldn't finish updating tabs: ${(e as Error).message}`);
  }
  result.warnings.push(...warnings);
  return { state: mapping, result };
}
