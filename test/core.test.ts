// The core against a scripted Rex server.
import { test } from "node:test";
import assert from "node:assert/strict";
import { startCore } from "../src/core/core.ts";
import type { Model } from "../src/core/model.ts";
import { labelFor, sha256 } from "../src/core/url.ts";
import { fakeServer, view, type FakeConn } from "./fake.ts";

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function until<T>(what: string, fn: () => T | undefined | null | false, ms = 2000): Promise<T> {
  const end = Date.now() + ms;
  for (;;) {
    const v = fn();
    if (v) return v;
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await sleep(5);
  }
}

/** Answers the next unanswered request for a method. */
async function answer(conn: FakeConn, method: string, payload: unknown, answered: Set<string>) {
  const req = await until(method, () => conn.requests(method).find((r) => !answered.has(r.id)));
  answered.add(req.id);
  conn.reply(req.id, payload);
  return req;
}

/** A view of session:s whose two blocks carry these labels. */
function labelled(revision: number, a: string, b: string) {
  const v = view(revision) as any;
  [v.windows[0].layers[0].blocks[0].label, v.windows[0].layers[0].blocks[1].label] = [a, b];
  return v;
}

function start() {
  const rex = fakeServer();
  // Long URLs' files on the "server", and what this browser has read of them.
  const files = new Map<string, string>();
  const read = new Map<string, string>();
  const stored: string[] = [];
  const longUrls = {
    cached: (sha: string) => read.get(sha),
    store: async (_session: string, url: string) => {
      stored.push(url);
      files.set(await sha256(url), url);
    },
    fetch: async (_session: string, sha: string) => {
      const u = files.get(sha);
      if (!u) throw new Error("no such file");
      read.set(sha, u);
      return u;
    },
  };
  const core = startCore({ connect: rex.factory, dataUrl: "ws://unused", longUrls });
  const models: Model[] = [];
  core.onModel((m) => models.push(m));
  return { core, rex, models, files, stored, answered: new Set<string>() };
}

async function ready(t: ReturnType<typeof start>, sessions: string[]) {
  const conn = await until("connection", () => t.rex.last());
  conn.open();
  conn.welcome();
  await answer(conn, "server.status", { host_id: "h", instance_id: "i" }, t.answered);
  await answer(conn, "server.version", { rex_version: "test" }, t.answered);
  await answer(conn, "session.attach_all", { sessions: sessions.map((session_id) => ({ session_id })) }, t.answered);
  return conn;
}

test("every session on the server is a group, and nothing is ready until each one's view is in", async () => {
  const t = start();
  try {
    const conn = await ready(t, ["session:s"]);
    await answer(conn, "session.list", { sessions: [{ session_id: "session:s" }] }, t.answered);
    await sleep(120);
    assert.ok(t.models.every((m) => m.rex.state !== "ready"), "not ready before session:s's view arrives");
    await answer(conn, "session.attach", { client_id: "client:1", view: labelled(3, "https://a.example/", "https://b.example/") }, t.answered);
    const m = await until("ready", () => t.models.find((m) => m.rex.state === "ready"));
    assert.equal(m.rex.state === "ready" && m.rex.groups[0].tabs[0].panes.map((p) => p.url).join(" "), "https://a.example/ https://b.example/");
  } finally {
    t.core.stop();
  }
});

test("a session created anywhere becomes a group", async () => {
  const t = start();
  try {
    const conn = await ready(t, []);
    await answer(conn, "session.list", { sessions: [] }, t.answered);
    await until("ready", () => t.models.find((m) => m.rex.state === "ready"));
    conn.event("session_created", { session: { session_id: "session:s" } });
    await answer(conn, "session.attach", { client_id: "client:1", view: labelled(1, "https://a.example/", "https://b.example/") }, t.answered);
    await answer(conn, "session.list", { sessions: [{ session_id: "session:s" }] }, t.answered);
    await until("the group", () => t.models.find((m) => m.rex.state === "ready" && m.rex.groups.length === 1));
  } finally {
    t.core.stop();
  }
});

test("navigating relabels the page's block, and the op's model comes after it finishes", async () => {
  const t = start();
  try {
    const conn = await ready(t, ["session:s"]);
    await answer(conn, "session.list", { sessions: [{ session_id: "session:s" }] }, t.answered);
    await answer(conn, "session.attach", { client_id: "client:1", view: labelled(3, "https://a.example/", "https://b.example/") }, t.answered);
    await until("ready", () => t.models.find((m) => m.rex.state === "ready"));
    const op = t.core.run({ kind: "navigate", sessionId: "session:s", blockId: "block:b", url: "https://c.example/" });
    const req = await answer(conn, "session.set_block_label", { revision: 4 }, t.answered);
    assert.deepEqual(req.payload, { session_id: "session:s", block_id: "block:b", label: "https://c.example/" });
    await answer(conn, "session.view", labelled(4, "https://a.example/", "https://c.example/"), t.answered);
    const before = t.models.length;
    await op;
    const after = await until("a model after the op", () => t.models.slice(before)[0]);
    assert.equal(after.rex.state === "ready" && after.rex.groups[0].tabs[0].panes[1].url, "https://c.example/");
  } finally {
    t.core.stop();
  }
});

test("a URL too long for a label is stored as a file, and its key read back", async () => {
  const t = start();
  try {
    const conn = await ready(t, ["session:s"]);
    await answer(conn, "session.list", { sessions: [{ session_id: "session:s" }] }, t.answered);
    await answer(conn, "session.attach", { client_id: "client:1", view: labelled(3, "https://a.example/", "https://b.example/") }, t.answered);
    await until("ready", () => t.models.find((m) => m.rex.state === "ready"));
    const long = "https://a.example/?q=" + "x".repeat(300);
    const { label } = await labelFor(long);
    const op = t.core.run({ kind: "navigate", sessionId: "session:s", blockId: "block:b", url: long });
    const req = await answer(conn, "session.set_block_label", { revision: 4 }, t.answered);
    assert.equal(req.payload.label, label);
    assert.ok(label.length <= 128);
    assert.deepEqual(t.stored, [long], "the file is written before the label points to it");
    await answer(conn, "session.view", labelled(4, "https://a.example/", label), t.answered);
    await op;
    await until("the long URL", () => t.models.find((m) => m.rex.state === "ready" && m.rex.groups[0].tabs[0].panes[1].url === long));
  } finally {
    t.core.stop();
  }
});

test("a new group's pages are created with their URLs as labels", async () => {
  const t = start();
  try {
    const conn = await ready(t, []);
    await answer(conn, "session.list", { sessions: [] }, t.answered);
    await until("ready", () => t.models.find((m) => m.rex.state === "ready"));
    const op = t.core.run({ kind: "createGroup", label: "work", tabs: [["https://a.example/", "https://b.example/"]] });
    const req = await answer(conn, "session.create", { session_id: "session:s", revision: 3, initial_windows: [{ window_id: "window:w", block_ids: ["block:a", "block:b"] }] }, t.answered);
    const split = req.payload.initial_windows[0].layout.split;
    assert.deepEqual([split.before.block.label, split.after.block.label], ["https://a.example/", "https://b.example/"]);
    await answer(conn, "session.attach", { client_id: "client:1", view: labelled(3, "https://a.example/", "https://b.example/") }, t.answered);
    const r = await op;
    assert.deepEqual(r, { kind: "createGroup", sessionId: "session:s", tabs: [{ rexWindowId: "window:w", blockIds: ["block:a", "block:b"] }] });
  } finally {
    t.core.stop();
  }
});

/** session:s with one page, block:a, at this revision; or with none. */
function onePage(revision: number, block: string | null) {
  const v = view(revision) as any;
  if (!block) v.windows = [];
  else {
    v.windows[0].layers[0].layout = { rect: [0, 0, 1, 1], block_id: block };
    v.windows[0].layers[0].blocks = [{ block_id: block, label: "https://a.example/", creator_name: "x", flavor: "x" }];
  }
  return v;
}

async function closeLastPage(t: ReturnType<typeof start>) {
  const conn = await ready(t, ["session:s"]);
  await answer(conn, "session.list", { sessions: [{ session_id: "session:s" }] }, t.answered);
  await answer(conn, "session.attach", { client_id: "client:1", view: onePage(3, "block:a") }, t.answered);
  await until("ready", () => t.models.find((m) => m.rex.state === "ready"));
  const op = t.core.run({ kind: "closePane", sessionId: "session:s", blockId: "block:a" });
  await answer(conn, "block.close", { revision: 4 }, t.answered);
  await answer(conn, "session.view", onePage(4, null), t.answered);
  await op;
  return conn;
}

test("closing a group's last page ends its session a moment later", async () => {
  const t = start();
  try {
    const conn = await closeLastPage(t);
    const req = await until("session.destroy", () => conn.requests("session.destroy")[0], 3000);
    assert.deepEqual(req.payload, { session_id: "session:s" });
  } finally {
    t.core.stop();
  }
});

test("a page added by another browser in that moment keeps the session", async () => {
  const t = start();
  try {
    const conn = await closeLastPage(t);
    conn.event("session_view_changed", { revision: 5 }, "session:s");
    await answer(conn, "session.view", onePage(5, "block:c"), t.answered);
    await sleep(2300);
    assert.equal(conn.requests("session.destroy").length, 0);
  } finally {
    t.core.stop();
  }
});

test("on a regular Rex server, a session of terminals isn't a group", async () => {
  const t = start();
  try {
    const conn = await ready(t, ["session:s"]);
    await answer(conn, "session.list", { sessions: [{ session_id: "session:s" }] }, t.answered);
    await answer(conn, "session.attach", { client_id: "client:1", view: view(3) }, t.answered); // two shells
    const m = await until("ready", () => t.models.find((m) => m.rex.state === "ready"));
    assert.deepEqual(m.rex.state === "ready" && m.rex.groups, []);
  } finally {
    t.core.stop();
  }
});

test("turning off sync for a session that also has terminals closes only its pages", async () => {
  const t = start();
  try {
    const conn = await ready(t, ["session:s"]);
    await answer(conn, "session.list", { sessions: [{ session_id: "session:s" }] }, t.answered);
    await answer(conn, "session.attach", { client_id: "client:1", view: labelled(3, "https://a.example/", "a shell") }, t.answered);
    const m = await until("a group", () => t.models.find((m) => m.rex.state === "ready" && m.rex.groups.length === 1));
    assert.equal(m.rex.state === "ready" && m.rex.groups[0].tabs.length, 1);
    const op = t.core.run({ kind: "unshare", sessionId: "session:s" });
    const req = await answer(conn, "block.close", { revision: 4 }, t.answered);
    assert.deepEqual(req.payload, { session_id: "session:s", block_id: "block:a" });
    const left = view(4) as any;
    left.windows[0].layers[0].blocks = [left.windows[0].layers[0].blocks[1]];
    left.windows[0].layers[0].layout = { rect: [0, 0, 1, 1], block_id: "block:b" };
    await answer(conn, "session.view", left, t.answered);
    await op;
    assert.equal(conn.requests("session.destroy").length, 0, "the session and its terminal stay");
    const after = await until("no group", () => t.models.slice(-1).find((m) => m.rex.state === "ready" && m.rex.groups.length === 0));
    assert.ok(after);
  } finally {
    t.core.stop();
  }
});
