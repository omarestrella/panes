import { test } from "node:test";
import assert from "node:assert/strict";
import { placedBlocks } from "../src/core/layout.ts";
import { view } from "./fake.ts";

test("each window's placed blocks, before side of a split first", () => {
  const v: any = view(1);
  assert.deepEqual(placedBlocks(v).map((w) => w.blockIds), [["block:a", "block:b"]]);
  const s = v.windows[0].layers[0].layout.split;
  [s.before, s.after] = [s.after, s.before];
  assert.deepEqual(placedBlocks(v)[0].blockIds, ["block:b", "block:a"]);
});

test("a block not placed in the layout, or placed but not listed, isn't included", () => {
  const v: any = view(1);
  v.windows[0].layers[0].blocks.push({ block_id: "block:z", label: "stray", creator_name: "com.superlogical.terminal" });
  v.windows[0].layers[0].blocks = v.windows[0].layers[0].blocks.filter((b: any) => b.block_id !== "block:b");
  assert.deepEqual(placedBlocks(v)[0].blockIds, ["block:a"]);
});
