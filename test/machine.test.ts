// The extension's state machine: events in, state and effects out.
import { test } from "node:test";
import assert from "node:assert/strict";
import { initialState, step, type Effect, type Event, type SyncState } from "../src/extension/machine.ts";
import { emptyState, type AdapterState, type World } from "../src/extension/reconcile.ts";
import type { Model, SessionGroup } from "../src/core/model.ts";

const U = (n: string) => `https://example.com/${n}`;
const group = (windows: string[][], sessionId = "session:s", label = "work"): SessionGroup => ({
  sessionId,
  label,
  revision: 1,
  status: "live",
  notes: [],
  tabs: windows.map((blocks, i) => ({ rexWindowId: `window:${i}`, panes: blocks.map((b) => ({ blockId: b, url: U(b) })) })),
});
const model = (seq: number, ...groups: SessionGroup[]): Model => ({ seq, rex: { state: "ready", serverId: "host:inst", version: "test", groups } });

/** A world with one window (1) and these tabs: [id, url, groupId, splitViewId?]. */
function world(tabs: Array<[number, string, number, number?]>, groups: Array<[number, string]> = []): World {
  return {
    windows: [1],
    focusedWindowId: 1,
    tabs: tabs.map(([id, url, groupId, sv], index) => ({ id, windowId: 1, index, url, groupId, splitViewId: sv ?? -1, active: index === tabs.length - 1 })),
    groups: groups.map(([id, title]) => ({ id, windowId: 1, title })),
    splitApi: true,
  };
}

/** Session s shown as group 7: blocks a and b in tabs 10 and 11. */
const mapped = (): AdapterState => ({
  ...emptyState("host:inst"),
  groups: { "session:s": 7 },
  tabs: { a: { tabId: 10, sessionId: "session:s", url: U("a") }, b: { tabId: 11, sessionId: "session:s", url: U("b") } },
});
const shown = (): SyncState => ({ ...initialState(mapped(), false), applied: model(1, group([["a"], ["b"]])) });
const W = () =>
  world(
    [
      [10, U("a"), 7],
      [11, U("b"), 7],
    ],
    [[7, "work"]],
  );

const ops = (effects: Effect[]) => effects.filter((e): e is Extract<Effect, { kind: "op" }> => e.kind === "op").map((e) => e.op);
const run = (s: SyncState, w: World, ...evs: Event[]) => evs.reduce<{ state: SyncState; effects: Effect[] }>((acc, ev) => step(acc.state, ev, w), { state: s, effects: [] });

test("a model is applied, and the applied one becomes what the user's changes are judged against", () => {
  const m = model(1, group([["a"], ["b"]]));
  const a = step(initialState(emptyState(), true), { type: "model", model: m }, W());
  assert.deepEqual(a.effects.map((e) => e.kind), ["apply"]);
  const b = step(a.state, { type: "applied", model: m, mapping: mapped() }, W());
  assert.equal(b.state.applied, m);
  assert.equal(b.state.verify, false);
  assert.deepEqual(b.effects, [{ kind: "verified" }], "saved IDs are checked once per browser session");
});

test("a model published before an op finished is never applied", () => {
  const s = shown();
  const done = step(s, { type: "opDone", op: { kind: "rename", sessionId: "session:s", label: "x" }, ctx: { kind: "plain" }, result: { kind: "done" }, seq: 4 }, W());
  assert.deepEqual(step(done.state, { type: "model", model: model(4, group([["a"]])) }, W()).effects, [], "seq 4 predates the op's effect");
  assert.equal(step(done.state, { type: "model", model: model(5, group([["a"]])) }, W()).effects[0].kind, "apply");
  // A new connection counts from 1 again.
  const re = step(done.state, { type: "connected" }, W());
  assert.equal(step(re.state, { type: "model", model: model(1, group([["a"]])) }, W()).effects[0].kind, "apply");
});

test("a tab dragged into a shared group becomes a page in Rex, before the next shared tab's window", () => {
  const w = world(
    [
      [10, U("a"), 7],
      [12, U("new"), 7],
      [11, U("b"), 7],
    ],
    [[7, "work"]],
  );
  const a = step(shown(), { type: "tabGroupChanged", tabId: 12 }, w);
  assert.deepEqual(ops(a.effects), [{ kind: "addTab", sessionId: "session:s", url: U("new"), beforeRexWindowId: "window:1" }]);
  const b = step(a.state, { type: "opDone", op: ops(a.effects)[0], ctx: { kind: "addTab", tabId: 12, url: U("new") }, result: { kind: "addTab", rexWindowId: "window:2", blockId: "c" }, seq: 1 }, w);
  assert.deepEqual(b.state.mapping.tabs.c, { tabId: 12, sessionId: "session:s", url: U("new") });
});

test("a tab taken out of its shared group leaves Rex; the tab stays", () => {
  const w = world(
    [
      [10, U("a"), 7],
      [11, U("b"), -1],
    ],
    [[7, "work"]],
  );
  const r = step(shown(), { type: "tabGroupChanged", tabId: 11 }, w);
  assert.deepEqual(ops(r.effects), [{ kind: "closePane", sessionId: "session:s", blockId: "b" }]);
  assert.equal(r.state.mapping.tabs.b.tabId, 11, "kept until Rex has closed the page");
  const done = step(r.state, { type: "opDone", op: ops(r.effects)[0], ctx: (r.effects[0] as any).ctx, result: { kind: "done" }, seq: 1 }, w);
  assert.equal(done.state.mapping.tabs.b, undefined);
  assert.deepEqual(ops(done.effects), []);
});

/** Sessions s (group 7: a, b) and t (group 8: c), with tab 11 (b) dragged into group 8. */
function moved() {
  const s = shown();
  s.mapping.groups["session:t"] = 8;
  s.mapping.tabs.c = { tabId: 12, sessionId: "session:t", url: U("c") };
  s.applied = model(1, group([["a"], ["b"]]), group([["c"]], "session:t", "other"));
  const w = world(
    [
      [10, U("a"), 7],
      [12, U("c"), 8],
      [11, U("b"), 8],
    ],
    [
      [7, "work"],
      [8, "other"],
    ],
  );
  const r = step(s, { type: "tabGroupChanged", tabId: 11 }, w);
  return { w, r, close: r.effects[0] as Extract<Effect, { kind: "op" }> };
}

test("a tab moved between shared groups leaves the first in Rex before it joins the second", () => {
  const { w, r, close } = moved();
  assert.deepEqual(ops(r.effects), [{ kind: "closePane", sessionId: "session:s", blockId: "b" }], "only the close, for now");
  const done = step(r.state, { type: "opDone", op: close.op, ctx: close.ctx, result: { kind: "done" }, seq: 1 }, w);
  assert.equal(done.state.mapping.tabs.b, undefined);
  assert.deepEqual(ops(done.effects), [{ kind: "addTab", sessionId: "session:t", url: U("b"), beforeRexWindowId: null }]);
});

test("if the close fails, the tab goes back to its group and nothing is added", () => {
  const { w, r, close } = moved();
  const failed = step(r.state, { type: "opFailed", op: close.op, ctx: close.ctx, error: "Not connected to the Rex server.", seq: 0 }, w);
  assert.deepEqual(ops(failed.effects), []);
  assert.equal(failed.state.mapping.tabs.b.tabId, 11, "still the page's tab: the next apply moves it back");
  assert.deepEqual(failed.effects.map((e) => e.kind), ["apply", "fail"]);
});

test("if joining fails, the tab is taken out of the shared group rather than left looking synced", () => {
  const { w, r, close } = moved();
  const done = step(r.state, { type: "opDone", op: close.op, ctx: close.ctx, result: { kind: "done" }, seq: 1 }, w);
  const add = done.effects[0] as Extract<Effect, { kind: "op" }>;
  const failed = step(done.state, { type: "opFailed", op: add.op, ctx: add.ctx, error: "nope", seq: 1 }, w);
  assert.deepEqual(failed.effects, [{ kind: "ungroup", tabId: 11 }, { kind: "fail", message: "nope" }]);
});

test("closing a tab closes its page; closing the window doesn't", () => {
  const closed = step(shown(), { type: "tabRemoved", tabId: 11, windowClosing: false }, W());
  assert.deepEqual(ops(closed.effects), [{ kind: "closePane", sessionId: "session:s", blockId: "b" }]);
  const quit = step(shown(), { type: "tabRemoved", tabId: 11, windowClosing: true }, W());
  assert.deepEqual(ops(quit.effects), []);
  assert.equal(quit.state.mapping.tabs.b, undefined, "forgotten either way");
});

test("a redirect of a load this extension started isn't sent to Rex; the user's navigation is", () => {
  const s = shown();
  s.mapping.tabs.a.pulling = { since: 1000 };
  assert.deepEqual(step(s, { type: "tabUrl", tabId: 10, url: U("login"), now: 2000 }, W()).effects, []);
  const loaded = step(s, { type: "tabLoaded", tabId: 10 }, W());
  const nav = step(loaded.state, { type: "tabUrl", tabId: 10, url: U("a2"), now: 3000 }, W());
  assert.deepEqual(ops(nav.effects), [{ kind: "navigate", sessionId: "session:s", blockId: "a", url: U("a2") }]);
  assert.equal(nav.state.mapping.tabs.a.url, U("a2"));
});

test("while an arrange op is waiting for its result, more changes to that group wait for the next model", () => {
  const split = world(
    [
      [10, U("a"), 7, 50],
      [11, U("b"), 7, 50],
    ],
    [[7, "work"]],
  );
  const first = step(shown(), { type: "tabArranged", tabId: 11 }, split);
  assert.deepEqual(ops(first.effects), [{ kind: "split", sessionId: "session:s", blockId: "b", anchorBlockId: "a" }]);
  assert.deepEqual(first.state.waiting, ["session:s"]);
  const again = step(first.state, { type: "tabArranged", tabId: 10 }, split);
  assert.deepEqual(ops(again.effects), [], "nothing more until Rex shows the split");
  assert.deepEqual(again.state.recheck, ["session:s"]);
  // The model with the split arrives and is applied: Chrome now matches, so nothing more to do.
  const m = model(2, group([["a", "b"]]));
  const applied = step(again.state, { type: "applied", model: m, mapping: again.state.mapping }, split);
  assert.deepEqual(applied.state.waiting, []);
  assert.deepEqual(ops(applied.effects), []);
});

test("sharing a group sends its tabs, a split pair as one Rex window, and maps them from the result", () => {
  const w = world(
    [
      [20, U("x"), 9, 60],
      [21, U("y"), 9, 60],
      [22, "", 9], // a tab with no URL yet
    ],
    [[9, "Trip"]],
  );
  const s = initialState(emptyState("host:inst"), false);
  const a = step(s, { type: "share", groupId: 9 }, w);
  assert.deepEqual(ops(a.effects), [{ kind: "createGroup", label: "Trip", tabs: [[U("x"), U("y")], ["about:blank"]] }]);
  const ctx = (a.effects[0] as Extract<Effect, { kind: "op" }>).ctx;
  const b = step(a.state, { type: "opDone", op: ops(a.effects)[0], ctx, result: { kind: "createGroup", sessionId: "session:t", tabs: [{ rexWindowId: "w0", blockIds: ["p", "q"] }, { rexWindowId: "w1", blockIds: ["r"] }] }, seq: 1 }, w);
  assert.equal(b.state.mapping.groups["session:t"], 9);
  assert.deepEqual(Object.fromEntries(Object.entries(b.state.mapping.tabs).map(([k, v]) => [k, v.tabId])), { p: 20, q: 21, r: 22 });
  assert.deepEqual(step(b.state, { type: "share", groupId: 9 }, w).effects, [{ kind: "fail", message: "That group is already shared." }]);
});

test("unsharing ends the session; a failed op is reported to whoever asked", () => {
  const a = step(shown(), { type: "unshare", sessionId: "session:s" }, W());
  assert.deepEqual(ops(a.effects), [{ kind: "unshare", sessionId: "session:s" }]);
  const f = step(a.state, { type: "opFailed", op: ops(a.effects)[0], ctx: { kind: "plain" }, error: "nope", seq: 1 }, W());
  assert.deepEqual(f.effects, [{ kind: "fail", message: "nope" }]);
});

test("starting a group from the current tab: only for a tab in no group", () => {
  const free = world([[30, U("z"), -1]]);
  assert.deepEqual(step(shown(), { type: "newGroup" }, free).effects, [{ kind: "groupAndShare", tabId: 30, windowId: 1 }]);
  const grouped = world([[30, U("z"), 4]], [[4, "mine"]]);
  assert.match((step(shown(), { type: "newGroup" }, grouped).effects[0] as any).message, /already in a group/);
});

test("the state is never changed in place", () => {
  const s = shown();
  const before = JSON.stringify(s);
  run(s, W(), { type: "tabRemoved", tabId: 11, windowClosing: false }, { type: "tabUrl", tabId: 10, url: U("q"), now: 1e9 });
  assert.equal(JSON.stringify(s), before);
});
