// Headless rex.control.v1 client. No DOM, no Node APIs: the host injects a transport.

import { API_REVISION, SUBPROTOCOL, type RexEvent, type Welcome, type WireError } from "./types.ts";

export interface TransportHandlers {
  onOpen(): void;
  onMessage(text: string): void;
  onClose(code: number, reason: string): void;
}

export interface Transport {
  send(text: string): void;
  close(code?: number, reason?: string): void;
}

/** Opens one WebSocket-like connection to /api/control with subprotocol rex.control.v1. */
export type TransportFactory = (handlers: TransportHandlers) => Transport;

export class RexError extends Error {
  readonly code: string;
  readonly status: number;
  constructor(code: string, message: string, status = 0) {
    super(message);
    this.name = "RexError";
    this.code = code;
    this.status = status;
  }
}

export type ConnectionState = "idle" | "connecting" | "open" | "reconnecting" | "closed" | "fatal";

export interface ReadyInfo {
  /** Increments on every welcome. A response or snapshot from an older epoch is stale. */
  epoch: number;
  clientId: string | null;
  resumed: boolean;
  welcome: Welcome;
}

export interface CallResult<T = any> {
  payload: T;
  /** The response's seq: events with seq <= this are already reflected in payload. */
  seq: number;
  epoch: number;
}

export interface ControlOptions {
  connect: TransportFactory;
  client?: { kind?: string; platform?: string; name?: string; version?: string; label?: string };
  /** Reconnect automatically after an unexpected close. Default true. */
  reconnect?: boolean;
  backoffMs?: { min: number; max: number };
  /** Abort a connection attempt that has no welcome after this long. */
  welcomeTimeoutMs?: number;
  log?: (msg: string) => void;
}

type Listener<T> = (value: T) => void;

interface Pending {
  resolve: (r: CallResult) => void;
  reject: (e: Error) => void;
  method: string;
}

export class RexControl {
  state: ConnectionState = "idle";
  epoch = 0;
  clientId: string | null = null;
  welcome: Welcome | null = null;
  lastError: string | null = null;

  private transport: Transport | null = null;
  private reconnectToken: string | null = null;
  private pending = new Map<string, Pending>();
  private nextId = 1;
  private attempt = 0;
  private timer: ReturnType<typeof setTimeout> | null = null;
  private stopped = false;
  private gotWelcome = false;
  private welcomeTimer: ReturnType<typeof setTimeout> | null = null;

  private readyListeners = new Set<Listener<ReadyInfo>>();
  private eventListeners = new Set<Listener<RexEvent>>();
  private stateListeners = new Set<Listener<ConnectionState>>();

  private opts: ControlOptions;
  constructor(opts: ControlOptions) {
    this.opts = opts;
  }

  onReady(fn: Listener<ReadyInfo>) { this.readyListeners.add(fn); return () => this.readyListeners.delete(fn); }
  onEvent(fn: Listener<RexEvent>) { this.eventListeners.add(fn); return () => this.eventListeners.delete(fn); }
  onState(fn: Listener<ConnectionState>) { this.stateListeners.add(fn); return () => this.stateListeners.delete(fn); }

  start() {
    this.stopped = false;
    this.open();
  }

  /** Close with a close frame; the server ends the client at once. No reconnect. */
  stop() {
    this.stopped = true;
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
    this.clearWelcomeTimer();
    const t = this.transport;
    this.transport = null;
    this.failPending(new RexError("disconnected", "client stopped"));
    t?.close(1000, "bye");
    this.setState("closed");
  }

  /** Drop the connection without a close frame, as a network loss would. For tests and demos. */
  simulateDrop() {
    const t = this.transport;
    if (!t) return;
    // 4000 is a private-use close code; it's treated as an unexpected close and triggers reconnect.
    this.handleClose(t, 4000, "simulated drop");
    t.close(4000, "simulated drop");
  }

  call<T = any>(method: string, payload?: unknown): Promise<T> {
    return this.callRaw<T>(method, payload).then((r) => r.payload);
  }

  callRaw<T = any>(method: string, payload?: unknown): Promise<CallResult<T>> {
    if (this.state !== "open" || !this.transport) {
      return Promise.reject(new RexError("disconnected", `not connected (${this.state})`));
    }
    const id = String(this.nextId++);
    const msg = JSON.stringify(payload === undefined ? { type: "request", id, method } : { type: "request", id, method, payload });
    const max = this.welcome?.limits?.max_message_bytes ?? 65536;
    if (new TextEncoder().encode(msg).length > max) {
      return Promise.reject(new RexError("too_large", `request exceeds ${max} bytes`));
    }
    return new Promise<CallResult<T>>((resolve, reject) => {
      this.pending.set(id, { resolve, reject, method });
      this.transport!.send(msg);
    });
  }

  // --- internals -----------------------------------------------------------------------------

  private setState(s: ConnectionState) {
    if (this.state === s) return;
    this.state = s;
    for (const fn of this.stateListeners) fn(s);
  }

  private log(m: string) {
    this.opts.log?.(m);
  }

  private open() {
    this.gotWelcome = false;
    this.setState(this.epoch === 0 ? "connecting" : "reconnecting");
    let t: Transport | null = null;
    this.clearWelcomeTimer();
    this.welcomeTimer = setTimeout(() => {
      if (t && this.transport === t && !this.gotWelcome) {
        this.log("no welcome in time; retrying");
        this.handleClose(t, 4001, "welcome timeout");
        t.close(4001, "welcome timeout");
      }
    }, this.opts.welcomeTimeoutMs ?? 10_000);
    t = this.opts.connect({
      onOpen: () => {
        if (this.transport !== t) return;
        const hello: Record<string, unknown> = {
          type: "hello",
          api_revision: API_REVISION,
          api_min_revision: API_REVISION,
          client: this.opts.client ?? { kind: "other", name: "rex-web-client", version: "0.1.0" },
        };
        if (this.reconnectToken) hello.reconnect_token = this.reconnectToken;
        const text = JSON.stringify(hello);
        if (text.length >= 512) {
          // Spec: keep the whole hello under 512 bytes. Drop the descriptive client info rather than fail.
          delete hello.client;
        }
        t!.send(JSON.stringify(hello));
      },
      onMessage: (text) => {
        if (this.transport !== t) return;
        this.handleMessage(text);
      },
      onClose: (code, reason) => {
        if (t) this.handleClose(t, code, reason);
      },
    });
    this.transport = t;
  }

  private handleMessage(text: string) {
    let msg: any;
    try {
      msg = JSON.parse(text);
    } catch {
      this.log("ignoring non-JSON message");
      return;
    }
    if (!this.gotWelcome) {
      if (msg?.type !== "welcome" || msg.protocol !== SUBPROTOCOL) {
        this.lastError = `expected welcome for ${SUBPROTOCOL}, got ${msg?.type}/${msg?.protocol}`;
        this.fatal(this.lastError);
        return;
      }
      this.gotWelcome = true;
      this.clearWelcomeTimer();
      const w = msg as Welcome;
      if ((w.api_revision ?? 0) !== API_REVISION) {
        // We asked for api_min_revision = API_REVISION, so a compliant server never lands here.
        this.fatal(`server chose API revision ${w.api_revision ?? 0}; this client needs ${API_REVISION}`);
        return;
      }
      this.welcome = w;
      this.reconnectToken = w.client?.reconnect_token ?? null;
      this.clientId = w.client?.id ?? null;
      this.epoch++;
      this.attempt = 0;
      this.lastError = null;
      this.setState("open");
      const info: ReadyInfo = { epoch: this.epoch, clientId: this.clientId, resumed: !!w.client?.resumed, welcome: w };
      for (const fn of this.readyListeners) fn(info);
      return;
    }
    switch (msg?.type) {
      case "response": {
        const p = this.pending.get(msg.id);
        if (!p) return;
        this.pending.delete(msg.id);
        if (msg.error) {
          const e = msg.error as WireError;
          p.reject(new RexError(e.code, `${p.method}: ${e.message}`, e.status));
        } else {
          p.resolve({ payload: msg.payload, seq: msg.seq ?? 0, epoch: this.epoch });
        }
        return;
      }
      case "event": {
        const outer = msg.payload ?? {};
        let ev: RexEvent;
        if (outer.type === "session_event") {
          const inner = outer.payload?.event ?? {};
          ev = { seq: msg.seq, type: inner.type, payload: inner.payload, sessionId: outer.payload?.session_id };
        } else {
          ev = { seq: msg.seq, type: outer.type, payload: outer.payload };
        }
        for (const fn of this.eventListeners) fn(ev);
        return;
      }
      default:
        return; // Unknown message types are skipped, per spec.
    }
  }

  private clearWelcomeTimer() {
    if (this.welcomeTimer) clearTimeout(this.welcomeTimer);
    this.welcomeTimer = null;
  }

  private failPending(err: Error) {
    const ps = [...this.pending.values()];
    this.pending.clear();
    for (const p of ps) p.reject(err);
  }

  private fatal(reason: string) {
    this.clearWelcomeTimer();
    this.lastError = reason;
    this.stopped = true;
    const t = this.transport;
    this.transport = null;
    this.failPending(new RexError("fatal", reason));
    t?.close(1000, "fatal");
    this.setState("fatal");
  }

  private handleClose(t: Transport, code: number, reason: string) {
    if (this.transport !== t) return;
    this.transport = null;
    this.clearWelcomeTimer();
    // Responses to in-flight requests are lost; the server may still have run them.
    this.failPending(new RexError("disconnected", `connection closed (${code} ${reason})`));
    if (this.stopped) return;
    if (code === 1008 && /no common API revision/i.test(reason)) {
      this.fatal(`incompatible server: ${reason}`);
      return;
    }
    if (code === 1002 || code === 1003 || code === 1007) {
      this.fatal(`protocol error (${code}): ${reason}`);
      return;
    }
    this.lastError = `closed ${code}${reason ? ` ${reason}` : ""}`;
    if (this.opts.reconnect === false) {
      this.setState("closed");
      return;
    }
    const { min, max } = this.opts.backoffMs ?? { min: 250, max: 5000 };
    const delay = Math.min(max, min * 2 ** this.attempt++);
    this.setState("reconnecting");
    this.log(`reconnecting in ${delay}ms (${this.lastError})`);
    this.timer = setTimeout(() => {
      this.timer = null;
      if (!this.stopped) this.open();
    }, delay);
  }
}
