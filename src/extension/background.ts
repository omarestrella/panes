// Service worker. Connects to the Panes Rex server and keeps this browser's tabs in step with it:
//  - every session on the server is a tab group here, kept as Rex has it;
//  - what the user does to a shared group here (new tab, close, navigate, split, reorder, rename)
//    is carried out in Rex as an op, which every other browser follows.
// Decisions are made by the state machine (machine.ts); this file only turns Chrome's events, the
// core's models and the popup's requests into its events, and carries out the effects it returns.

import { apply, emptyState, type AdapterState, type ApplyResult } from "./applier.ts";
import { chromeApi } from "./chrome-api.ts";
import { initialState, step, type Effect, type Event, type SyncState } from "./machine.ts";
import { startCore, type Core } from "../core/core.ts";
import type { Model } from "../core/model.ts";
import { serverBase, webSocketTransport } from "../core/transport.ts";
import { VERSION } from "../product.ts";

declare const chrome: any;
declare const __DEV__: boolean;

export type Problem = "no_server" | "unreachable" | "incompatible";

export interface Status {
  /** The server's address as the user entered it, or null before it's set. */
  server: string | null;
  connection: "none" | "connecting" | "connected" | "reconnecting";
  problem: Problem | null;
  error: string | null;
  model: Model | null;
  /** sessionId -> this browser's tab group, for the shared groups shown here. */
  groups: Record<string, number>;
  lastApply: (ApplyResult & { at: string }) | null;
  lastOpError: string | null;
  disableSplit: boolean;
  /** This extension's ID: the server must allow its origin. */
  extensionId: string;
  dev: boolean;
}

const status: Status = {
  server: null,
  connection: "none",
  problem: "no_server",
  error: null,
  model: null,
  groups: {},
  lastApply: null,
  lastOpError: null,
  disableSplit: false,
  extensionId: chrome.runtime.id,
  dev: __DEV__,
};
let core: Core | null = null;
const api = chromeApi();

function broadcast() {
  chrome.runtime.sendMessage({ type: "status", status }).catch(() => {});
}

// --- the state machine's runner -----------------------------------------------------------------------
// Local, not session storage: session storage is cleared when the extension reloads or the browser
// restarts, and every shared group would then open again. The saved IDs are checked against what's
// open (state.verify), since they're only unique within a browser session.
let state: SyncState | null = null;
let saved = "";
async function loaded(): Promise<SyncState> {
  if (state) return state;
  const { adapter } = await chrome.storage.local.get("adapter");
  // Session storage is empty after a browser restart or an extension reload, which is exactly when
  // saved IDs may no longer mean what they did.
  const { verified } = await chrome.storage.session.get("verified");
  const mapping: AdapterState = { serverId: adapter?.serverId ?? emptyState().serverId, groups: adapter?.groups ?? {}, tabs: adapter?.tabs ?? {} };
  state = initialState(mapping, !verified);
  saved = JSON.stringify(mapping);
  status.groups = { ...mapping.groups };
  return state;
}

/** A request whose events are being handled, to report failures to once they're all done. */
interface Request {
  open: number;
  errors: string[];
  done: (errors: string[]) => void;
}
const queue: Array<{ ev: Event; req: Request }> = [];
let running = false;

/** Hands an event to the state machine. Resolves, with any failures, once it and everything it led to are done. */
function dispatch(ev: Event): Promise<string[]> {
  return new Promise((done) => {
    queue.push({ ev, req: { open: 1, errors: [], done } });
    void pump();
  });
}

async function pump() {
  if (running) return;
  running = true;
  try {
    while (queue.length) {
      const { ev, req } = queue.shift()!;
      // Only the newest model matters: an older one still queued is skipped.
      if (ev.type === "model" && queue.some((q) => q.ev.type === "model")) {
        finish(req);
        continue;
      }
      try {
        const next = step(await loaded(), ev, await api.snapshot());
        state = next.state;
        await persist();
        // What the effects lead to is handled next, before anything queued after this event.
        const follow: Event[] = [];
        for (const eff of next.effects) follow.push(...(await perform(eff, req)));
        queue.unshift(...follow.map((e) => ({ ev: e, req })));
        req.open += follow.length;
      } catch (e) {
        req.errors.push(String((e as Error)?.message ?? e));
      }
      finish(req);
    }
  } finally {
    running = false;
  }
}

function finish(req: Request) {
  if (--req.open === 0) req.done(req.errors);
}

async function persist() {
  const json = JSON.stringify(state!.mapping);
  if (json === saved) return;
  saved = json;
  await chrome.storage.local.set({ adapter: state!.mapping });
  const groups = JSON.stringify(state!.mapping.groups);
  if (groups !== JSON.stringify(status.groups)) {
    status.groups = { ...state!.mapping.groups };
    broadcast(); // the popup lists groups by this
  }
}

/** Carries out one effect; returns the events its outcome makes. */
async function perform(eff: Effect, req: Request): Promise<Event[]> {
  switch (eff.kind) {
    case "apply": {
      const { state: mapping, result } = await apply(api, eff.mapping, eff.model, { disableSplit: eff.disableSplit, verify: eff.verify });
      status.lastApply = { ...result, at: new Date().toISOString() };
      broadcast();
      return [{ type: "applied", model: eff.model, mapping }];
    }
    case "op": {
      const c = core;
      if (!c || c.control.state !== "open") {
        status.lastOpError = "Not connected to the Rex server.";
        broadcast();
        return [{ type: "opFailed", op: eff.op, ctx: eff.ctx, error: status.lastOpError, seq: c?.model().seq ?? 0 }];
      }
      try {
        const result = await c.run(eff.op);
        status.lastOpError = null;
        return [{ type: "opDone", op: eff.op, ctx: eff.ctx, result, seq: c.model().seq }];
      } catch (e) {
        status.lastOpError = (e as Error).message;
        broadcast();
        return [{ type: "opFailed", op: eff.op, ctx: eff.ctx, error: status.lastOpError, seq: c.model().seq }];
      }
    }
    case "groupAndShare": {
      const groupId = await chrome.tabs.group({ tabIds: [eff.tabId], createProperties: { windowId: eff.windowId } });
      return [{ type: "share", groupId }];
    }
    case "ungroup":
      await chrome.tabs.ungroup(eff.tabId).catch(() => {}); // already closed: nothing to do
      return [];
    case "fail":
      req.errors.push(eff.message);
      return [];
    case "verified":
      await chrome.storage.session.set({ verified: true });
      return [];
  }
}

// --- the connection ----------------------------------------------------------------------------------
const KEEPALIVE_MS = 20_000;
let keepalive: ReturnType<typeof setInterval> | null = null;

/** (Re)connects to the server in settings. With none set, stays disconnected. */
async function connect() {
  core?.stop();
  core = null;
  if (keepalive) clearInterval(keepalive);
  keepalive = null;
  const { server } = await chrome.storage.local.get("server");
  status.server = server ?? null;
  status.model = null;
  status.error = null;
  const base = server ? serverBase(server) : null;
  if (!base) {
    status.connection = "none";
    status.problem = "no_server";
    broadcast();
    return;
  }
  const c = startCore({
    connect: webSocketTransport(`${base}/api/control`),
    dataUrl: `${base}/api/data`,
    client: { name: "panes", version: VERSION },
    log: __DEV__ ? (m) => console.debug(`[panes] ${m}`) : undefined,
  });
  core = c;
  void dispatch({ type: "connected" });
  status.connection = "connecting";
  status.problem = null;
  c.onModel((m) => {
    if (core !== c) return;
    status.model = m;
    broadcast();
    void dispatch({ type: "model", model: m });
  });
  c.control.onState((st) => {
    if (core !== c) return;
    status.connection = st === "open" ? "connected" : st === "connecting" ? "connecting" : "reconnecting";
    // Each retry passes through "connecting" again; until one connects, the last attempt's error stands.
    status.problem = st === "fatal" ? "incompatible" : st !== "open" && c.control.epoch === 0 && c.control.lastError ? "unreachable" : null;
    status.error = st === "open" ? null : c.control.lastError;
    broadcast();
  });
  // Chrome 116+ keeps a service worker running while its WebSocket carries messages; Rex's own
  // pings don't count, so the worker sends one of its own (Chrome's docs use every 20 seconds).
  keepalive = setInterval(() => {
    if (core === c && c.control.state === "open") c.control.call("server.version").catch(() => {});
  }, KEEPALIVE_MS);
  broadcast();
}

/** Saves the server's address (empty forgets it) and connects to it. */
async function setServer(input: string) {
  const server = input.trim();
  if (server && !serverBase(server)) throw new Error("That isn't a server address. Use a host name such as rex.your-tailnet.ts.net, or a wss:// URL.");
  if (server) await chrome.storage.local.set({ server });
  else await chrome.storage.local.remove("server");
  await connect();
}

// --- popup ---------------------------------------------------------------------------------------
/** Runs a request from the popup; its failures become the reply's error. */
async function request(ev: Event) {
  const errors = await dispatch(ev);
  broadcast();
  return errors.length ? { ...status, error: errors[0] } : status;
}

chrome.runtime.onMessage.addListener((msg: any, sender: any, reply: (r: unknown) => void) => {
  if (sender.id !== chrome.runtime.id) return false;
  (async () => {
    switch (msg?.type) {
      case "getStatus":
        return status;
      case "newGroup":
        return request({ type: "newGroup" });
      case "shareGroup":
        return typeof msg.groupId === "number" ? request({ type: "share", groupId: msg.groupId }) : status;
      case "unshareGroup":
        return typeof msg.sessionId === "string" ? request({ type: "unshare", sessionId: msg.sessionId }) : status;
      case "setServer":
        await setServer(typeof msg.server === "string" ? msg.server : "");
        return status;
      case "retry":
        await connect();
        return status;
      case "setDisableSplit":
        if (!__DEV__) return status;
        status.disableSplit = !!msg.value;
        return request({ type: "setDisableSplit", value: status.disableSplit });
      case "dropConnection":
        if (__DEV__) core?.control.simulateDrop();
        return status;
      default:
        return null; // the popup reads this as "the background is older than me"
    }
  })().then(reply, (e) => reply({ error: String(e?.message ?? e), status }));
  return true;
});

// --- tab events ----------------------------------------------------------------------------------
const later = (ev: Event) => void dispatch(ev);

chrome.tabs.onUpdated.addListener((tabId: number, change: any) => {
  if (change.url !== undefined) later({ type: "tabUrl", tabId, url: change.url, now: Date.now() });
  if (change.status === "complete") later({ type: "tabLoaded", tabId });
  if (change.groupId !== undefined) later({ type: "tabGroupChanged", tabId });
  if (change.splitViewId !== undefined) later({ type: "tabArranged", tabId });
});
chrome.tabs.onCreated.addListener((tab: any) => {
  if ((tab.groupId ?? -1) !== -1) later({ type: "tabGroupChanged", tabId: tab.id });
});
chrome.tabs.onMoved.addListener((tabId: number) => later({ type: "tabArranged", tabId }));
chrome.tabs.onRemoved.addListener((tabId: number, info: any) => later({ type: "tabRemoved", tabId, windowClosing: !!info?.isWindowClosing }));
chrome.tabGroups.onUpdated.addListener((group: any) => later({ type: "groupRenamed", groupId: group.id, title: group.title ?? "" }));
chrome.tabGroups.onMoved.addListener((group: any) => later({ type: "groupMoved", windowId: group.windowId }));

if (__DEV__) (self as any).__panes = { status, loadState: async () => (await loaded()).mapping, setServer, machine: () => state };

void loaded().then(connect);
