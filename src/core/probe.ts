// Checks a server address before Panes connects to it: is there a Rex server, does it let Panes in,
// and which groups would open.

import { RexControl, type TransportFactory } from "../protocol/control.ts";
import { pagesIn } from "./model.ts";
import type { SessionView } from "../protocol/types.ts";
import { serverBase, webSocketTransport } from "./transport.ts";

export type ProbeResult =
  /** Not something Panes can connect to (a typo, or plain ws:// to another computer). */
  | { kind: "invalid" }
  /** Nothing answered at that address. */
  | { kind: "unreachable" }
  /** A server answered over HTTPS, but its WebSocket refused Panes: no origin pattern for this extension. */
  | { kind: "not_allowed" }
  /** A Rex server that Panes can't work with. */
  | { kind: "incompatible"; message: string }
  /** A Rex server that lets Panes in. `groups` are the labels of its sessions with web pages (or no
   * panes yet): the shared groups. Sessions of terminals only aren't groups. */
  | { kind: "ready"; version: string; groups: string[] };

export interface ProbeDeps {
  connect?: (url: string) => TransportFactory;
  /** Resolves when anything answers at the URL, rejects when nothing does. */
  answers?: (url: string, signal: AbortSignal) => Promise<unknown>;
  timeoutMs?: number;
}

// A no-cors request can't read the reply, only whether there was one, and needs no host permission.
const fetchAnswers = (url: string, signal: AbortSignal) => fetch(url, { mode: "no-cors", cache: "no-store", credentials: "omit", signal });

/** Sessions looked into, at most: a regular Rex server can have many. */
const MAX_SESSIONS = 50;

export async function probe(input: string, signal: AbortSignal, deps: ProbeDeps = {}): Promise<ProbeResult> {
  const base = serverBase(input);
  if (!base) return { kind: "invalid" };
  const timeoutMs = deps.timeoutMs ?? 8000;

  const control = new RexControl({
    connect: (deps.connect ?? webSocketTransport)(`${base}/api/control`),
    client: { kind: "other", name: "panes-probe", version: "0" },
    reconnect: false,
    welcomeTimeoutMs: timeoutMs,
  });
  const stop = () => control.stop();
  signal.addEventListener("abort", stop);
  try {
    const outcome = await new Promise<"open" | "closed" | "fatal">((resolve) => {
      control.onState((st) => {
        if (st === "open" || st === "closed" || st === "fatal") resolve(st);
      });
      control.start();
    });
    if (signal.aborted) return { kind: "unreachable" };
    if (outcome === "fatal") return { kind: "incompatible", message: control.lastError ?? "This Rex server doesn't work with Panes." };
    if (outcome === "open") {
      const [{ rex_version }, { sessions }] = await Promise.all([
        control.call<{ rex_version: string }>("server.version"),
        control.call<{ sessions: { session_id: string; label: string }[] | null }>("session.list"),
      ]);
      // Rex only shows a session's panes to a connection attached to it.
      const groups: string[] = [];
      for (const s of (sessions ?? []).slice(0, MAX_SESSIONS)) {
        const { view } = await control.call<{ view: SessionView }>("session.attach", { session_id: s.session_id });
        const { pages, blocks } = pagesIn(view);
        if (pages.length || !blocks) groups.push(s.label);
      }
      return { kind: "ready", version: rex_version, groups };
    }
  } catch (e) {
    if (signal.aborted) return { kind: "unreachable" };
    return { kind: "incompatible", message: (e as Error).message };
  } finally {
    signal.removeEventListener("abort", stop);
    control.stop();
  }

  // The WebSocket failed. A browser gives the same close for "no server" and "origin not allowed",
  // so ask whether anything answers over plain HTTPS.
  const timeout = AbortSignal.timeout(timeoutMs);
  const either = AbortSignal.any([signal, timeout]);
  try {
    await (deps.answers ?? fetchAnswers)(base.replace(/^ws/, "http") + "/", either);
    return { kind: "not_allowed" };
  } catch {
    return { kind: "unreachable" };
  }
}
