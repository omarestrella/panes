// End-to-end: two Helium browsers (separate profiles) share tab groups through a Rex server.
// Uses real sites. Every Rex session it creates is destroyed at the end.
// Prereq: bun run build, and a Panes Rex server (bun run server): E2E_SERVER=<its address>.

import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { chromium, type BrowserContext, type Worker } from "playwright";
import { RexControl } from "../src/protocol/control.ts";
import { serverBase, webSocketTransport } from "../src/core/transport.ts";
import { labelFor } from "../src/core/url.ts";
import { EXTENSION_IDS } from "../src/product.ts";

const ROOT = path.resolve(import.meta.dirname, "..");
const HELIUM = process.env.HELIUM ?? "/Applications/Helium.app/Contents/MacOS/Helium";
const DEV_EXT = path.join(ROOT, "dist/extension-dev");
const STORE_EXT = path.join(ROOT, "dist/extension");
const EXT_ID = EXTENSION_IDS[0];
const RUN = path.join(ROOT, ".demo/ext-e2e");
const PROFILES = { a: path.join(RUN, "helium-a"), b: path.join(RUN, "helium-b"), store: path.join(RUN, "helium-store"), fresh: path.join(RUN, "helium-fresh") };
const SERVER = process.env.E2E_SERVER ?? "";
const BASE = serverBase(SERVER);
if (!BASE) throw new Error("set E2E_SERVER to a Panes Rex server's address (bun run server prints it)");
const SHOTS = path.join(ROOT, ".demo/screenshots");
const HN = "https://news.ycombinator.com/";
const EX = "https://example.com/";
const EXO = "https://example.org/";
for (const d of [DEV_EXT, STORE_EXT]) if (!fs.existsSync(d)) throw new Error(`missing ${d}; run bun run build`);
fs.mkdirSync(SHOTS, { recursive: true });

const step = (m: string) => console.log(`\n▸ ${m}`);
const ok = (m: string) => console.log(`  ✓ ${m}`);
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
let failures = 0;
async function check(name: string, fn: () => Promise<void>) {
  try {
    await fn();
  } catch (e) {
    failures++;
    console.log(`  ✗ ${name}: ${(e as Error).message}`);
  }
}
async function until<T>(what: string, fn: () => Promise<T> | T, ms = 25000): Promise<NonNullable<T>> {
  const end = Date.now() + ms;
  let last: unknown;
  while (Date.now() < end) {
    try {
      const v = await fn();
      if (v) return v as NonNullable<T>;
    } catch (e) {
      last = e;
    }
    await sleep(200);
  }
  throw new Error(`timed out waiting for ${what}${last ? `: ${last}` : ""}`);
}
// This test reads Rex itself, over the same API the extension uses.
const control = new RexControl({ connect: webSocketTransport(`${BASE}/api/control`), client: { kind: "other", name: "panes-e2e", version: "0" } });
control.start();
await until("Rex connection", () => control.state === "open");
const rex = <T = any>(method: string, payload?: unknown) => control.call<T>(method, payload);
// This test's groups are the sessions that appear while it runs; only those are checked and cleaned up.
const sessionIds = async (): Promise<string[]> => (await rex("session.list")).sessions.map((x: any) => x.session_id);
const existing = new Set(await sessionIds());
const sharedSessions = async () => (await sessionIds()).filter((sid) => !existing.has(sid));
// Groups that were on the server before the run (someone's real ones) open in the test browsers too.
const existingLabels = new Set<string>(((await rex("session.list")).sessions ?? []).filter((x: any) => existing.has(x.session_id)).map((x: any) => x.label));
const ours = (titles: string[]) => titles.filter((t) => !existingLabels.has(t));
/** Rex's own view of a group: per window, each page block's label. */
async function rexGroup(sid: string) {
  await rex("session.attach", { session_id: sid });
  const v = await rex("session.view", { session_id: sid });
  return {
    label: v.label as string,
    windows: (v.windows ?? []).map((w: any) => w.layers.flatMap((l: any) => l.blocks.map((b: any) => b.label as string))) as string[][],
  };
}

fs.rmSync(RUN, { recursive: true, force: true });
for (const p of Object.values(PROFILES)) fs.mkdirSync(p, { recursive: true });

const launch = (profile: string, ext: string, x: number) =>
  chromium.launchPersistentContext(profile, {
    executablePath: HELIUM,
    headless: false,
    viewport: null,
    args: [`--disable-extensions-except=${ext}`, `--load-extension=${ext}`, "--window-size=1000,760", `--window-position=${x},40`],
  });

/**
 * Turns on developer mode in the profile. Without it, Helium disables a --load-extension
 * extension the moment it's reloaded (it comes back as a plain unpacked extension:
 * "unsupportedDeveloperExtension"), so reload-on-save would silently drop it.
 */
async function developerMode(ctx: BrowserContext) {
  const page = await ctx.newPage();
  try {
    await page.goto("chrome://extensions");
    await page.evaluate(() => new Promise<void>((res) => (globalThis as any).chrome.developerPrivate.updateProfileConfiguration({ inDeveloperMode: true }, () => res())));
  } finally {
    await page.close();
  }
}

interface GroupState {
  gid: number;
  title: string;
  tabs: Array<{ id: number; url: string; splitViewId: number }>;
}
interface Browser {
  name: string;
  ctx: BrowserContext;
  sw: Worker;
  eval<T>(fn: (arg: any) => T | Promise<T>, arg?: any): Promise<T>;
  group(sid: string): Promise<GroupState | null>;
}
async function browser(name: string, profile: string, x: number): Promise<Browser> {
  const ctx = await launch(profile, DEV_EXT, x);
  await developerMode(ctx);
  const sw = ctx.serviceWorkers().find((w) => w.url().includes(EXT_ID)) ?? (await ctx.waitForEvent("serviceworker"));
  await sw.evaluate((server: string) => (self as any).__panes.setServer(server), SERVER);
  const b: Browser = {
    name,
    ctx,
    sw,
    eval: (fn, arg) => b.sw.evaluate(fn as any, arg) as any,
    group: (sid) =>
      b.sw.evaluate(async (sid: string) => {
        const c = (globalThis as any).chrome;
        const s = await (self as any).__panes.loadState();
        const gid = s.groups[sid];
        if (gid === undefined) return null;
        const g = await c.tabGroups.get(gid).catch(() => null);
        if (!g) return null;
        const tabs = (await c.tabs.query({ groupId: gid })).sort((x: any, y: any) => x.index - y.index);
        return { gid, title: g.title, tabs: tabs.map((t: any) => ({ id: t.id, url: t.url || t.pendingUrl, splitViewId: t.splitViewId ?? -1 })) };
      }, sid),
  };
  await until(`${name} connected`, () => sw.evaluate(() => (self as any).__panes.status.model?.rex.state === "ready"));
  return b;
}
const urlsOf = (g: GroupState | null) => g?.tabs.map((t) => t.url) ?? [];
const splitCount = (g: GroupState) => g.tabs.filter((t, i) => t.splitViewId !== -1 && g.tabs[i + 1]?.splitViewId === t.splitViewId).length;
/** Runs in a browser's service worker: the shared group's tab IDs in order. */
const groupTabIds = async (b: Browser, sid: string) => (await b.group(sid))!.tabs.map((t) => t.id);

let A!: Browser;
let B!: Browser;
let sid = "";
try {
  step("Setup");
  console.log(`  ${execFileSync(HELIUM, ["--version"], { encoding: "utf8" }).trim()}; Rex ${(await rex("server.version")).rex_version} at ${BASE}`);
  A = await browser("A", PROFILES.a, 20);
  B = await browser("B", PROFILES.b, 720);
  ok("two Helium profiles connected to the Rex server");

  step("Share a group from browser A's popup");
  const hn = A.ctx.pages()[0] ?? (await A.ctx.newPage());
  await hn.goto(HN);
  await A.eval(async (url: string) => {
    const c = (globalThis as any).chrome;
    const [t] = await c.tabs.query({ url: `${url}*` });
    const gid = await c.tabs.group({ tabIds: [t.id] });
    await c.tabGroups.update(gid, { title: "Reading" });
  }, HN);
  const popup = await A.ctx.newPage();
  await popup.goto(`chrome-extension://${EXT_ID}/popup.html`);
  await popup.getByRole("switch", { name: "Sync Reading" }).click();
  sid = await until("Rex session", async () => (await sharedSessions())[0]);
  await check("Rex holds the group: one window whose page block is labelled with the URL", async () => {
    const g = await until("label", async () => {
      const x = await rexGroup(sid);
      return x.windows.length === 1 && x.windows[0][0] === HN ? x : null;
    });
    assert.equal(g.label, "Reading");
    ok(`Rex session ${sid.slice(-8)} "${g.label}": ${JSON.stringify(g.windows)}`);
  });
  await check("browser B shows the same group", async () => {
    const g = await until("B group", async () => {
      const x = await B.group(sid);
      return x && x.title === "Reading" && urlsOf(x).join() === HN ? x : null;
    });
    ok(`B: "${g.title}" ${JSON.stringify(urlsOf(g))}`);
  });
  await popup.reload();
  await sleep(500);
  await popup.screenshot({ path: path.join(SHOTS, "ext-popup.png") });
  await popup.close();

  step("A adds a tab to the group");
  await A.eval(
    async ({ sid, url }: any) => {
      const c = (globalThis as any).chrome;
      const s = await (self as any).__panes.loadState();
      const t = await c.tabs.create({ url, active: false });
      await c.tabs.group({ tabIds: [t.id], groupId: s.groups[sid] });
    },
    { sid, url: EX },
  );
  await check("Rex gets a second window; B gets the tab", async () => {
    await until("Rex 2 windows", async () => {
      const x = await rexGroup(sid);
      return x.windows.length === 2 && x.windows[1][0] === EX;
    });
    await until("B 2 tabs", async () => urlsOf(await B.group(sid)).join() === [HN, EX].join());
    ok("Rex: 2 windows; B: [HN, example.com]");
  });

  step("A splits the two tabs");
  await A.eval((ids: number[]) => (globalThis as any).chrome.tabs.createSplit(ids), await groupTabIds(A, sid));
  await check("Rex joins them into one window of two panes; B shows the split", async () => {
    await until("Rex 1 window x2", async () => {
      const x = await rexGroup(sid);
      return x.windows.length === 1 && x.windows[0].join() === [HN, EX].join();
    });
    const g = await until("B split", async () => {
      const x = await B.group(sid);
      return x && splitCount(x) === 1 ? x : null;
    });
    ok(`Rex: one window [HN | example.com]; B split ${g.tabs[0].splitViewId}`);
  });
  await B.ctx.pages().find((p) => p.url().startsWith(HN))?.bringToFront();
  await sleep(800);

  step("B navigates the right-hand page");
  const bRight = (await groupTabIds(B, sid))[1];
  await B.eval((id: number) => (globalThis as any).chrome.tabs.update(id, { url: "https://example.org/" }), bRight);
  await check("Rex records the new URL; A's tab follows", async () => {
    await until("Rex url", async () => (await rexGroup(sid)).windows[0]?.[1] === EXO);
    await until("A url", async () => urlsOf(await A.group(sid))[1] === EXO);
    ok("Rex and A: example.org");
  });

  step("B navigates to a URL too long for a label, then back");
  const LONG = `${EXO}?q=${"panes".repeat(60)}`;
  await B.eval(({ id, url }: any) => (globalThis as any).chrome.tabs.update(id, { url }), { id: bRight, url: LONG });
  await check("Rex labels the page with the URL's key, and A reads the URL from its file", async () => {
    const { label } = await labelFor(LONG);
    await until("Rex key", async () => (await rexGroup(sid)).windows[0]?.[1] === label);
    await until("A long url", async () => urlsOf(await A.group(sid))[1] === LONG);
    ok(`Rex: ${label.slice(0, 24)}…; A: the ${LONG.length}-character URL`);
  });
  await B.eval(({ id, url }: any) => (globalThis as any).chrome.tabs.update(id, { url }), { id: bRight, url: EXO });
  await until("A back", async () => urlsOf(await A.group(sid))[1] === EXO);

  step("A unsplits");
  await A.eval(async (id: number) => {
    const c = (globalThis as any).chrome;
    const t = await c.tabs.get(id);
    await c.tabs.unsplit(t.splitViewId);
  }, (await groupTabIds(A, sid))[0]);
  await check("Rex separates them into two windows; B unsplits", async () => {
    await until("Rex 2 windows", async () => {
      const x = await rexGroup(sid);
      return x.windows.length === 2 && x.windows.map((w) => w[0]).join() === [HN, EXO].join();
    });
    const g = await until("B unsplit", async () => {
      const x = await B.group(sid);
      return x && x.tabs.length === 2 && splitCount(x) === 0 ? x : null;
    });
    ok(`B: ${JSON.stringify(urlsOf(g))}, no split`);
  });

  step("B moves example.org to the front and renames the group");
  await B.eval(
    async ({ ids, sid }: any) => {
      const c = (globalThis as any).chrome;
      const s = await (self as any).__panes.loadState();
      const t0 = await c.tabs.get(ids[0]);
      await c.tabs.move(ids[1], { index: t0.index });
      await c.tabGroups.update(s.groups[sid], { title: "Reading list" });
    },
    { ids: await groupTabIds(B, sid), sid },
  );
  await check("Rex reorders and relabels; A follows", async () => {
    await until("Rex order+label", async () => {
      const x = await rexGroup(sid);
      return x.label === "Reading list" && x.windows.map((w) => w[0]).join() === [EXO, HN].join();
    });
    await until("A order+title", async () => {
      const g = await A.group(sid);
      return g && g.title === "Reading list" && urlsOf(g).join() === [EXO, HN].join();
    });
    ok('Rex and A: "Reading list" [example.org, HN]');
  });

  step("A shares a second group; B moves it in front of the first");
  const other = await A.ctx.newPage();
  await other.goto("https://example.net/");
  await A.eval(async () => {
    const c = (globalThis as any).chrome;
    const [t] = await c.tabs.query({ url: "https://example.net/*" });
    const gid = await c.tabs.group({ tabIds: [t.id] });
    await c.tabGroups.update(gid, { title: "Other" });
  });
  const popup2 = await A.ctx.newPage();
  await popup2.goto(`chrome-extension://${EXT_ID}/popup.html`);
  await popup2.getByRole("switch", { name: "Sync Other" }).click();
  await popup2.close();
  const sid2 = await until("second session", async () => (await sharedSessions()).find((s) => s !== sid));
  const firstIndex = async (b: Browser, s: string) => b.eval(async (gid: number) => Math.min(...(await (globalThis as any).chrome.tabs.query({ groupId: gid })).map((t: any) => t.index)), (await b.group(s))!.gid);
  const rexOrder = async () => (await sessionIds()).filter((x) => x === sid || x === sid2);
  await check("B shows both groups in Rex's order", async () => {
    await until("B has Other", async () => urlsOf(await B.group(sid2)).join() === "https://example.net/");
    await until("B order", async () => (await firstIndex(B, sid)) < (await firstIndex(B, sid2)));
    assert.deepEqual(await rexOrder(), [sid, sid2]);
    ok("Rex and B: Reading list, Other");
  });
  await B.eval(async (gid: number) => (globalThis as any).chrome.tabGroups.move(gid, { index: 0 }), (await B.group(sid2))!.gid);
  await check("Rex reorders its sessions; A follows, splits and all", async () => {
    await until("Rex order", async () => (await rexOrder())[0] === sid2);
    await until("A order", async () => (await firstIndex(A, sid2)) < (await firstIndex(A, sid)));
    await sleep(1000);
    assert.ok((await firstIndex(B, sid2)) < (await firstIndex(B, sid)), "B's move stuck");
    ok("Rex, A and B: Other, Reading list");
  });

  step("B's extension reloads (as bun run dev does on save)");
  const countGroups = (b: Browser) => b.eval(async () => (await (globalThis as any).chrome.tabGroups.query({})).length);
  const countTabs = (b: Browser) => b.eval(async () => (await (globalThis as any).chrome.tabs.query({})).length);
  const before = { groups: await countGroups(B), tabs: await countTabs(B) };
  const oldSw = B.sw;
  await oldSw.evaluate(() => (globalThis as any).chrome.runtime.reload()).catch(() => {});
  await until("B reconnected", async () => {
    const w = B.ctx.serviceWorkers().find((x) => x !== oldSw && x.url().includes(EXT_ID));
    if (!w) return false;
    B.sw = w;
    return w.evaluate(() => (self as any).__panes?.status.model?.rex.state === "ready");
  });
  await check("B keeps its groups and opens no copies", async () => {
    await until("B applied", () => B.sw.evaluate(() => !!(self as any).__panes.status.lastApply));
    await sleep(1500);
    assert.deepEqual({ groups: await countGroups(B), tabs: await countTabs(B) }, before);
    ok(`B: still ${before.groups} groups, ${before.tabs} tabs`);
  });

  step("B's browser restarts (saved tab and group IDs are now stale)");
  await B.ctx.close();
  B = await browser("B", PROFILES.b, 720);
  await check("B opens each shared group exactly once", async () => {
    const titles = await until("B groups back", async () => {
      const t = ours(await B.eval(async () => (await (globalThis as any).chrome.tabGroups.query({})).map((g: any) => g.title).sort()));
      return t.length >= 2 ? t : null;
    });
    await sleep(1500);
    const again = ours(await B.eval(async () => (await (globalThis as any).chrome.tabGroups.query({})).map((g: any) => g.title).sort()));
    assert.deepEqual(again, ["Other", "Reading list"]);
    ok(`B: ${JSON.stringify(titles)}`);
  });

  step("B turns off sync for Other");
  {
    const p = await B.ctx.newPage();
    await p.goto(`chrome-extension://${EXT_ID}/popup.html`);
    const sw = p.getByRole("switch", { name: "Sync Other" });
    assert.equal(await sw.getAttribute("aria-checked"), "true");
    await p.screenshot({ path: path.join(SHOTS, "ext-popup-sync.png") });
    await p.emulateMedia({ colorScheme: "dark" });
    await p.screenshot({ path: path.join(SHOTS, "ext-popup-sync-dark.png") });
    await p.emulateMedia({ colorScheme: "light" });
    await sw.click();
    await check("the session ends; A and B both keep the group and its tab", async () => {
      await until("session gone", async () => !(await sessionIds()).includes(sid2));
      await sleep(1500);
      const kept = (b: Browser) =>
        b.eval(async () => {
          const c = (globalThis as any).chrome;
          const [g] = await c.tabGroups.query({ title: "Other" });
          return g ? (await c.tabs.query({ groupId: g.id })).map((t: any) => t.url || t.pendingUrl) : null;
        });
      assert.deepEqual(await kept(A), ["https://example.net/"]);
      assert.deepEqual(await kept(B), ["https://example.net/"]);
      assert.equal(await B.group(sid2), null, "B no longer maps it to Rex");
      await until("switch off", async () => (await p.getByRole("switch", { name: "Sync Other" }).getAttribute("aria-checked")) === "false");
      ok("Other is a plain group in both browsers, and its switch is off");
    });
    await p.close();
  }

  step("B shares a tab; A opens it beside its other shared group, not in a new window");
  {
    const windowOf = (b: Browser, gid: number) => b.eval(async (g: number) => (await (globalThis as any).chrome.tabGroups.get(g)).windowId, gid);
    const windowCount = (b: Browser) => b.eval(async () => (await (globalThis as any).chrome.windows.getAll({ windowTypes: ["normal"] })).length);
    const readingWindow = await windowOf(A, (await A.group(sid))!.gid);
    const windowsBefore = await windowCount(A);
    const page = await B.ctx.newPage();
    await page.goto("https://example.com/?from-b");
    await B.eval(async () => {
      const c = (globalThis as any).chrome;
      const [t] = await c.tabs.query({ url: "https://example.com/?from-b" });
      const gid = await c.tabs.group({ tabIds: [t.id] });
      await c.tabGroups.update(gid, { title: "From B" });
    });
    const p = await B.ctx.newPage();
    await p.goto(`chrome-extension://${EXT_ID}/popup.html`);
    await p.getByRole("switch", { name: "Sync From B" }).click();
    await p.close();
    const sid3 = await until("B's session", async () => (await sharedSessions()).find((x) => x !== sid && x !== sid2));
    await check("A opens it in the window with Reading list", async () => {
      const g = await until("A has it", async () => A.group(sid3));
      assert.equal(await windowOf(A, g.gid), readingWindow);
      assert.equal(await windowCount(A), windowsBefore, "no new window");
      ok(`A: "From B" opened beside Reading list, in the same window`);
    });
  }

  step("A closes the HN tab, then B closes the last tab");
  const aHn = (await A.group(sid))!.tabs.find((t) => t.url.startsWith(HN))!.id;
  await A.eval((id: number) => (globalThis as any).chrome.tabs.remove(id), aHn);
  await check("Rex drops that page; B closes its tab", async () => {
    await until("Rex 1 window", async () => (await rexGroup(sid)).windows.length === 1);
    await until("B 1 tab", async () => (await B.group(sid))?.tabs.length === 1);
  });
  await B.eval((id: number) => (globalThis as any).chrome.tabs.remove(id), (await groupTabIds(B, sid))[0]);
  await check("closing a group's last tab ends the Rex session; A's group goes too", async () => {
    await until("session gone", async () => !(await sessionIds()).includes(sid));
    await until("A group gone", async () => (await A.group(sid)) === null);
    ok(`session ${sid.slice(-8)} destroyed; both browsers clear`);
  });
} catch (e) {
  failures++;
  console.log(`  ✗ ${(e as Error).message}`);
} finally {
  await A?.ctx.close().catch(() => {});
  await B?.ctx.close().catch(() => {});
}

step("A new browser, set up from the popup");
await check("typing the address finds the server; Connect connects", async () => {
  const c3 = await launch(PROFILES.fresh, DEV_EXT, 40);
  try {
    const p = await c3.newPage();
    await p.goto(`chrome-extension://${EXT_ID}/popup.html`);
    await p.locator("#server-input").fill("");
    const connect = p.getByRole("button", { name: "Connect" });
    assert.equal(await connect.isDisabled(), true);
    await p.locator("#server-input").pressSequentially(SERVER, { delay: 10 });
    await until("found it", async () => (await p.locator("#check").innerText()).includes("ready for Panes"));
    await p.screenshot({ path: path.join(SHOTS, "ext-check-ready.png") });
    assert.equal(await p.locator("#setup").isVisible(), false);
    await connect.click();
    await until("main view", async () => await p.locator("#main").isVisible());
    ok(`popup found the server (${(await p.locator("#state").getAttribute("title")) ?? ""}) and connected`);
  } finally {
    await c3.close();
  }
});

step("Store build: a server that doesn't allow its ID");
await check("popup says what the server needs", async () => {
  const c2 = await launch(PROFILES.store, STORE_EXT, 20);
  try {
    const w = c2.serviceWorkers()[0] ?? (await c2.waitForEvent("serviceworker"));
    const id = new URL(w.url()).host;
    assert.ok(!EXTENSION_IDS.includes(id));
    const p = await c2.newPage();
    await p.goto(`chrome-extension://${id}/popup.html`);
    const connect = p.getByRole("button", { name: "Connect" });
    await p.locator("#server-input").fill(SERVER);
    await until("server answered, Panes not allowed", async () => (await p.locator("#check").innerText()).includes("doesn't allow Panes"));
    assert.equal(await p.locator("#check .copy code").innerText(), `--websocket-origin-pattern ${id}`);
    await p.screenshot({ path: path.join(SHOTS, "ext-check-not-allowed.png") });
    assert.equal(await connect.isDisabled(), true);
    ok("the check tells a server that refuses this ID apart, and names the flag with its own ID");
    await p.locator("#server-input").fill("panes-e2e-nowhere.invalid");
    await until("nothing answered", async () => (await p.locator("#check").innerText()).includes("Nothing answered"));
    await p.screenshot({ path: path.join(SHOTS, "ext-check-unreachable.png") });
    assert.equal(await connect.isDisabled(), true);
    await p.locator("#server-input").fill("not a server");
    await until("invalid", async () => (await p.locator("#check").innerText()).includes("isn't a server address"));
    ok("an address with no server, and one that isn't an address, are each said so; Connect stays off");
    assert.equal(await p.locator("#dev").isVisible(), false);
    ok("store build has no developer section");
  } finally {
    await c2.close();
  }
});

// Leave nothing behind in Rex.
for (const s of await sharedSessions()) {
  try {
    await rex("session.attach", { session_id: s });
    await rex("session.destroy", { session_id: s });
    console.log(`  cleaned up session ${s.slice(-8)}`);
  } catch (e) {
    failures++;
    console.log(`  ✗ couldn't clean up session ${s.slice(-8)}: ${(e as Error).message}`);
  }
}
control.stop();
console.log(`\nScreenshots: ${SHOTS}`);
if (failures) {
  console.log(`\n${failures} check(s) failed`);
  process.exit(1);
}
console.log("\nAll extension checks passed.");
