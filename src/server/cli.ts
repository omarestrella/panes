#!/usr/bin/env node
// @omarestrella/panes: runs a Rex server for Panes (npx @omarestrella/panes; also bunx, pnpx).
//
// The server is separate from any other Rex server on this machine: its own socket and its own
// state, reachable only over your tailnet as an embedded Tailscale node, and open to the Panes
// extension's IDs. It walks through the first run's Tailscale approval, then prints the address to
// enter in the extension. Needs Rex 1.0.1 or newer (for --websocket-origin-pattern).
//
// `daemon start|stop|status` runs the same server in the background with `rex -S <socket> server
// start`, so Rex looks after it: its log (rex server logs), status and stop. -S keeps it apart from
// your regular Rex server.
//
// Runs on Node 20 or newer, or Bun: only node: modules, no dependencies.

import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { EXTENSION_IDS, VERSION } from "../product.ts";

const HELP = `panes ${VERSION}: run a Rex server for the Panes browser extension

Usage:
  npx @omarestrella/panes [options]                 run the server in this terminal
  npx @omarestrella/panes daemon start [options]    run it in the background
  npx @omarestrella/panes daemon stop [options]     stop it
  npx @omarestrella/panes daemon status [options]   show whether it's running, and its address

Options:
  --hostname NAME       the server's device name on your tailnet (default: panes)
  --state-dir DIR       where the server keeps its sessions, Tailscale identity and log
                        (default: ${defaultStateDir("panes")})
  --extension-id ID     also allow this extension ID (repeatable)
  -h, --help            show this help

daemon stop and status find the server by --hostname, so pass the one you started it with.
`;

function defaultStateDir(hostname: string): string {
  const home = os.homedir();
  const base = process.platform === "darwin" ? path.join(home, "Library/Application Support/Panes") : path.join(process.env.XDG_STATE_HOME || path.join(home, ".local/state"), "panes");
  return path.join(base, hostname === "panes" ? "server" : `server-${hostname}`);
}

function fail(message: string): never {
  console.error(`panes: ${message}`);
  process.exit(1);
}

// --- options ----------------------------------------------------------------------------------------
// `daemon <command>` can come before or after the options (bun run server daemon start puts it after).
const args = process.argv.slice(2);
let command: "run" | "start" | "stop" | "status" = "run";
let HOSTNAME = "panes";
let STATE: string | null = null;
const ids = [...EXTENSION_IDS];
for (let i = 0; i < args.length; i++) {
  const a = args[i];
  const value = () => args[++i] ?? fail(`${a} needs a value`);
  if (a === "daemon") {
    const sub = args[++i];
    if (sub !== "start" && sub !== "stop" && sub !== "status") fail(`daemon takes start, stop or status${sub ? `, not ${sub}` : ""} (see --help)`);
    command = sub;
  } else if (a === "-h" || a === "--help") {
    process.stdout.write(HELP);
    process.exit(0);
  } else if (a === "--hostname") HOSTNAME = value();
  else if (a === "--state-dir") STATE = path.resolve(value());
  else if (a === "--extension-id") ids.push(value());
  else fail(`unknown option ${a} (see --help)`);
}
if (!/^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$/.test(HOSTNAME)) fail("--hostname takes a tailnet device name: lowercase letters, digits and dashes");
for (const id of ids) if (!/^[a-p]{32}$/.test(id)) fail(`${id} isn't an extension ID (32 letters from a to p)`);
if (process.platform === "win32") fail("Windows isn't supported yet");
const STATE_DIR = STATE ?? defaultStateDir(HOSTNAME);
// Short, per user and per server: Unix socket paths max out near 104 bytes.
const SOCKET = path.join(process.env.XDG_RUNTIME_DIR || os.tmpdir(), `panes-server-${HOSTNAME}.sock`);
const SELF = "npx @omarestrella/panes";
const sameServer = HOSTNAME === "panes" ? "" : ` --hostname ${HOSTNAME}`;
const SERVER_OPTS = ["--state-dir", STATE_DIR, "--tailscale", "--tailscale-hostname", HOSTNAME, ...[...new Set(ids)].flatMap((id) => ["--websocket-origin-pattern", id])];

const NO_REX = "rex isn't installed, or isn't on your PATH. Install Rex first: https://www.superlogical.com/rex/";
/** rex, aimed at this server's socket. Never autostarts: that would start a default server there. */
function rexAt(...cmd: string[]) {
  const r = spawnSync("rex", ["-S", `unix://${SOCKET}`, "--autostart=false", ...cmd], { encoding: "utf8" });
  if (r.error) fail((r.error as NodeJS.ErrnoException).code === "ENOENT" ? NO_REX : `couldn't run rex: ${r.error.message}`);
  return r;
}

interface Status {
  pid: number;
  started_at: string;
  tailscale?: { state?: string; auth_url?: string; https?: { state?: string } };
}
/** This server's status, or null when it isn't running. */
function status(): Status | null {
  const r = rexAt("server", "status", "--json");
  if (r.status !== 0) return null;
  try {
    return JSON.parse(r.stdout) as Status;
  } catch {
    return null;
  }
}

const READY = /tailnet https listener ready.*url=https:\/\/(\S+)/;
const LOGIN = /https:\/\/login\.tailscale\.com\/\S+/;
/** The address in the server's log since it last started. Rex keeps the log for `rex server start`. */
function addressFromLog(): string | null {
  const lines = `${rexAt("server", "logs", "--state-dir", STATE_DIR, "-n", "2000").stdout}`.split("\n");
  let address: string | null = null;
  for (const l of lines) {
    if (/Rex server ready/.test(l)) address = null;
    const m = l.match(READY);
    if (m) address = m[1];
  }
  return address;
}

// --- daemon status and stop -------------------------------------------------------------------------
if (command === "status") {
  const s = status();
  if (!s) {
    console.log(`The Panes server isn't running. Start it with: ${SELF} daemon start${sameServer}`);
    process.exit(3);
  }
  const ts = s.tailscale ?? {};
  const address = ts.state === "needs_login" ? null : addressFromLog();
  console.log(`The Panes server is running (pid ${s.pid}, since ${new Date(s.started_at).toLocaleString()}).`);
  if (ts.state === "needs_login") console.log(`  waiting for Tailscale approval: ${ts.auth_url ?? "see its log"}`);
  else if (address) console.log(`  address: ${address}`);
  else console.log(`  tailnet: ${ts.state ?? "unknown"}${ts.https?.state ? `, certificate ${ts.https.state}` : ""}`);
  console.log(`  state:   ${STATE_DIR}`);
  console.log(`  log:     rex -S unix://${SOCKET} server logs --state-dir ${JSON.stringify(STATE_DIR)}`);
  process.exit(0);
}

if (command === "stop") {
  if (!status()) {
    console.log("The Panes server isn't running.");
    process.exit(0);
  }
  const r = rexAt("server", "stop");
  if (r.status !== 0) fail(`couldn't stop the server: ${`${r.stderr}${r.stdout}`.trim()}`);
  console.log("Stopped the Panes server. Its groups are kept for next time.");
  process.exit(0);
}

// --- run and daemon start ---------------------------------------------------------------------------
const already = status();
if (already) {
  if (command === "start") {
    const address = addressFromLog();
    console.log(`The Panes server is already running (pid ${already.pid})${address ? ` at ${address}` : ""}. See: ${SELF} daemon status${sameServer}`);
    process.exit(0);
  }
  fail(`the Panes server is already running (pid ${already.pid}). Stop it with: ${SELF} daemon stop${sameServer}`);
}

// Rex must be installed, and new enough to let a browser extension connect.
const probe = spawnSync("rex", ["server", "run", "--help"], { encoding: "utf8" });
if (probe.error) fail((probe.error as NodeJS.ErrnoException).code === "ENOENT" ? NO_REX : `couldn't run rex: ${probe.error.message}`);
if (!`${probe.stdout}${probe.stderr}`.includes("--websocket-origin-pattern")) fail("this Rex is too old for Panes. Update Rex to 1.0.1 or newer.");

// --- output: a small animated icon, then one line per step ------------------------------------------
const tty = process.stdout.isTTY && !process.env.NO_COLOR;
const out = (s: string) => process.stdout.write(s);
const RAINBOW = [196, 202, 208, 214, 220, 226, 190, 154, 118, 82, 46, 48, 50, 51, 45, 39, 33, 27, 57, 93, 129, 165, 201, 199];
const ART = [
  "╭───────────────────────╮",
  "│ ● ● ●                 │",
  "├───────────┬───────────┤",
  "│░░░░░░░░░░░│▒▒▒▒▒▒▒▒▒▒▒│",
  "│░░░░░░░░░░░│▒▒▒▒▒▒▒▒▒▒▒│",
  "│░░░░░░░░░░░│▒▒▒▒▒▒▒▒▒▒▒│",
  "│░░░░░░░░░░░│▒▒▒▒▒▒▒▒▒▒▒│",
  "╰───────────┴───────────╯",
];
const BESIDE = ["", "", "", "\x1b[1mPanes\x1b[0m server", "\x1b[2ma Rex server just for Panes\x1b[0m", "", "", ""];
const dim = (s: string) => (tty ? `\x1b[2m${s}\x1b[0m` : s);
const bold = (s: string) => (tty ? `\x1b[1m${s}\x1b[0m` : s);
const plain = (s: string) => s.replace(/\x1b\[[0-9;]*m/g, "");

let tick = 0;
function bannerLine(i: number): string {
  const art = tty ? [...ART[i]].map((ch, x) => `\x1b[38;5;${RAINBOW[(x + i + tick) % RAINBOW.length]}m${ch}`).join("") + "\x1b[0m" : ART[i];
  const beside = tty ? BESIDE[i] : plain(BESIDE[i]);
  return `  ${art}${beside ? `  ${beside}` : ""}`;
}

/** Lines printed since the banner, so the banner can be redrawn in place. */
let below = 0;
let spinning: string | null = null;
const FRAMES = "⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏";
function line(s = "") {
  if (spinning !== null && tty) out("\r\x1b[2K");
  out(`${s}\n`);
  below += 1 + Math.floor(plain(s).length / (process.stdout.columns || 80));
  drawSpinner();
}
function drawSpinner() {
  if (spinning === null) return;
  if (tty) out(`\r\x1b[2K  ${`\x1b[38;5;${RAINBOW[tick % RAINBOW.length]}m${FRAMES[tick % FRAMES.length]}\x1b[0m`} ${spinning}`);
}
/** A step that's under way: a spinner on the last line (or, without a terminal, a plain line). */
function step(s: string) {
  if (tty) {
    if (spinning !== null) out("\r\x1b[2K");
    spinning = s;
    drawSpinner();
  } else {
    spinning = null;
    line(`  … ${s}`);
  }
}
function done(s: string, mark = "✓") {
  if (tty && spinning !== null) out("\r\x1b[2K");
  spinning = null;
  line(`  ${tty ? `\x1b[32m${mark}\x1b[0m` : mark} ${s}`);
}
const animation = tty
  ? setInterval(() => {
      tick++;
      // Redraw the icon only while it's still on screen; never touch the lines below it (the
      // login link must stay selectable), only the spinner's line.
      const up = below + ART.length;
      if (up + 1 < (process.stdout.rows || 24)) {
        out(`\x1b7\x1b[${up}F`);
        for (let i = 0; i < ART.length; i++) out(`\x1b[2K${bannerLine(i)}\n`);
        out("\x1b8");
      }
      drawSpinner();
    }, 90)
  : null;

out("\n");
for (let i = 0; i < ART.length; i++) out(`${bannerLine(i)}\n`);
line();
line(`  This runs a Rex server just for Panes, apart from any other Rex`);
line(`  server on this machine. It keeps its own sessions, and listens on`);
line(`  nothing but your tailnet, as a device named ${bold(HOSTNAME)}.`);
if (command === "start") line(`  It runs in the background, and keeps running after you close this.`);
line();

// --- following the server's output ---------------------------------------------------------------
let phase: "starting" | "joining" | "approval" | "certificate" | "ready" = "starting";
let follower: ChildProcess | null = null;
const finish = () => {
  if (animation) clearInterval(animation);
  if (tty && spinning !== null) out("\r\x1b[2K");
  spinning = null;
  follower?.kill();
};

function onLog(l: string) {
  const login = l.match(LOGIN);
  const ready = l.match(READY);
  if (phase === "starting" && /Rex server ready/.test(l)) {
    done("Rex server started");
    phase = "joining";
    step(`Joining your tailnet as ${HOSTNAME}…`);
  } else if (login && phase !== "approval" && phase !== "ready") {
    phase = "approval";
    done("Tailscale needs your approval", "!");
    line(`    The first time, Tailscale asks you to approve this server as a new`);
    line(`    device on your tailnet, as it would for a new computer. Open this`);
    line(`    link and sign in:`);
    line();
    line(`    ${bold(login[0])}`);
    line();
    step("Waiting for you to approve it…");
  } else if (/requesting tailnet https certificate/.test(l) && phase !== "ready") {
    done(phase === "approval" ? "Approved: the server is on your tailnet" : "On your tailnet");
    phase = "certificate";
    step("Getting an HTTPS certificate (the first time can take a minute)…");
  } else if (ready) {
    phase = "ready";
    done(`Ready at ${bold(ready[1])}`);
    finish();
    line();
    line(`  Next, in the Panes extension, open the cog in its popup and enter:`);
    line(`    ${bold(ready[1])}`);
    line(`  Each computer you use Panes on must be on this tailnet.`);
    line();
    if (command === "start") {
      line(dim(`  It keeps running in the background. Check on it or stop it with:`));
      line(dim(`    ${SELF} daemon status${sameServer}`));
      line(dim(`    ${SELF} daemon stop${sameServer}`));
      process.exit(0);
    }
    line(dim(`  Ctrl-C stops the server. Its groups are kept for next time, in`));
    line(dim(`  ${STATE_DIR}`));
  } else if (/\bERROR\b/.test(l)) {
    line(dim(`    ${l.replace(/^\S+ \S+ /, "").slice(0, (process.stdout.columns || 80) - 6)}`));
  }
}

/** Feeds a stream's lines to onLog, skipping any that `keep` rejects. */
function lines(stream: NodeJS.ReadableStream, keep: (l: string) => boolean = () => true) {
  let buf = "";
  stream.on("data", (chunk: Buffer) => {
    buf += chunk.toString();
    for (let i = buf.indexOf("\n"); i >= 0; i = buf.indexOf("\n")) {
      const l = buf.slice(0, i);
      buf = buf.slice(i + 1);
      if (keep(l)) onLog(l);
    }
  });
}

// --- the server ---------------------------------------------------------------------------------
fs.mkdirSync(STATE_DIR, { recursive: true, mode: 0o700 });
step("Starting the Rex server…");

if (command === "run") {
  const rex = spawn("rex", ["server", "run", "--listen", `unix://${SOCKET}`, ...SERVER_OPTS], { stdio: ["ignore", "pipe", "pipe"] });
  rex.on("error", (e) => {
    finish();
    done(`couldn't start rex: ${e.message}`, "✗");
    process.exit(1);
  });
  lines(rex.stdout!);
  lines(rex.stderr!);
  rex.on("exit", (code) => {
    finish();
    if (phase !== "ready" || code) line(`  The Rex server stopped${code ? ` (exit code ${code})` : ""}.`);
    process.exit(code ?? 0);
  });
  for (const sig of ["SIGINT", "SIGTERM"] as const) process.on(sig, () => rex.kill("SIGTERM"));
} else {
  // Rex keeps this log across starts: only read lines from this start on (they're stamped to the second).
  const since = Math.floor(Date.now() / 1000) * 1000;
  const started = rexAt("server", "start", ...SERVER_OPTS, "--json");
  if (started.status !== 0) {
    finish();
    done(`couldn't start the server: ${`${started.stderr}${started.stdout}`.trim()}`, "✗");
    process.exit(1);
  }
  const fresh = (l: string) => {
    const m = l.match(/^(\d{4})\/(\d\d)\/(\d\d) (\d\d):(\d\d):(\d\d)/);
    return !m || new Date(+m[1], +m[2] - 1, +m[3], +m[4], +m[5], +m[6]).getTime() >= since;
  };
  follower = spawn("rex", ["-S", `unix://${SOCKET}`, "--autostart=false", "server", "logs", "--follow", "--state-dir", STATE_DIR, "-n", "500"], { stdio: ["ignore", "pipe", "pipe"] });
  lines(follower.stdout!, fresh);
  // If the server stops while starting, say so.
  setInterval(() => {
    if (status()) return;
    finish();
    done("The Rex server stopped while starting", "✗");
    line(dim(`  Its log: rex -S unix://${SOCKET} server logs --state-dir ${JSON.stringify(STATE_DIR)}`));
    process.exit(1);
  }, 2000);
  // Ctrl-C only stops watching: the server carries on in the background.
  process.on("SIGINT", () => {
    finish();
    line();
    line(`  The server keeps starting in the background.`);
    line(`  Check on it with: ${SELF} daemon status${sameServer}`);
    process.exit(0);
  });
}
