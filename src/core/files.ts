// Long URLs, kept as files on the Rex server's machine: ~/.panes/urls/<sha256 of the URL>.
// Rex's fs block reads and writes them (com.superlogical.fs: upload_begin and download_begin, each
// carrying a tar over a rex.data.bytes.v1 data connection). fs blocks don't survive a server
// restart, so one is made for each transfer and closed after it.

import type { RexControl } from "../protocol/control.ts";
import { createTar, parseTar } from "nanotar";
import { sha256 } from "./url.ts";

const DIR = ".panes/urls";
const MAX_URL_BYTES = 64 * 1024;
const TIMEOUT_MS = 15_000;

// --- tar: nanotar writes and reads it -------------------------------------------------------------
type Bytes = Uint8Array<ArrayBuffer>;
const enc = new TextEncoder();
const dec = new TextDecoder();

/** A tar of ~/.panes/urls/<sha> holding the URL: private to the user, like the rest of ~/.panes. */
export function urlTar(sha: string, url: string): Bytes {
  const attrs = { uid: 0, gid: 0 };
  const t = createTar([
    { name: ".panes/", attrs: { ...attrs, mode: "700" } },
    { name: `${DIR}/`, attrs: { ...attrs, mode: "700" } },
    { name: `${DIR}/${sha}`, data: enc.encode(url), attrs: { ...attrs, mode: "600" } },
  ]);
  // nanotar pads to 10 KiB records but leaves out the two zero blocks that end an archive when the
  // entries fill those records exactly: always add them.
  return concat([new Uint8Array(t), new Uint8Array(1024)]);
}

/** The first regular file's contents in a tar, as text. */
export function fileText(t: Bytes): string | null {
  // nanotar reads `data.buffer` from its start, so hand it an array that owns its buffer.
  const file = parseTar(t.slice()).find((f) => f.type === "file");
  return file?.data ? dec.decode(file.data) : null;
}

function concat(parts: Bytes[]): Bytes {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let at = 0;
  for (const p of parts) {
    out.set(p, at);
    at += p.length;
  }
  return out;
}

// --- data connections ---------------------------------------------------------------------------------
function ticketBytes(ticket: string): Bytes {
  const b64 = ticket.replace(/-/g, "+").replace(/_/g, "/");
  return Uint8Array.from(atob(b64 + "=".repeat((4 - (b64.length % 4)) % 4)), (c) => c.charCodeAt(0));
}

/**
 * One rex.data.bytes.v1 stream: HELLO with the ticket, WELCOME, then either the upload (sent, then
 * an empty message to end it) or the download (received until the server closes with 1000).
 */
export function bytesStream(dataUrl: string, ticket: string, opts: { upload?: Bytes; maxBytes?: number }): Promise<Bytes> {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(dataUrl, "rex.data.bytes.v1");
    ws.binaryType = "arraybuffer";
    const got: Bytes[] = [];
    let size = 0;
    let welcomed = false;
    let ended = false;
    const fail = (why: string) => {
      if (ended) return;
      ended = true;
      clearTimeout(timer);
      try {
        ws.close();
      } catch {}
      reject(new Error(why));
    };
    const timer = setTimeout(() => fail("the file transfer timed out"), TIMEOUT_MS);
    ws.onopen = () => ws.send(concat([new Uint8Array([0x01]), ticketBytes(ticket)]));
    ws.onmessage = (e) => {
      const b = new Uint8Array(e.data as ArrayBuffer);
      if (!welcomed) {
        if (b[0] !== 0x81) return fail(`the server refused the file transfer (${b[1] ?? "?"})`);
        welcomed = true;
        if (opts.upload) {
          for (let i = 0; i < opts.upload.length; i += 65536) ws.send(opts.upload.subarray(i, i + 65536));
          ws.send(new Uint8Array(0));
        }
        return;
      }
      size += b.length;
      if (size > (opts.maxBytes ?? MAX_URL_BYTES)) return fail("the file is too large");
      got.push(b);
    };
    ws.onerror = () => fail("the file transfer failed");
    ws.onclose = (e) => {
      if (ended) return;
      ended = true;
      clearTimeout(timer);
      if (e.code === 1000 && welcomed) resolve(concat(got));
      else reject(new Error(`the file transfer ended early (${e.code})`));
    };
  });
}

// --- long URLs ------------------------------------------------------------------------------------------
export class LongUrls {
  private known = new Map<string, string>();
  private control: RexControl;
  private dataUrl: string;
  constructor(control: RexControl, dataUrl: string) {
    this.control = control;
    this.dataUrl = dataUrl;
  }

  /** The URL for a key, if this browser has it already. */
  cached(sha: string): string | undefined {
    return this.known.get(sha);
  }

  /** Writes the URL's file on the server's machine. The session must be attached. */
  async store(sessionId: string, url: string): Promise<void> {
    const sha = await sha256(url);
    const body = urlTar(sha, url);
    await this.withFsBlock(sessionId, async (blockId) => {
      const r = await this.control.call<{ ticket: string }>("com.superlogical.fs.upload_begin", {
        session_id: sessionId,
        block_id: blockId,
        args: { ref: `upload:${crypto.randomUUID()}`, path: "", roots: 1, entries: 3, size: enc.encode(url).length },
      });
      await bytesStream(this.dataUrl, r.ticket, { upload: body });
    });
    this.known.set(sha, url);
  }

  /** Reads a long URL's file, checked against its hash. The session must be attached. */
  async fetch(sessionId: string, sha: string): Promise<string> {
    const hit = this.known.get(sha);
    if (hit) return hit;
    const t = await this.withFsBlock(sessionId, async (blockId) => {
      const r = await this.control.call<{ ticket: string }>("com.superlogical.fs.download_begin", {
        session_id: sessionId,
        block_id: blockId,
        args: { ref: `download:${crypto.randomUUID()}`, paths: [`${DIR}/${sha}`] },
      });
      return bytesStream(this.dataUrl, r.ticket, { maxBytes: MAX_URL_BYTES + 2048 });
    });
    const url = fileText(t) ?? "";
    if ((await sha256(url)) !== sha) throw new Error("a long URL's file doesn't match its key");
    this.known.set(sha, url);
    return url;
  }

  private async withFsBlock<T>(sessionId: string, fn: (blockId: string) => Promise<T>): Promise<T> {
    const b = await this.control.call<{ block_id: string }>("session.new_block", {
      session_id: sessionId,
      flavor: "com.superlogical.fs.fs",
      label: "panes files",
      options: { working_dir: "~" },
    });
    try {
      return await fn(b.block_id);
    } finally {
      await this.control.call("block.close", { session_id: sessionId, block_id: b.block_id }).catch(() => {});
    }
  }
}
