// Changes the browser asks the core to make in Rex.

export type Op =
  | { kind: "createGroup"; label?: string; tabs: string[][] }
  | { kind: "addTab"; sessionId: string; url: string; beforeRexWindowId?: string | null }
  | { kind: "closePane"; sessionId: string; blockId: string }
  | { kind: "navigate"; sessionId: string; blockId: string; url: string }
  | { kind: "split"; sessionId: string; blockId: string; anchorBlockId: string }
  | { kind: "unsplit"; sessionId: string; blockId: string }
  | { kind: "reorder"; sessionId: string; rexWindowIds: string[] }
  | { kind: "rename"; sessionId: string; label: string }
  /** Stop sharing a group: its session ends, and every browser keeps the tabs as a group of its own. */
  | { kind: "unshare"; sessionId: string }
  /** The groups in the order the user wants them (a subset keeps the others where they are). */
  | { kind: "reorderGroups"; sessionIds: string[] };

export type OpResult =
  | { kind: "createGroup"; sessionId: string; tabs: Array<{ rexWindowId: string; blockIds: string[] }> }
  | { kind: "addTab" | "unsplit"; rexWindowId: string; blockId: string }
  | { kind: "done" };

/**
 * The full order of the groups after a reorderGroups op: the groups it names take the places those
 * groups had, in its order; the rest stay put. (A browser only sees the groups in one window.)
 */
export function groupOrder(current: string[], wanted: string[]): string[] {
  const named = new Set(wanted.filter((s) => current.includes(s)));
  const queue = wanted.filter((s) => named.has(s));
  return current.map((s) => (named.has(s) ? queue.shift()! : s));
}
