import { test } from "node:test";
import assert from "node:assert/strict";
import { FakeChrome } from "./fake-chrome.ts";
import { view } from "./fake.ts";
import { apply, emptyState, type AdapterState } from "../src/extension/applier.ts";
import { beforeWindowFor, planGroupFix, planGroupOrder } from "../src/extension/sync.ts";
import { buildGroup, type Model, type SessionGroup } from "../src/core/model.ts";

const U = (n: string) => `https://example.com/${n}`;

/** A shared group: each inner array is one Rex window (one tab, or two for a split). */
function group(windows: string[][], opts: { sessionId?: string; label?: string; urls?: Record<string, string | null> } = {}): SessionGroup {
  return {
    sessionId: opts.sessionId ?? "session:s",
    label: opts.label ?? "work",
    revision: 1,
    status: "live",
    notes: [],
    tabs: windows.map((blocks, i) => ({ rexWindowId: `window:${i}`, panes: blocks.map((b) => ({ blockId: b, url: opts.urls && b in opts.urls ? opts.urls[b] : U(b) })) })),
  };
}
const model = (...groups: SessionGroup[]): Model => ({ seq: 1, rex: { state: "ready", serverId: "host:inst", version: "test", groups } });
const notReady = (state: "offline" | "loading"): Model => ({ seq: 1, rex: { state } });
const run = (c: FakeChrome, s: AdapterState, m: Model, opts: { now?: number; verify?: boolean } = {}) => apply(c, s, m, opts);

// --- model ---------------------------------------------------------------------------------------

/** view(1) with these labels on its two blocks. */
function labelled(a: string, b: string) {
  const v = view(1) as any;
  const blocks = v.windows[0].layers[0].blocks;
  blocks[0].label = a;
  blocks[1].label = b;
  return v;
}

test("model: a Rex window with two pages is one split tab; a page's URL is its block's label", () => {
  const g = buildGroup(labelled(U("a"), U("b")), () => undefined);
  assert.deepEqual(g.tabs, [{ rexWindowId: "window:w", panes: [{ blockId: "block:a", url: U("a") }, { blockId: "block:b", url: U("b") }] }]);
});

test("model: a long URL's key reads its file; until then the page has no URL", () => {
  const key = "panes:sha256:" + "ab".repeat(32);
  const asked: string[] = [];
  const g = buildGroup(labelled(U("a"), key), (sha) => (asked.push(sha), undefined));
  assert.deepEqual(g.tabs[0].panes[1], { blockId: "block:b", url: null });
  assert.deepEqual(asked, ["ab".repeat(32)]);
  assert.equal(buildGroup(labelled(U("a"), key), () => U("long")).tabs[0].panes[1].url, U("long"));
});

test("model: blocks that aren't pages are left out with a note", () => {
  const g = buildGroup(labelled("zsh", U("b")), () => undefined);
  assert.deepEqual(g.tabs, [{ rexWindowId: "window:w", panes: [{ blockId: "block:b", url: U("b") }] }]);
  assert.match(g.notes.join(), /aren't web pages/);
});

// --- applying the model --------------------------------------------------------------------------

test("opens a group in its own window, splits Rex's two-page windows, and titles the group", async () => {
  const c = new FakeChrome();
  const { state, result } = await run(c, emptyState(), model(group([["a", "b"], ["c"]])));
  assert.equal(c.windows.size, 1, "one new window, as there was none");
  const w = c.inWindow(c.t(state.tabs.a.tabId).windowId);
  assert.equal(w.length, 3);
  assert.deepEqual(w.map((t) => t.url), [U("a"), U("b"), U("c")]);
  assert.ok(w.every((t) => t.groupId === w[0].groupId && t.groupId !== -1));
  assert.ok(w[0].splitViewId !== -1 && w[0].splitViewId === w[1].splitViewId && w[2].splitViewId === -1);
  assert.equal(c.groups.get(w[0].groupId)!.title, "work");
  assert.equal(result.ops.split, 1);
});

test("applying the same model again changes nothing", async () => {
  const c = new FakeChrome();
  const m = model(group([["a", "b"], ["c"]]));
  const a = await run(c, emptyState(), m);
  c.calls = [];
  const b = await run(c, a.state, m);
  assert.deepEqual(c.calls, []);
  assert.ok(Object.values(b.result.ops).every((v) => v === 0));
});

test("a URL change in Rex navigates the tab, which is marked as loading for Rex", async () => {
  const c = new FakeChrome();
  const a = await run(c, emptyState(), model(group([["a"]])), { now: 1000 });
  const tab = a.state.tabs.a.tabId;
  assert.deepEqual(a.state.tabs.a.pulling, { since: 1000 }, "a new tab is loading for Rex too");
  const b = await run(c, a.state, model(group([["a"]], { urls: { a: U("a2") } })), { now: 2000 });
  assert.equal(c.t(tab).url, U("a2"));
  assert.equal(b.state.tabs.a.url, U("a2"));
  assert.deepEqual(b.state.tabs.a.pulling, { since: 2000 });
});

test("a tab still loading (or redirected) keeps its mapping between applies", async () => {
  const c = new FakeChrome();
  const a = await run(c, emptyState(), model(group([["a"]])));
  const tab = a.state.tabs.a.tabId;
  c.t(tab).url = "https://login.example/?next=a"; // a redirect, or the old URL before the new one commits
  c.calls = [];
  const b = await run(c, a.state, model(group([["a"]])));
  assert.equal(b.state.tabs.a.tabId, tab);
  assert.deepEqual(c.calls, [], "no duplicate tab, no navigation");
});

test("a page with no URL yet gets no tab until its URL is known", async () => {
  const c = new FakeChrome();
  const a = await run(c, emptyState(), model(group([["a"], ["b"]], { urls: { b: null } })));
  assert.deepEqual(Object.keys(a.state.tabs), ["a"]);
  const b = await run(c, a.state, model(group([["a"], ["b"]])));
  assert.deepEqual(Object.keys(b.state.tabs).sort(), ["a", "b"]);
});

test("a page that leaves Rex closes its tab; an ended session leaves its tabs as a plain group", async () => {
  const c = new FakeChrome();
  const a = await run(c, emptyState(), model(group([["a"], ["b"]]), group([["x"]], { sessionId: "session:t", label: "other" })));
  const b = await run(c, a.state, model(group([["a"]]), group([["x"]], { sessionId: "session:t", label: "other" })));
  assert.deepEqual(Object.keys(b.state.tabs).sort(), ["a", "x"]);
  const d = await run(c, b.state, model(group([["a"]])));
  assert.deepEqual(Object.keys(d.state.tabs), ["a"]);
  assert.equal(d.state.groups["session:t"], undefined);
  assert.equal(d.result.ops.closed, 0);
  assert.equal(c.tabs.length, 2, "x's tab stays");
});

test("a stale session keeps its tabs as they are", async () => {
  const c = new FakeChrome();
  const a = await run(c, emptyState(), model(group([["a"], ["b"]])));
  const stale = { ...group([["a"]]), status: "stale" as const };
  const b = await run(c, a.state, model(stale));
  assert.equal(b.result.ops.closed, 0);
  assert.equal(c.tabs.length, 2);
});

test("a group the user shared from their own window stays in that window", async () => {
  const c = new FakeChrome();
  const w = c.addForeignWindow([U("mine"), U("a"), U("b")]);
  const [, ta, tb] = c.inWindow(w);
  const gid = await c.group([ta.id, tb.id], null, w);
  c.calls = [];
  const s: AdapterState = { ...emptyState("host:inst"), groups: { "session:s": gid }, tabs: { a: { tabId: ta.id, sessionId: "session:s", url: U("a") }, b: { tabId: tb.id, sessionId: "session:s", url: U("b") } } };
  const r = await run(c, s, model(group([["a"], ["b"]])));
  assert.equal(c.windows.size, 1, "no new window");
  assert.deepEqual(c.calls, ["title work"]);
});

test("a group shared from another browser opens in the window that already shows shared groups", async () => {
  const c = new FakeChrome();
  const mine = c.addForeignWindow([U("a")]);
  const gid = await c.group([c.inWindow(mine)[0].id], null, mine);
  c.addForeignWindow([U("elsewhere")]); // focused, but holds no shared group
  const s: AdapterState = { ...emptyState("host:inst"), groups: { "session:s": gid }, tabs: { a: { tabId: c.inWindow(mine)[0].id, sessionId: "session:s", url: U("a") } } };
  c.calls = [];
  const r = await run(c, s, model(group([["a"]]), group([["n1"], ["n2"]], { sessionId: "session:n", label: "new" })));
  assert.equal(c.windows.size, 2, "no new window");
  assert.deepEqual(c.inWindow(mine).map((t) => t.url), [U("a"), U("n1"), U("n2")]);
  assert.equal(c.groups.get(r.state.groups["session:n"])!.windowId, mine);
});

test("with no shared groups open, a group opens in the focused window", async () => {
  const c = new FakeChrome();
  c.addForeignWindow([U("one")]);
  const focused = c.addForeignWindow([U("two")]);
  await run(c, emptyState("host:inst"), model(group([["a"]])));
  assert.equal(c.windows.size, 2, "no new window");
  assert.deepEqual(c.inWindow(focused).map((t) => t.url), [U("two"), U("a")]);
});

test("without the Split View API, splits show as separate tabs with a warning", async () => {
  const c = new FakeChrome({ split: false });
  const r = await run(c, emptyState(), model(group([["a", "b"]])));
  assert.deepEqual(c.tabs.map((t) => t.url).sort(), [U("a"), U("b")]);
  assert.equal(new Set(c.tabs.map((t) => t.groupId)).size, 1, "one group");
  assert.ok(c.tabs.every((t) => t.groupId !== -1 && t.splitViewId === -1), "grouped, not split");
  assert.match(r.result.warnings.join(), /no Split View API/);
});

test("until the core is ready, nothing is touched and the mapping is kept", async () => {
  const c = new FakeChrome();
  const a = await run(c, emptyState(), model(group([["a"]])));
  for (const state of ["offline", "loading"] as const) {
    c.calls = [];
    const r = await run(c, a.state, notReady(state));
    assert.deepEqual(c.calls, [], state);
    assert.deepEqual(r.state, a.state, `${state}: mapping kept`);
    assert.ok(r.result.skipped, state);
  }
  // Back to ready: the same tabs, nothing reopened.
  c.calls = [];
  await run(c, a.state, model(group([["a"]])));
  assert.deepEqual(c.calls, []);
});

// --- the user's changes become ops ---------------------------------------------------------------

async function shown(windows: string[][]) {
  const c = new FakeChrome();
  const g = group(windows);
  const { state } = await run(c, emptyState(), model(g));
  const gid = state.groups["session:s"];
  const tabs = () => c.tabs.filter((t) => t.groupId === gid).map((t) => ({ tabId: t.id, index: c.index(t.id), splitViewId: t.splitViewId }));
  return { c, g, state, tabs, tab: (b: string) => state.tabs[b].tabId };
}

test("nothing to do when Chrome matches Rex", async () => {
  const { g, state, tabs } = await shown([["a", "b"], ["c"]]);
  assert.equal(planGroupFix(g, tabs(), state, true), null);
});

test("splitting two tabs in Chrome joins their pages in one Rex window", async () => {
  const { c, g, state, tabs, tab } = await shown([["a"], ["b"]]);
  await c.createSplit!([tab("a"), tab("b")]);
  assert.deepEqual(planGroupFix(g, tabs(), state, true), { kind: "split", sessionId: "session:s", blockId: "b", anchorBlockId: "a" });
});

test("unsplitting in Chrome moves the right-hand page to its own Rex window", async () => {
  const { c, g, state, tabs, tab } = await shown([["a", "b"]]);
  await c.unsplit!(c.t(tab("a")).splitViewId);
  assert.deepEqual(planGroupFix(g, tabs(), state, true), { kind: "unsplit", sessionId: "session:s", blockId: "b" });
  assert.equal(planGroupFix(g, tabs(), state, false), null, "no split API: splits aren't Chrome's to judge");
});

test("reordering tabs in Chrome reorders Rex's windows, keeping split pairs together", async () => {
  const { c, g, state, tabs, tab } = await shown([["a", "b"], ["c"]]);
  // Move c to the front.
  const ct = c.t(tab("c"));
  c.tabs = [ct, ...c.tabs.filter((t) => t !== ct)];
  assert.deepEqual(planGroupFix(g, tabs(), state, true), { kind: "reorder", sessionId: "session:s", rexWindowIds: ["window:1", "window:0"] });
});

test("a tab the user adds to a shared group goes before the next shared tab's Rex window", async () => {
  const { c, g, state, tabs, tab } = await shown([["a"], ["b"]]);
  const w = c.t(tab("a")).windowId;
  const id = await c.createTab(w, U("new"));
  const nt = c.t(id);
  c.tabs = c.tabs.filter((t) => t !== nt);
  c.tabs.splice(c.tabs.indexOf(c.t(tab("b"))), 0, nt); // between a and b
  nt.groupId = c.t(tab("a")).groupId;
  assert.equal(beforeWindowFor(g, tabs(), state, id), "window:1");
  assert.equal(planGroupFix(g, tabs(), state, true), null, "unmapped tabs don't count as a reorder");
});

// --- order of groups -----------------------------------------------------------------------------

test("groups in one window follow Rex's session order, moving whole groups", async () => {
  const c = new FakeChrome();
  const A = group([["a1", "a2"]], { sessionId: "session:A", label: "A" });
  const B = group([["b1"]], { sessionId: "session:B", label: "B" });
  const a = await run(c, emptyState(), model(A, B));
  const w = c.t(a.state.tabs.a1.tabId).windowId;
  const order = () => c.inWindow(w).map((t) => c.groups.get(t.groupId)?.title);
  assert.deepEqual(order(), ["A", "A", "B"]);
  c.calls = [];
  const b = await run(c, a.state, model(B, A)); // someone moved B first
  assert.deepEqual(order(), ["B", "A", "A"]);
  assert.equal(b.result.ops.reordered, 1);
  assert.deepEqual(c.calls.length, 1, "one whole-group move, no tab moves");
  assert.match(c.calls[0], /^moveGroup /);
  c.calls = [];
  await run(c, b.state, model(B, A));
  assert.deepEqual(c.calls, [], "already in order");
  await run(c, b.state, model(A, B), undefined);
  assert.deepEqual(order(), ["A", "A", "B"]);
});

test("moving a group in Chrome asks Rex to reorder the groups in that window", () => {
  const order = ["session:A", "session:B", "session:C"];
  assert.equal(planGroupOrder(order, [{ sessionId: "session:A", firstIndex: 1 }, { sessionId: "session:B", firstIndex: 4 }]), null);
  assert.deepEqual(planGroupOrder(order, [{ sessionId: "session:A", firstIndex: 5 }, { sessionId: "session:C", firstIndex: 2 }]), { kind: "reorderGroups", sessionIds: ["session:C", "session:A"] });
  assert.equal(planGroupOrder(order, [{ sessionId: "session:B", firstIndex: 0 }]), null, "one group has no order");
});

// --- restarts and reloads ------------------------------------------------------------------------

test("after a browser restart, the restored groups are adopted instead of opened again", async () => {
  const c = new FakeChrome();
  const A = group([["a1", "a2"], ["a3"]], { sessionId: "session:A", label: "A" });
  const B = group([["b1"]], { sessionId: "session:B", label: "B" });
  const first = await run(c, emptyState("host:inst"), model(A, B));
  c.restart(); // every ID changes; the saved mapping now points at nothing (or at the wrong tabs)
  c.calls = [];
  const after = await run(c, first.state, model(A, B), { verify: true });
  assert.equal(c.tabs.length, 4, "no new tabs");
  assert.deepEqual(c.calls.filter((x) => /^(create|window|group|remove)/.test(x)), []);
  assert.equal(new Set(Object.values(after.state.groups)).size, 2);
  for (const [b, m] of Object.entries(after.state.tabs)) assert.equal(c.t(m.tabId).url, U(b), `${b} mapped to its own tab`);
});

test("a saved tab ID that now belongs to another tab is not trusted", async () => {
  const c = new FakeChrome();
  const first = await run(c, emptyState("host:inst"), model(group([["a"]])));
  const tab = first.state.tabs.a.tabId;
  c.t(tab).url = "https://elsewhere.example/"; // the ID now shows some other page
  c.t(tab).groupId = -1;
  const after = await run(c, first.state, model(group([["a"]])), { verify: true });
  assert.notEqual(after.state.tabs.a.tabId, tab);
  assert.equal(c.t(tab).url, "https://elsewhere.example/", "the stranger's tab is left alone");
});

test("of several same-titled groups, the one whose tabs match is adopted; the rest are left alone", async () => {
  const c = new FakeChrome();
  const w = c.addForeignWindow([U("zzz"), U("a"), U("b")]);
  const [z, a, b] = c.inWindow(w);
  const g1 = await c.group([z.id], null, w);
  const g2 = await c.group([a.id, b.id], null, w);
  c.groups.get(g1)!.title = c.groups.get(g2)!.title = "work";
  const r = await run(c, emptyState("host:inst"), model(group([["a"], ["b"]])), { verify: true });
  assert.equal(r.state.groups["session:s"], g2);
  assert.equal(c.t(z.id).groupId, g1);
  assert.equal(c.tabs.length, 3);
});

test("if a Chrome call fails part way, what was already done is recorded", async () => {
  const c = new FakeChrome();
  const created: number[] = [];
  const createTab = c.createTab.bind(c);
  let n = 0;
  c.createTab = async (w, url) => {
    if (++n === 2) throw new Error("Tabs cannot be edited right now");
    const id = await createTab(w, url);
    created.push(id);
    return id;
  };
  const r = await run(c, emptyState(), model(group([["a"], ["b"], ["c"]])));
  assert.match(r.result.warnings.join(), /Couldn't finish updating tabs: Tabs cannot be edited/);
  assert.equal(r.state.tabs.a?.tabId !== undefined, true, "the first window's tab is recorded");
  for (const id of created) assert.ok(Object.values(r.state.tabs).some((m) => m.tabId === id), `tab ${id} recorded`);
  // The next apply finishes the job without reopening what exists.
  const again = await run(c, r.state, model(group([["a"], ["b"], ["c"]])));
  assert.equal(c.tabs.length, 3);
  assert.deepEqual(Object.keys(again.state.tabs).sort(), ["a", "b", "c"]);
});
