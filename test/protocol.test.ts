import { afterEach, mock, test } from "node:test";
import assert from "node:assert/strict";
import { RexControl } from "../src/protocol/control.ts";
import { SessionMirror } from "../src/protocol/session-mirror.ts";
import { fakeServer, tick, view } from "./fake.ts";

const live: RexControl[] = [];
afterEach(() => {
  for (const c of live.splice(0)) c.stop();
});

function setup() {
  const srv = fakeServer();
  const control = new RexControl({ connect: srv.factory, backoffMs: { min: 1, max: 1 } });
  live.push(control);
  const mirror = new SessionMirror(control, "session:s");
  const views: number[] = [];
  let lastView: unknown = null;
  mirror.onChange((s) => {
    if (s.view && s.view !== lastView) views.push(s.view.revision);
    lastView = s.view;
  });
  control.start();
  return { srv, control, mirror, views };
}

async function attached(srv: ReturnType<typeof fakeServer>, rev: number, seq?: number) {
  const c = srv.last();
  c.open();
  c.welcome();
  await tick();
  const [req] = c.requests("session.attach");
  assert.equal(req.payload.session_id, "session:s");
  c.reply(req.id, { client_id: "client:1", view: view(rev) }, seq);
  await tick();
  return c;
}

test("hello is under 512 bytes and asks for revision 24 only", async () => {
  const { srv } = setup();
  srv.last().open();
  const hello = srv.last().sent[0];
  assert.equal(hello.type, "hello");
  assert.equal(hello.api_revision, 24);
  assert.equal(hello.api_min_revision, 24);
  assert.ok(JSON.stringify(hello).length < 512);
  assert.equal(hello.reconnect_token, undefined);
});

test("attach applies the view and goes live", async () => {
  const { srv, mirror, views } = setup();
  await attached(srv, 5);
  assert.equal(mirror.status, "live");
  assert.deepEqual(views, [5]);
});

test("refetches only for newer revisions, tolerating out-of-order events", async () => {
  const { srv, views } = setup();
  const c = await attached(srv, 5);
  c.event("session_view_changed", { revision: 4 }, "session:s"); // older: ignore
  c.event("session_view_changed", { revision: 5 }, "session:s"); // same: ignore
  await tick();
  assert.equal(c.requests("session.view").length, 0);
  c.event("session_view_changed", { revision: 7 }, "session:s");
  c.event("session_view_changed", { revision: 6 }, "session:s"); // out of order, coalesced
  await tick();
  const fetches = c.requests("session.view");
  assert.equal(fetches.length, 1, "one fetch in flight, the rest coalesced");
  c.reply(fetches[0].id, view(7, 0.7));
  await tick();
  assert.equal(c.requests("session.view").length, 1, "7 already covers 6 and 7");
  assert.deepEqual(views, [5, 7]);
});

test("coalesced events newer than the in-flight response trigger exactly one more fetch", async () => {
  const { srv, views } = setup();
  const c = await attached(srv, 5);
  c.event("session_view_changed", { revision: 6 }, "session:s");
  await tick();
  c.event("session_view_changed", { revision: 7 }, "session:s");
  c.event("session_view_changed", { revision: 8 }, "session:s");
  await tick();
  const [f1] = c.requests("session.view");
  c.reply(f1.id, view(6));
  await tick();
  const fetches = c.requests("session.view");
  assert.equal(fetches.length, 2);
  c.reply(fetches[1].id, view(8));
  await tick();
  assert.equal(c.requests("session.view").length, 2);
  assert.deepEqual(views, [5, 6, 8]);
});

test("a stale (older) view response is never applied over a newer one", async () => {
  const { srv, mirror, views } = setup();
  const c = await attached(srv, 5);
  c.event("session_view_changed", { revision: 9 }, "session:s");
  await tick();
  const [f] = c.requests("session.view");
  c.reply(f.id, view(4)); // a misbehaving or lagging answer
  await tick();
  assert.equal(mirror.view!.revision, 5);
  assert.deepEqual(views, [5]);
});

test("events held until the attach response: those at or before its seq are skipped, later ones applied", async () => {
  // session_destroyed changes state whatever the view's revision, so only the seq check can skip it.
  for (const [replySeq, want] of [[1, "live"], [0, "destroyed"]] as const) {
    const { srv, mirror } = setup();
    const c = srv.last();
    c.open();
    c.welcome();
    await tick();
    const [req] = c.requests("session.attach");
    c.event("session_destroyed", { session_id: "session:s" }); // seq 1, before the response
    c.reply(req.id, { client_id: "client:1", view: view(3) }, replySeq);
    await tick();
    assert.equal(mirror.status, want, `attach reply seq ${replySeq}`);
  }
});

test("events after the attach seq that are newer than the view trigger a fetch", async () => {
  const { srv } = setup();
  const c = srv.last();
  c.open();
  c.welcome();
  await tick();
  const [req] = c.requests("session.attach");
  c.event("session_view_changed", { revision: 4 }, "session:s"); // seq 1 arrives before response
  c.reply(req.id, { client_id: "client:1", view: view(3) }, 0); // response started before seq 1
  await tick();
  assert.equal(c.requests("session.view").length, 1);
});

test("other sessions' events are ignored", async () => {
  const { srv } = setup();
  const c = await attached(srv, 5);
  c.event("session_view_changed", { revision: 99 }, "session:other");
  await tick();
  assert.equal(c.requests("session.view").length, 0);
});

test("reconnect resumes with the token, reattaches, and takes a full snapshot", async () => {
  const { srv, control, mirror, views } = setup();
  const c1 = await attached(srv, 5);
  c1.event("session_view_changed", { revision: 6 }, "session:s");
  await tick();
  const [lost] = c1.requests("session.view");
  c1.drop(1006);
  assert.equal(control.state, "reconnecting");
  assert.equal(mirror.status, "stale");
  await new Promise((r) => setTimeout(r, 5));
  const c2 = srv.last();
  assert.notEqual(c2, c1);
  c2.open();
  assert.equal(c2.sent[0].reconnect_token, "tok1");
  // A response to the old connection's request must not be applied, even if it shows up.
  c1.reply(lost.id, view(6, 0.9));
  c2.welcome();
  await tick();
  const [att] = c2.requests("session.attach");
  c2.reply(att.id, { client_id: "client:1", view: view(8, 0.4) });
  await tick();
  assert.equal(mirror.status, "live");
  assert.equal(mirror.view!.revision, 8);
  assert.deepEqual(views, [5, 8]);
  assert.equal(control.epoch, 2);
});

test("snapshot on a new connection replaces the old view even at the same revision", async () => {
  const { srv, mirror } = setup();
  const c1 = await attached(srv, 5);
  c1.drop(1006);
  await new Promise((r) => setTimeout(r, 5));
  const c2 = srv.last();
  c2.open();
  c2.welcome();
  await tick();
  const [att] = c2.requests("session.attach");
  c2.reply(att.id, { client_id: "client:1", view: view(5, 0.3) });
  await tick();
  assert.equal(mirror.view!.windows![0].layers![0].layout!.split!.ratio, 0.3);
});

test("pending calls reject when the connection drops", async () => {
  const { srv, control } = setup();
  const c = await attached(srv, 5);
  const p = control.call("session.resize_pane", { session_id: "session:s" });
  c.drop(1006);
  await assert.rejects(p, (e: any) => e.code === "disconnected");
});

test("server errors surface with their code", async () => {
  const { srv, control } = setup();
  const c = await attached(srv, 5);
  const p = control.call("session.resize_pane", {});
  const [req] = c.requests("session.resize_pane");
  c.fail(req.id, "bad_request");
  await assert.rejects(p, (e: any) => e.code === "bad_request" && e.status === 400);
});

test("no common API revision is fatal and does not reconnect", async () => {
  mock.timers.enable({ apis: ["setTimeout"] });
  try {
    const { srv, control } = setup();
    srv.last().open();
    srv.last().drop(1008, "no common API revision: update the client");
    assert.equal(control.state, "fatal");
    mock.timers.runAll(); // any retry, however late it was scheduled
    assert.equal(srv.conns.length, 1);
  } finally {
    mock.timers.reset();
  }
});

test("a welcome with the wrong protocol is fatal", async () => {
  const { srv, control } = setup();
  srv.last().open();
  srv.last().welcome({ protocol: "rex.control.v2" });
  assert.equal(control.state, "fatal");
});

test("a server that picks a different API revision is rejected", async () => {
  const { srv, control } = setup();
  srv.last().open();
  srv.last().welcome({ api_revision: 23 });
  assert.equal(control.state, "fatal");
  assert.match(control.lastError!, /revision 23/);
});

test("session_not_found on attach marks the mirror missing", async () => {
  const { srv, mirror } = setup();
  const c = srv.last();
  c.open();
  c.welcome();
  await tick();
  c.fail(c.requests("session.attach")[0].id, "session_not_found", 404);
  await tick();
  assert.equal(mirror.status, "missing");
});

test("session_destroyed marks the mirror destroyed", async () => {
  const { srv, mirror } = setup();
  const c = await attached(srv, 5);
  c.event("session_destroyed", { session_id: "session:s" });
  await tick();
  assert.equal(mirror.status, "destroyed");
});

test("unknown message and event types are skipped", async () => {
  const { srv, mirror } = setup();
  const c = await attached(srv, 5);
  c.handlers.onMessage(JSON.stringify({ type: "telemetry", x: 1 }));
  c.event("brand_new_event", { revision: 100 }, "session:s");
  await tick();
  assert.equal(mirror.status, "live");
  assert.equal(c.requests("session.view").length, 0);
});
