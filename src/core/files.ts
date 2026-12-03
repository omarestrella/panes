// Long URLs, kept as files on the Rex server's machine: ~/.panes/urls/<sha256 of the URL>.
// Rex's fs block reads and writes them (com.superlogical.fs: upload_begin and download_begin, each
// carrying a tar over a rex.data.bytes.v1 data connection). fs blocks don't survive a server
// restart, so one is made for each transfer and closed after it.

import type { RexControl } from "../protocol/control.ts";
import { sha256 } from "./url.ts";

const DIR = ".panes/urls";
const MAX_URL_BYTES = 64 * 1024;
const TIMEOUT_MS = 15_000;

// --- tar (ustar): just enough for directories and small files ---------------------------------------
type Bytes = Uint8Array<ArrayBuffer>;
const enc = new TextEncoder();
const dec = new TextDecoder();

function header(name: string, size: number, dir: boolean): Bytes {
  const h = new Uint8Array(512);
  const put = (s: string, at: number) => h.set(enc.encode(s), at);
  const oct = (n: number, len: number) => n.toString(8).padStart(len - 1, "0") + "\0";
  put(name, 0);
  put(oct(dir ? 0o700 : 0o600, 8), 100);
  put(oct(0, 8), 108);
  put(oct(0, 8), 116);
  put(oct(size, 12), 124);
  put(oct(Math.floor(Date.now() / 1000), 12), 136);
  put("        ", 148); // the checksum counts its own field as spaces
  put(dir ? "5" : "0", 156);
  put("ustar\0", 257);
  put("00", 263);
  put(oct(h.reduce((a, b) => a + b, 0), 7) + " ", 148);
  return h;
}

export function tar(entries: { name: string; data?: Bytes }[]): Bytes {
  const parts: Bytes[] = [];
  for (const e of entries) {
    parts.push(header(e.name, e.data?.length ?? 0, !e.data));
    if (e.data) {
      const body = new Uint8Array(Math.ceil(e.data.length / 512) * 512);
      body.set(e.data);
      parts.push(body);
    }
  }
  parts.push(new Uint8Array(1024));
  return concat(parts);
}

/** The first regular file in a tar. */
export function firstFile(t: Bytes): Bytes | null {
  for (let at = 0; at + 512 <= t.length; ) {
    const h = t.subarray(at, at + 512);
    if (h.every((b) => b === 0)) return null;
    const size = parseInt(dec.decode(h.subarray(124, 136)).replace(/\0/g, "").trim() || "0", 8);
    const type = String.fromCharCode(h[156]);
    if (type === "0" || type === "\0") return t.slice(at + 512, at + 512 + size);
    at += 512 + Math.ceil(size / 512) * 512;
  }
  return null;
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
    const data = enc.encode(url);
    const body = tar([{ name: ".panes/" }, { name: `${DIR}/` }, { name: `${DIR}/${sha}`, data }]);
    await this.withFsBlock(sessionId, async (blockId) => {
      const r = await this.control.call<{ ticket: string }>("com.superlogical.fs.upload_begin", {
        session_id: sessionId,
        block_id: blockId,
        args: { ref: `upload:${crypto.randomUUID()}`, path: "", roots: 1, entries: 3, size: data.length },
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
    const file = firstFile(t);
    const url = file ? dec.decode(file) : "";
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
