// The Rex server's address, and the control connection over the platform's WebSocket.

import type { TransportFactory } from "../protocol/control.ts";
import { SUBPROTOCOL } from "../protocol/types.ts";

/**
 * The server's WebSocket base from what a person types: a host name (rex.tailnet.ts.net), or an
 * https://, http://, wss:// or ws:// URL. Only the scheme, host and port are kept. Plain ws:// is
 * allowed only for localhost: anything else must be encrypted.
 */
export function serverBase(input: string): string | null {
  let s = input.trim();
  if (!s) return null;
  if (!/^[a-z]+:\/\//i.test(s)) s = `wss://${s}`;
  let u: URL;
  try {
    u = new URL(s);
  } catch {
    return null;
  }
  const scheme = { "https:": "wss:", "wss:": "wss:", "http:": "ws:", "ws:": "ws:" }[u.protocol];
  // Browsers differ on what a host may hold: Chromium keeps "not a server" as not%20a%20server.
  // Allow only a DNS name or an IP address.
  if (!scheme || !/^([a-z0-9]([a-z0-9-]*[a-z0-9])?)(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)*\.?$|^\[[0-9a-f:.]+\]$/i.test(u.hostname)) return null;
  if (scheme === "ws:" && !["localhost", "127.0.0.1", "[::1]"].includes(u.hostname)) return null;
  return `${scheme}//${u.host}`;
}

export function webSocketTransport(url: string): TransportFactory {
  return (h) => {
    const ws = new WebSocket(url, SUBPROTOCOL);
    ws.onopen = () => h.onOpen();
    ws.onmessage = (e) => {
      if (typeof e.data === "string") h.onMessage(e.data);
    };
    ws.onclose = (e) => h.onClose(e.code, e.reason);
    return {
      send: (t) => ws.readyState === WebSocket.OPEN && ws.send(t),
      close: (code, reason) => {
        try {
          ws.close(code === 1000 || (code !== undefined && code >= 3000 && code <= 4999) ? code : 1000, reason);
        } catch {
          ws.close();
        }
      },
    };
  };
}
