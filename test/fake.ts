// A scripted in-memory Rex server end for unit tests of the protocol module.
import type { TransportFactory, TransportHandlers } from "../src/protocol/control.ts";

export interface FakeConn {
  handlers: TransportHandlers;
  sent: any[];
  closed: { code?: number; reason?: string } | null;
  seq: number;
  open(): void;
  welcome(extra?: Record<string, unknown>): void;
  reply(id: string, payload: unknown, seq?: number): void;
  fail(id: string, code: string, status?: number): void;
  event(type: string, payload: unknown, sessionId?: string): void;
  drop(code?: number, reason?: string): void;
  requests(method?: string): any[];
}

export function fakeServer() {
  const conns: FakeConn[] = [];
  const factory: TransportFactory = (handlers) => {
    const c: FakeConn = {
      handlers,
      sent: [],
      closed: null,
      seq: 0,
      open: () => handlers.onOpen(),
      welcome: (extra = {}) =>
        handlers.onMessage(
          JSON.stringify({
            type: "welcome",
            protocol: "rex.control.v1",
            limits: { max_message_bytes: 1048576 },
            api_revision: 24,
            client: { id: "client:1", reconnect_token: `tok${conns.length}`, resumed: conns.length > 1 },
            ...extra,
          }),
        ),
      reply: (id, payload, seq) => handlers.onMessage(JSON.stringify({ type: "response", id, seq: seq ?? c.seq, payload })),
      fail: (id, code, status = 400) =>
        handlers.onMessage(JSON.stringify({ type: "response", id, seq: c.seq, error: { code, message: code, status } })),
      event: (type, payload, sessionId) => {
        c.seq++;
        const inner = { type, payload };
        const outer = sessionId ? { type: "session_event", payload: { session_id: sessionId, event: inner } } : inner;
        handlers.onMessage(JSON.stringify({ type: "event", seq: c.seq, payload: outer }));
      },
      drop: (code = 1006, reason = "") => handlers.onClose(code, reason),
      requests: (method) => c.sent.filter((m) => m.type === "request" && (!method || m.method === method)),
    };
    conns.push(c);
    return {
      send: (t) => c.sent.push(JSON.parse(t)),
      close: (code, reason) => {
        c.closed = { code, reason };
      },
    };
  };
  return { factory, conns, last: () => conns[conns.length - 1] };
}

export const tick = () => new Promise((r) => setImmediate(r));

export function view(revision: number, ratio = 0.5, extra: Partial<Record<string, unknown>> = {}) {
  return {
    revision,
    session_id: "session:s",
    label: "demo",
    active_window_id: "window:w",
    windows: [
      {
        window_id: "window:w",
        label: "apps",
        focused_block_id: "block:a",
        layers: [
          {
            layer_id: "layer:l",
            kind: "tiled",
            bounds: [0, 0, 1, 1],
            layout: {
              rect: [0, 0, 1, 1],
              split: {
                split_id: "split:1",
                direction: "horizontal",
                ratio,
                before: { rect: [0, 0, ratio, 1], block_id: "block:a" },
                after: { rect: [ratio, 0, 1 - ratio, 1], block_id: "block:b" },
              },
            },
            blocks: [
              { block_id: "block:a", label: "left", creator_name: "com.superlogical.terminal", flavor: "com.superlogical.terminal.shell" },
              { block_id: "block:b", label: "right", creator_name: "com.superlogical.terminal", flavor: "com.superlogical.terminal.shell" },
            ],
          },
        ],
      },
    ],
    ...extra,
  };
}
