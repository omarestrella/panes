// Keeps a read-only copy of one Rex session's view, following the spec's rules:
// attach -> apply view -> refetch on session_view_changed with a newer revision.
// It never authors layout; Rex is the only source of truth.

import { RexControl, RexError, type ReadyInfo } from "./control.ts";
import type { RexEvent, SessionView } from "./types.ts";

export type MirrorStatus = "waiting" | "attaching" | "live" | "stale" | "missing" | "destroyed" | "error";

export interface MirrorSnapshot {
  status: MirrorStatus;
  view: SessionView | null;
  /** The highest revision any event or response has mentioned. */
  knownRevision: number;
  epoch: number;
  error: string | null;
}

export class SessionMirror {
  status: MirrorStatus = "waiting";
  view: SessionView | null = null;
  error: string | null = null;
  /** Epoch of the connection the current view was read on. */
  private viewEpoch = 0;
  private knownRevision = 0;
  /** Events with seq <= this were already included in the attach result (current epoch). */
  private attachSeq = 0;
  private attached = false;
  private bufferedBeforeAttach: RexEvent[] = [];
  private fetching = false;
  private fetchAgain = false;
  private listeners = new Set<(s: MirrorSnapshot) => void>();
  private disposers: Array<() => void> = [];

  private control: RexControl;
  readonly sessionId: string;
  constructor(control: RexControl, sessionId: string) {
    this.control = control;
    this.sessionId = sessionId;
    this.disposers.push(
      control.onReady((info) => void this.attach(info)),
      control.onEvent((ev) => this.onEvent(ev)),
      control.onState((s) => {
        if (s === "reconnecting" || s === "closed" || s === "fatal") {
          this.attached = false;
          if (this.status === "live") this.setStatus("stale");
        }
      }),
    );
    if (control.state === "open") void this.attach({ epoch: control.epoch } as ReadyInfo);
  }

  onChange(fn: (s: MirrorSnapshot) => void) {
    this.listeners.add(fn);
    fn(this.snapshot());
    return () => this.listeners.delete(fn);
  }

  snapshot(): MirrorSnapshot {
    return { status: this.status, view: this.view, knownRevision: this.knownRevision, epoch: this.viewEpoch, error: this.error };
  }

  dispose() {
    for (const d of this.disposers) d();
    this.listeners.clear();
  }

  /** Ask for a fresh view now (coalesced with any fetch in flight). */
  refresh() {
    void this.fetchView();
  }

  // --- internals -----------------------------------------------------------------------------

  private emit() {
    const s = this.snapshot();
    for (const fn of this.listeners) fn(s);
  }

  private setStatus(s: MirrorStatus, error: string | null = null) {
    this.status = s;
    this.error = error;
    this.emit();
  }

  private async attach(info: Pick<ReadyInfo, "epoch">) {
    const epoch = info.epoch;
    this.attached = false;
    this.attachSeq = 0;
    this.bufferedBeforeAttach = [];
    this.setStatus("attaching");
    try {
      const r = await this.control.callRaw<{ client_id: string; view: SessionView }>("session.attach", {
        session_id: this.sessionId,
      });
      if (r.epoch !== this.control.epoch || epoch !== this.control.epoch) return; // stale connection
      this.attached = true;
      this.attachSeq = r.seq;
      this.apply(r.payload.view, r.epoch);
      this.setStatus("live");
      // Events that arrived before the response: skip those the view already includes. Replayed
      // after going live, so a held session_destroyed isn't overwritten.
      const held = this.bufferedBeforeAttach;
      this.bufferedBeforeAttach = [];
      for (const ev of held) if (ev.seq > this.attachSeq) this.onEvent(ev);
      if (this.attached && this.knownRevision > (this.view?.revision ?? 0)) void this.fetchView();
    } catch (e) {
      if (epoch !== this.control.epoch) return;
      const err = e as RexError;
      if (err.code === "session_not_found") this.setStatus("missing", err.message);
      else if (err.code !== "disconnected") this.setStatus("error", err.message);
    }
  }

  private onEvent(ev: RexEvent) {
    if (ev.sessionId !== this.sessionId && !(ev.type === "session_destroyed" && ev.payload?.session_id === this.sessionId)) return;
    if (!this.attached) {
      this.bufferedBeforeAttach.push(ev);
      return;
    }
    switch (ev.type) {
      case "session_view_changed": {
        const rev = Number(ev.payload?.revision ?? 0);
        if (rev > this.knownRevision) this.knownRevision = rev;
        // Events can arrive out of revision order; only refetch for something newer than we hold.
        if (rev > (this.view?.revision ?? 0)) void this.fetchView();
        return;
      }
      case "session_destroyed":
        this.attached = false;
        this.setStatus("destroyed");
        return;
      default:
        return; // window_created, block_created, etc. are all followed by session_view_changed.
    }
  }

  private async fetchView() {
    if (this.fetching) {
      this.fetchAgain = true;
      return;
    }
    this.fetching = true;
    try {
      do {
        this.fetchAgain = false;
        const epoch = this.control.epoch;
        let r;
        try {
          r = await this.control.callRaw<SessionView>("session.view", { session_id: this.sessionId });
        } catch (e) {
          const err = e as RexError;
          if (err.code === "session_not_found") this.setStatus("missing", err.message);
          return; // disconnected: the next welcome triggers a full re-attach.
        }
        if (r.epoch !== epoch || epoch !== this.control.epoch) return; // response from a dead connection
        this.apply(r.payload, r.epoch);
      } while (this.fetchAgain && this.knownRevision > (this.view?.revision ?? 0));
    } finally {
      this.fetching = false;
    }
  }

  /** Accept a view if it's newer than ours, or if it's the first one read on a new connection. */
  private apply(view: SessionView, epoch: number) {
    const cur = this.view;
    const newer = !cur || epoch !== this.viewEpoch || view.revision > cur.revision;
    if (view.revision > this.knownRevision) this.knownRevision = view.revision;
    if (!newer) return;
    this.view = view;
    this.viewEpoch = epoch;
    this.emit();
  }
}
