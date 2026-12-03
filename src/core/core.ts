// The browser's link to the Panes Rex server. Every session on that server is a tab group, kept in
// step with Rex, and the browser's changes are carried out here as ops. Rex is the only source of
// truth: nothing about the groups is stored anywhere else. Logs name events and IDs, never URLs.

import { RexControl, type TransportFactory } from "../protocol/control.ts";
import { SessionMirror } from "../protocol/session-mirror.ts";
import type { SessionView } from "../protocol/types.ts";
import { LongUrls } from "./files.ts";
import { buildGroup, pagesIn, TERMINAL, type Model, type SessionGroup } from "./model.ts";
import { groupOrder, type Op, type OpResult } from "./ops.ts";
import { labelFor, readLabel } from "./url.ts";

export interface CoreOptions {
  connect: TransportFactory;
  /** The server's /api/data URL, for long URLs' files. */
  dataUrl: string;
  client?: { name: string; version: string };
  /** For tests: where long URLs are kept (default: files on the server, through Rex). */
  longUrls?: Pick<LongUrls, "cached" | "store" | "fetch">;
  log?: (m: string) => void;
}

export interface Core {
  control: RexControl;
  /** Called with each model the core publishes; never mid-op, and always once after each op. */
  onModel(fn: (m: Model) => void): () => void;
  /** The last published model. */
  model(): Model;
  run(op: Op): Promise<OpResult>;
  /** Reads every group's view again. */
  refresh(): void;
  stop(): void;
}

/** How long a group whose last tab closed stays in Rex, empty, before it ends. */
const END_EMPTY_AFTER_MS = 2000;

/** A page's block: a terminal that only waits. Its label is the page. */
const pageBlock = (label: string) => ({
  block: { flavor: `${TERMINAL}.shell`, label, options: { shell: "none", command: ["sleep", "2147483647"] } },
});
const LONG_RETRY_MS = 1000;

export function startCore(opts: CoreOptions): Core {
  const log = opts.log ?? (() => {});
  const control = new RexControl({
    connect: opts.connect,
    client: { kind: "other", name: opts.client?.name ?? "panes", version: opts.client?.version ?? "0" },
    log: (m) => log(`[rex] ${m}`),
  });
  const long = opts.longUrls ?? new LongUrls(control, opts.dataUrl);

  // --- the groups --------------------------------------------------------------------------------
  const tracked = new Map<string, SessionMirror>();
  // Ready only once this connection's setup is complete (server identity, every session tracked,
  // session order read). Each new Rex connection starts over at loading.
  type Phase = { state: "offline" } | { state: "loading"; epoch: number } | { state: "ready"; epoch: number; serverId: string; version: string };
  let phase: Phase = { state: "offline" };
  let seq = 0;
  /** Every session's place in the order session.list returns; groups are shown in this order. */
  let order = new Map<string, number>();
  async function refreshOrder() {
    try {
      const { sessions } = await control.call<{ sessions: { session_id: string }[] }>("session.list");
      order = new Map(sessions.map((s, i) => [s.session_id, i]));
      schedule();
    } catch (e) {
      log(`[rex] session.list failed: ${(e as Error).message}`);
    }
  }

  function track(sessionId: string) {
    let m = tracked.get(sessionId);
    if (m) return m;
    m = new SessionMirror(control, sessionId);
    tracked.set(sessionId, m);
    const mirror = m;
    m.onChange((s) => {
      if (s.status === "destroyed" || s.status === "missing") {
        mirror.dispose();
        tracked.delete(sessionId);
        log(`session ${sessionId.slice(-8)} ${s.status}`);
      }
      schedule();
    });
    return m;
  }

  // --- long URLs: read once per key, retried with backoff while it fails ---------------------------
  const reading = new Set<string>();
  const failures = new Map<string, number>();
  const timers = new Set<ReturnType<typeof setTimeout>>();
  function longUrl(sessionId: string, sha: string): string | undefined {
    const hit = long.cached(sha);
    if (hit || reading.has(sha) || phase.state === "offline") return hit;
    reading.add(sha);
    long.fetch(sessionId, sha).then(
      () => {
        reading.delete(sha);
        failures.delete(sha);
        schedule();
      },
      (e) => {
        const n = (failures.get(sha) ?? 0) + 1;
        failures.set(sha, n);
        log(`long URL ${sha.slice(0, 8)} unreadable (${(e as Error).message}); retrying`);
        const t = setTimeout(() => {
          timers.delete(t);
          reading.delete(sha);
          schedule();
        }, Math.min(LONG_RETRY_MS * 2 ** (n - 1), 30_000));
        timers.add(t);
      },
    );
    return undefined;
  }

  control.onState(() => {
    if (control.state !== "open") phase = { state: "offline" };
    schedule();
  });
  control.onReady(async ({ epoch }) => {
    phase = { state: "loading", epoch };
    schedule();
    try {
      const st = await control.call("server.status");
      const serverId = `${st.host_id}:${st.instance_id}`;
      const version = (await control.call("server.version")).rex_version;
      const { sessions } = await control.call<{ sessions: { session_id: string }[] }>("session.attach_all", { event_scope: "session" });
      const exists = new Set(sessions.map((s) => s.session_id));
      for (const [id, m] of tracked) {
        if (exists.has(id)) continue;
        m.dispose();
        tracked.delete(id);
      }
      for (const id of exists) track(id);
      await refreshOrder();
      if (phase.state !== "loading" || phase.epoch !== epoch) return; // a newer connection took over
      phase = { state: "ready", epoch, serverId, version };
      log(`Rex ${version}: ${tracked.size} group(s)`);
    } catch (e) {
      // Stays loading: the browser keeps its tabs as they are until a later connection succeeds.
      log(`[rex] setup failed: ${(e as Error).message}`);
    }
    schedule();
  });
  control.onEvent((ev) => {
    if (phase.state === "offline" || ev.sessionId) return;
    if (ev.type === "session_created") {
      const id = (ev.payload as { session?: { session_id?: string } })?.session?.session_id;
      if (id) track(id);
    }
    // The session order is the same for every Rex client; a move anywhere reorders the groups.
    if (ev.type === "session_moved" || ev.type === "session_created") void refreshOrder();
  });

  /** Sessions that have had a web page since this core started. */
  const paged = new Set<string>();

  function buildModel(): Model {
    const s = ++seq;
    if (phase.state !== "ready") return { seq: s, rex: { state: phase.state } };
    const groups: SessionGroup[] = [];
    for (const [sessionId, mirror] of tracked) {
      const snap = mirror.snapshot();
      // A session whose view hasn't arrived would read as closed: not ready yet.
      if (!snap.view) return { seq: s, rex: { state: "loading" } };
      // On a regular Rex server, a session of terminals isn't a shared group. One that has had a page
      // stays a group once its pages are gone, so browsers close their tabs as its last one closes.
      const { pages, blocks } = pagesIn(snap.view);
      if (pages.length) paged.add(sessionId);
      else if (blocks > 0 && !paged.has(sessionId)) continue;
      groups.push({ ...buildGroup(snap.view, (sha) => longUrl(sessionId, sha)), status: snap.status });
    }
    const at = (sid: string) => order.get(sid) ?? Number.MAX_SAFE_INTEGER;
    groups.sort((a, b) => at(a.sessionId) - at(b.sessionId));
    return { seq: s, rex: { state: "ready", serverId: phase.serverId, version: phase.version, groups } };
  }

  // --- ops ---------------------------------------------------------------------------------------
  /** The label for a page, writing a long URL's file first. The session must be attached. */
  async function pageLabel(sessionId: string, url: string): Promise<string> {
    const { label, long: isLong } = await labelFor(url);
    if (isLong) await long.store(sessionId, url);
    return label;
  }

  /** Resolves once the core's own view of the session has caught up with a change it made. */
  function caughtUp(sessionId: string, revision: number | undefined) {
    const m = tracked.get(sessionId);
    if (!m || revision === undefined) return Promise.resolve();
    return new Promise<void>((resolve) => {
      let finished = false;
      let off: (() => void) | null = null;
      let timer: ReturnType<typeof setTimeout> | null = null;
      const done = () => {
        if (finished) return;
        finished = true;
        off?.();
        if (timer) clearTimeout(timer);
        resolve();
      };
      const check = () => {
        const v = m.snapshot().view;
        if (v && v.revision >= revision) done();
      };
      check();
      if (finished) return;
      off = m.onChange(check);
      timer = setTimeout(done, 3000);
      m.refresh();
    });
  }

  function viewOf(sessionId: string): SessionView {
    const v = tracked.get(sessionId)?.snapshot().view;
    if (!v) throw new Error("that group isn't loaded yet");
    return v;
  }
  const blockIn = (v: SessionView, blockId: string) =>
    (v.windows ?? []).flatMap((w) => (w.layers ?? []).flatMap((l) => l.blocks ?? [])).find((b) => b.block_id === blockId);
  const windowOf = (v: SessionView, blockId: string) =>
    (v.windows ?? []).find((w) => (w.layers ?? []).some((l) => (l.blocks ?? []).some((b) => b.block_id === blockId)));

  async function run(op: Op): Promise<OpResult> {
    switch (op.kind) {
      case "createGroup": {
        // A long URL's file can only be written once the session exists. Until it is, other
        // browsers see the page's key, fail to read the file, and try again.
        const labels = await Promise.all(op.tabs.map((urls) => Promise.all(urls.map((u) => labelFor(u)))));
        const r = await control.call("session.create", {
          ...(op.label ? { label: op.label } : {}),
          initial_windows: labels.map(([a, b]) => ({
            layout: b ? { split: { direction: "horizontal", ratio: 0.5, before: pageBlock(a.label), after: pageBlock(b.label) } } : pageBlock(a.label),
          })),
        });
        track(r.session_id);
        const tabs = (r.initial_windows ?? []).map((w: any) => ({ rexWindowId: w.window_id, blockIds: w.block_ids }));
        await caughtUp(r.session_id, r.revision ?? 0);
        for (const [i, urls] of op.tabs.entries()) for (const [j, url] of urls.entries()) if (labels[i][j].long) await long.store(r.session_id, url);
        return { kind: "createGroup", sessionId: r.session_id, tabs };
      }
      case "addTab": {
        const label = await pageLabel(op.sessionId, op.url);
        const r = await control.call("session.new_window", { session_id: op.sessionId, focus: false, layout: pageBlock(label) });
        let rev = r.revision;
        if (op.beforeRexWindowId !== undefined) {
          rev = (await control.call("session.move_window", { session_id: op.sessionId, window_id: r.window_id, ...(op.beforeRexWindowId ? { before_window_id: op.beforeRexWindowId } : {}) })).revision ?? rev;
        }
        await caughtUp(op.sessionId, rev);
        return { kind: "addTab", rexWindowId: r.window_id, blockId: r.block_ids[0] };
      }
      case "closePane": {
        const v = viewOf(op.sessionId);
        const blocks = (v.windows ?? []).flatMap((w) => (w.layers ?? []).flatMap((l) => (l.blocks ?? []).map((b) => b.block_id)));
        if (blocks.length === 1 && blocks[0] === op.blockId) {
          // The group's last page. Close the page first, so other browsers close their tab (a
          // session that just disappears leaves its tabs alone), then end the session once they've
          // had time to see that.
          const r = await control.call("block.close", { session_id: op.sessionId, block_id: op.blockId });
          await caughtUp(op.sessionId, r.revision);
          const sid = op.sessionId;
          const closedAt = tracked.get(sid)?.snapshot().view?.revision;
          setTimeout(() => {
            // Only if nothing has changed since: another browser may have added a page meanwhile.
            // (session.destroy has no condition of its own, so this narrows the race; it can't close it.)
            const v = tracked.get(sid)?.snapshot().view;
            const pages = (v?.windows ?? []).flatMap((w) => (w.layers ?? []).flatMap((l) => l.blocks ?? [])).length;
            if (control.state !== "open" || !v || v.revision !== closedAt || pages > 0) {
              log(`[rex] keeping ${sid.slice(-8)}: it changed after its last page closed`);
              return;
            }
            control.call("session.destroy", { session_id: sid }).catch((e) => log(`[rex] ending ${sid.slice(-8)} failed: ${(e as Error).message}`));
          }, END_EMPTY_AFTER_MS);
          return { kind: "done" };
        }
        const r = await control.call("block.close", { session_id: op.sessionId, block_id: op.blockId });
        await caughtUp(op.sessionId, r.revision);
        return { kind: "done" };
      }
      case "navigate": {
        const label = await pageLabel(op.sessionId, op.url);
        const r = await control.call("session.set_block_label", { session_id: op.sessionId, block_id: op.blockId, label });
        await caughtUp(op.sessionId, r.revision);
        return { kind: "done" };
      }
      case "split": {
        const r = await control.call("session.move_block", {
          session_id: op.sessionId,
          block_id: op.blockId,
          anchor_block_id: op.anchorBlockId,
          direction: "horizontal",
          side: "after",
        });
        await caughtUp(op.sessionId, r.revision);
        return { kind: "done" };
      }
      case "unsplit": {
        // Rex can't put an existing block in a new window, so the page gets a new block in one.
        const v = viewOf(op.sessionId);
        const label = blockIn(v, op.blockId)?.label;
        if (!readLabel(label)) throw new Error("that block isn't a page");
        const w = windowOf(v, op.blockId);
        const ids = (v.windows ?? []).map((x) => x.window_id!);
        const next = w ? ids[ids.indexOf(w.window_id!) + 1] : undefined;
        const r = await control.call("session.new_window", { session_id: op.sessionId, focus: false, layout: pageBlock(label!) });
        await control.call("session.move_window", { session_id: op.sessionId, window_id: r.window_id, ...(next ? { before_window_id: next } : {}) });
        const c = await control.call("block.close", { session_id: op.sessionId, block_id: op.blockId });
        await caughtUp(op.sessionId, c.revision);
        return { kind: "unsplit", rexWindowId: r.window_id, blockId: r.block_ids[0] };
      }
      case "reorder": {
        let rev: number | undefined;
        for (const id of op.rexWindowIds) rev = (await control.call("session.move_window", { session_id: op.sessionId, window_id: id })).revision ?? rev;
        await caughtUp(op.sessionId, rev);
        return { kind: "done" };
      }
      case "reorderGroups": {
        await refreshOrder();
        const list = [...order.keys()].sort((a, b) => order.get(a)! - order.get(b)!);
        const want = groupOrder(list, op.sessionIds);
        // Walk backwards: each session goes just before the next one, unless it's already ahead of it.
        for (let i = want.length - 2; i >= 0; i--) {
          const [s, next] = [want[i], want[i + 1]];
          if (list.indexOf(s) < list.indexOf(next)) continue;
          await control.call("session.move", { session_id: s, before_session_id: next });
          list.splice(list.indexOf(s), 1);
          list.splice(list.indexOf(next), 0, s);
        }
        order = new Map(list.map((s, i) => [s, i]));
        return { kind: "done" };
      }
      case "unshare": {
        const { pages, blocks } = pagesIn(viewOf(op.sessionId));
        if (pages.length === blocks) {
          await control.call("session.destroy", { session_id: op.sessionId });
          return { kind: "done" };
        }
        // The session has other panes too, such as terminals: only its pages go, and the session stays.
        paged.delete(op.sessionId);
        let rev: number | undefined;
        for (const b of pages) rev = (await control.call("block.close", { session_id: op.sessionId, block_id: b })).revision ?? rev;
        await caughtUp(op.sessionId, rev);
        return { kind: "done" };
      }
      case "rename": {
        const r = await control.call("session.set_label", { session_id: op.sessionId, label: op.label });
        await caughtUp(op.sessionId, r.revision);
        return { kind: "done" };
      }
    }
  }

  // Ops run one at a time. While one runs, models are held, so the browser never sees a half-done
  // change (e.g. a split's old window gone before the op's result says where the page went).
  let opQueue = Promise.resolve();
  let opsRunning = 0;
  function runOp(op: Op): Promise<OpResult> {
    opsRunning++;
    const p = opQueue.then(async () => {
      const started = Date.now();
      try {
        const r = await run(op);
        log(`op ${op.kind} ok (${Date.now() - started}ms)`);
        return r;
      } catch (e) {
        log(`op ${op.kind} failed: ${(e as Error).message}`);
        throw e;
      }
    });
    opQueue = p.then(
      () => {},
      () => {},
    );
    return p.finally(() => {
      opsRunning--;
      if (opsRunning === 0) {
        // Always publish after ops, even if nothing changed: the browser treats any model it got
        // before an op finished as superseded, and waits for this one.
        publishedKey = "";
        schedule();
      }
    });
  }

  // --- publishing ----------------------------------------------------------------------------------
  const listeners = new Set<(m: Model) => void>();
  let timer: ReturnType<typeof setTimeout> | null = null;
  let publishedKey = "";
  let published: Model = { seq: 0, rex: { state: "offline" } };
  function publish() {
    if (opsRunning > 0) return; // published when the ops finish
    const m = buildModel();
    const key = JSON.stringify(m.rex);
    if (key === publishedKey) return;
    publishedKey = key;
    published = m;
    for (const fn of listeners) fn(m);
    const r = m.rex;
    log(`model #${m.seq}: ${r.state !== "ready" ? `rex ${r.state}` : r.groups.map((g) => `${g.sessionId.slice(-8)}@${g.revision}:${g.tabs.length}`).join(" ") || "no groups"}`);
  }
  function schedule() {
    if (timer) return;
    timer = setTimeout(() => {
      timer = null;
      publish();
    }, 50);
  }

  control.start();
  return {
    control,
    onModel(fn) {
      listeners.add(fn);
      return () => listeners.delete(fn);
    },
    model: () => published,
    run: runOp,
    refresh() {
      for (const m of tracked.values()) m.refresh();
      publishedKey = "";
      schedule();
    },
    stop() {
      if (timer) clearTimeout(timer);
      for (const t of timers) clearTimeout(t);
      for (const m of tracked.values()) m.dispose();
      tracked.clear();
      listeners.clear();
      control.stop();
    },
  };
}
