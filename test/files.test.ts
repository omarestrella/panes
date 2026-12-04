import { expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { parseTar } from "nanotar";
import { fileText, urlTar } from "../src/core/files.ts";

const SHA = "a".repeat(64);
const urlOf = (n: number) => `https://example.com/?q=${"x".repeat(n - 24)}`;

test("a long URL's tar holds ~/.panes/urls/<sha>, private to the user, and reads back", () => {
  const url = urlOf(3000);
  const t = urlTar(SHA, url);
  const items = parseTar(t.slice());
  expect(items.map((i) => [i.name, i.type, i.attrs?.mode])).toEqual([
    [".panes/", "directory", "0000700"],
    [".panes/urls/", "directory", "0000700"],
    [`.panes/urls/${SHA}`, "file", "0000600"],
  ]);
  expect(fileText(t)).toBe(url);
});

// 3 headers plus 8,704 bytes of data fill a 10 KiB record exactly: without our padding there'd be
// no end-of-archive blocks.
for (const n of [24, 8193, 8704, 64 * 1024]) {
  test(`a ${n}-byte URL makes a complete archive that tar reads`, () => {
    const url = urlOf(n);
    const t = urlTar(SHA, url);
    expect(t.length % 512).toBe(0);
    expect(t.subarray(t.length - 1024).every((b) => b === 0)).toBe(true);
    expect(fileText(t)).toBe(url);

    const dir = mkdtempSync(path.join(tmpdir(), "panes-tar-"));
    try {
      writeFileSync(path.join(dir, "u.tar"), t);
      const r = Bun.spawnSync(["tar", "-xOf", path.join(dir, "u.tar"), `.panes/urls/${SHA}`]);
      expect(r.exitCode).toBe(0);
      expect(r.stdout.toString()).toBe(url);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
}

test("reading a tar that's a view into a larger buffer still finds the file", () => {
  const url = urlOf(100);
  const t = urlTar(SHA, url);
  const big = new Uint8Array(t.length + 4096);
  big.set(t, 4096);
  expect(fileText(big.subarray(4096) as Uint8Array<ArrayBuffer>)).toBe(url);
});
