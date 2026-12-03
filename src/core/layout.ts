// The blocks placed in each window of a Rex session view, in layout order: depth first, the
// "before" side of each split ahead of the "after" side (left to right, top to bottom). A block
// listed in a layer but not placed in its layout isn't visible, so it isn't included.

import type { LayoutNode, SessionView } from "../protocol/types.ts";

export interface PlacedWindow {
  windowId: string;
  label: string;
  blockIds: string[];
}

function leaves(n: LayoutNode | null | undefined, out: string[]) {
  if (!n) return;
  if (n.block_id) out.push(n.block_id);
  else if (n.split) {
    leaves(n.split.before, out);
    leaves(n.split.after, out);
  }
}

export function placedBlocks(view: SessionView): PlacedWindow[] {
  return (view.windows ?? []).flatMap((w) => {
    if (!w.window_id) return [];
    const blockIds: string[] = [];
    for (const l of w.layers ?? []) {
      const listed = new Set((l.blocks ?? []).map((b) => b.block_id));
      const placed: string[] = [];
      leaves(l.layout, placed);
      blockIds.push(...placed.filter((id) => listed.has(id)));
    }
    return [{ windowId: w.window_id, label: w.label ?? "", blockIds }];
  });
}
