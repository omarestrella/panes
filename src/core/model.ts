// What the core gives the browser. Each Rex session on the Panes server is a tab group; each Rex
// window is a tab, or a split of two tabs when the window holds two pages; each page is a terminal
// block whose label holds its URL. Blocks that aren't pages (a terminal someone opened by hand) are
// left out, with a note.

import type { SessionView, ViewBlock } from "../protocol/types.ts";
import { placedBlocks } from "./layout.ts";
import { readLabel } from "./url.ts";

export interface ModelPane {
  blockId: string;
  /** null while a long URL's file is being read. */
  url: string | null;
}

export interface ModelTab {
  rexWindowId: string;
  /** One pane, or two for a split. */
  panes: ModelPane[];
}

export interface SessionGroup {
  sessionId: string;
  label: string;
  revision: number;
  status: "live" | "stale" | "missing" | "destroyed" | "attaching" | "waiting" | "error";
  tabs: ModelTab[];
  notes: string[];
}

/**
 * The link to Rex. Groups exist only when it's ready: a model without a complete group list can't
 * express one, so a browser never mistakes "not loaded yet" for "every group was closed".
 */
export type RexLink =
  | { state: "offline" }
  | { state: "loading" }
  | { state: "ready"; serverId: string; version: string; groups: SessionGroup[] };

export interface Model {
  rex: RexLink;
  seq: number;
}

/** The groups, or none unless the core is ready. */
export const groupsOf = (m: Model | null | undefined): SessionGroup[] => (m?.rex.state === "ready" ? m.rex.groups : []);

export const TERMINAL = "com.superlogical.terminal";

/** A block's page, if it is one. `long` asks for a long URL's file to be read. */
export function pageOf(b: ViewBlock | undefined, long: (sha: string) => string | undefined): { url: string | null } | null {
  if (!b || b.creator_name !== TERMINAL) return null;
  const l = readLabel(b.label);
  if (!l) return null;
  return { url: "url" in l ? l.url : (long(l.sha) ?? null) };
}

/** A session's web pages (their block IDs), and how many blocks it has in all. Pages are what Panes
 * syncs; any other block, such as a terminal in a regular Rex session, is left alone. */
export function pagesIn(view: SessionView): { pages: string[]; blocks: number } {
  const all = (view.windows ?? []).flatMap((w) => (w.layers ?? []).flatMap((l) => l.blocks ?? []));
  return { pages: all.filter((b) => b.block_id && pageOf(b, () => undefined)).map((b) => b.block_id!), blocks: all.length };
}

export function buildGroup(view: SessionView, long: (sha: string) => string | undefined): Omit<SessionGroup, "status"> {
  const blocks = new Map<string, ViewBlock>();
  for (const w of view.windows ?? []) for (const l of w.layers ?? []) for (const b of l.blocks ?? []) if (b.block_id) blocks.set(b.block_id, b);
  const tabs: ModelTab[] = [];
  const notes: string[] = [];
  for (const w of placedBlocks(view)) {
    const wname = w.label || w.windowId.slice(-8);
    const panes = w.blockIds.flatMap((blockId) => {
      const p = pageOf(blocks.get(blockId), long);
      return p ? [{ blockId, url: p.url }] : [];
    });
    if (panes.length < w.blockIds.length) notes.push(`"${wname}" has Rex panes that aren't web pages; they don't appear in the browser.`);
    if (panes.length === 0) continue;
    if (panes.length <= 2) tabs.push({ rexWindowId: w.windowId, panes });
    else {
      notes.push(`"${wname}" has ${panes.length} pages; a browser split holds two, so each opens as its own tab.`);
      for (const p of panes) tabs.push({ rexWindowId: w.windowId, panes: [p] });
    }
  }
  return { sessionId: view.session_id ?? "", label: view.label ?? "", revision: view.revision, tabs, notes };
}
