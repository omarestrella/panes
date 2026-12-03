// The address check in the popup's settings, against a scripted server.
import { test } from "node:test";
import assert from "node:assert/strict";
import { probe } from "../src/core/probe.ts";
import { fakeServer, tick, view } from "./fake.ts";

const signal = () => new AbortController().signal;
const answers = () => Promise.resolve();
const silent = () => Promise.reject(new TypeError("Failed to fetch"));

test("an address that isn't one: no connection at all", async () => {
  let dialed = false;
  const r = await probe("not a server", signal(), { connect: () => (dialed = true, fakeServer().factory), answers });
  assert.deepEqual(r, { kind: "invalid" });
  assert.equal(dialed, false);
});

test("a Rex server that lets Panes in: its version and groups", async () => {
  const rex = fakeServer();
  let url = "";
  const p = probe("panes.example.ts.net", signal(), { connect: (u) => ((url = u), rex.factory), answers });
  await tick();
  const c = rex.last();
  c.open();
  c.welcome();
  await tick();
  c.reply(c.requests("server.version")[0].id, { rex_version: "1.0.2" });
  c.reply(c.requests("session.list")[0].id, {
    sessions: [
      { session_id: "session:1", label: "Work" },
      { session_id: "session:2", label: "" },
      { session_id: "session:3", label: "terminals" },
    ],
  });
  // A page; no panes at all; and two terminals, which aren't a group.
  const withPage = view(1) as any;
  withPage.windows[0].layers[0].blocks[0].label = "https://a.example/";
  const empty = { ...view(1), windows: [] };
  for (const [i, v] of [withPage, empty, view(1)].entries()) {
    let req;
    while (!(req = c.requests("session.attach")[i])) await tick();
    assert.equal((req.payload as any).session_id, `session:${i + 1}`);
    c.reply(req.id, { client_id: "client:p", view: v });
  }
  assert.deepEqual(await p, { kind: "ready", version: "1.0.2", groups: ["Work", ""] });
  assert.equal(url, "wss://panes.example.ts.net/api/control");
  assert.ok(c.closed, "the probe's connection is closed");
});

test("the WebSocket fails but HTTPS answers: the server doesn't allow Panes", async () => {
  const rex = fakeServer();
  let asked = "";
  const p = probe("https://rex.example.ts.net:8443/x", signal(), { connect: () => rex.factory, answers: (u) => ((asked = u), answers()) });
  await tick();
  rex.last().drop(1006);
  assert.deepEqual(await p, { kind: "not_allowed" });
  assert.equal(asked, "https://rex.example.ts.net:8443/");
});

test("nothing answers at all: unreachable", async () => {
  const rex = fakeServer();
  const p = probe("gone.example.ts.net", signal(), { connect: () => rex.factory, answers: silent });
  await tick();
  rex.last().drop(1006);
  assert.deepEqual(await p, { kind: "unreachable" });
});

test("no welcome in time counts as a failed WebSocket", async () => {
  const rex = fakeServer();
  const p = probe("slow.example.ts.net", signal(), { connect: () => rex.factory, answers: silent, timeoutMs: 30 });
  await tick();
  rex.last().open();
  assert.deepEqual(await p, { kind: "unreachable" });
});

test("a Rex server on another API revision: incompatible", async () => {
  const rex = fakeServer();
  const p = probe("old.example.ts.net", signal(), { connect: () => rex.factory, answers });
  await tick();
  rex.last().drop(1008, "no common API revision");
  const r = await p;
  assert.equal(r.kind, "incompatible");
});

test("a newer keystroke aborts the check", async () => {
  const rex = fakeServer();
  const ctl = new AbortController();
  const p = probe("panes.example.ts.net", ctl.signal, { connect: () => rex.factory, answers });
  await tick();
  ctl.abort();
  assert.deepEqual(await p, { kind: "unreachable" });
  assert.ok(rex.last().closed);
});

test("server addresses: host names and IPs, never anything else", async () => {
  const { serverBase } = await import("../src/core/transport.ts");
  const cases: [string, string | null][] = [
    ["panes.tail4f7c25.ts.net", "wss://panes.tail4f7c25.ts.net"],
    [" https://Panes.example.ts.net:8443/x?y ", "wss://panes.example.ts.net:8443"],
    ["http://localhost:9000", "ws://localhost:9000"],
    ["ws://[::1]:9000", "ws://[::1]:9000"],
    ["100.64.1.2", "wss://100.64.1.2"],
    ["http://rex.example.ts.net", null],
    ["not a server", null],
    ["ftp://x.ts.net", null],
    ["-bad.ts.net", null],
    ["", null],
  ];
  for (const [input, want] of cases) assert.equal(serverBase(input), want, input);
});
