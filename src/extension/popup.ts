import type { Status } from "./background.ts";
import { groupsOf } from "../core/model.ts";
import { probe, type ProbeResult } from "../core/probe.ts";
import { serverBase } from "../core/transport.ts";

declare const chrome: any;
const $ = (id: string) => document.getElementById(id)!;
const send = (type: string, extra: Record<string, unknown> = {}): Promise<Status & { error?: string }> => chrome.runtime.sendMessage({ type, ...extra });

function el<K extends keyof HTMLElementTagNameMap>(tag: K, props: Partial<HTMLElementTagNameMap[K]> = {}, ...kids: (Node | string)[]) {
  const e = Object.assign(document.createElement(tag), props);
  e.append(...kids);
  return e;
}

// Icons from Lucide (https://lucide.dev), ISC License, Copyright (c) Lucide Icons and Contributors.
function icon(paths: string, size = 14) {
  const svg = document.createElementNS("http://www.w3.org/2000/svg", "svg");
  for (const [k, v] of Object.entries({ viewBox: "0 0 24 24", width: size, height: size, fill: "none", stroke: "currentColor", "stroke-width": 2, "stroke-linecap": "round", "stroke-linejoin": "round", "aria-hidden": "true" })) svg.setAttribute(k, String(v));
  svg.innerHTML = paths;
  return svg;
}
const ICON = {
  check: '<path d="M20 6 9 17l-5-5"/>',
  x: '<path d="M18 6 6 18M6 6l12 12"/>',
  alert: '<path d="m21.73 18-8-14a2 2 0 0 0-3.48 0l-8 14A2 2 0 0 0 4 21h16a2 2 0 0 0 1.73-3"/><path d="M12 9v4M12 17h.01"/>',
  copy: '<rect width="14" height="14" x="8" y="8" rx="2"/><path d="M4 16c-1.1 0-2-.9-2-2V4c0-1.1.9-2 2-2h10c1.1 0 2 .9 2 2"/>',
};

/** A line of code with a button that copies it. */
function copyBox(text: string) {
  const btn = el("button", { type: "button", className: "icon", title: "Copy" }, icon(ICON.copy, 13));
  btn.setAttribute("aria-label", `Copy ${text}`);
  btn.onclick = async () => {
    await navigator.clipboard.writeText(text).catch(() => {});
    btn.replaceChildren(icon(ICON.check, 13));
    setTimeout(() => btn.replaceChildren(icon(ICON.copy, 13)), 1200);
  };
  return el("div", { className: "copy" }, el("code", {}, text), btn);
}
for (const box of document.querySelectorAll(".copy")) box.replaceWith(copyBox(box.textContent!.trim()));

let busy = false;
const serverInput = $("server-input") as HTMLInputElement;
const connectButton = $("connect") as HTMLButtonElement;
$("server-form").onsubmit = async (e) => {
  e.preventDefault();
  if (check.state !== "ready") return;
  await act(send("setServer", { server: serverInput.value }));
  if (!$("action-error").textContent) openSettings(false);
};

// --- The address, checked as it's typed ---------------------------------------------------------------
// A moment after typing stops, the popup looks for a Rex server at the address. Connect turns on only
// for one that lets Panes in. A failed check runs again every few seconds, so fixing the server is
// enough: nothing needs clicking.

type Check = { state: "empty" } | { state: "current" } | { state: "checking"; base: string } | { state: "ready" | "done"; base: string; result: ProbeResult };
let check: Check = { state: "empty" };
let checking: AbortController | null = null;
let checkTimer: ReturnType<typeof setTimeout> | undefined;
const DEBOUNCE_MS = 400;
const RECHECK_MS = 3000;

/** The address in the box is the server Panes already uses, and it's connected. */
const isCurrent = (s: Status | null) => !!s?.server && serverBase(serverInput.value) === serverBase(s.server) && s.connection === "connected";

function scheduleCheck(delay: number) {
  clearTimeout(checkTimer);
  checking?.abort();
  checking = null;
  const value = serverInput.value.trim();
  if (!value) return setCheck({ state: "empty" });
  if (isCurrent(last)) return setCheck({ state: "current" });
  const base = serverBase(value);
  if (!base) return setCheck({ state: "done", base: value, result: { kind: "invalid" } });
  // A recheck of the same address keeps showing the last answer, not a spinner.
  const again = (check.state === "done" || check.state === "ready") && check.base === base;
  if (!again) setCheck({ state: "checking", base });
  checkTimer = setTimeout(async () => {
    const ctl = new AbortController();
    checking = ctl;
    const result = await probe(value, ctl.signal);
    if (ctl.signal.aborted) return;
    checking = null;
    setCheck({ state: result.kind === "ready" ? "ready" : "done", base, result });
    if (result.kind === "unreachable" || result.kind === "not_allowed") scheduleCheck(RECHECK_MS);
  }, delay);
}

function setCheck(c: Check) {
  check = c;
  connectButton.disabled = busy || c.state !== "ready";
  serverInput.dataset.check = c.state === "ready" || c.state === "current" ? "ready" : c.state === "done" ? "bad" : "";
  const host = (base: string) => base.replace(/^wss?:\/\//, "");
  const line = (cls: string, lead: Node, text: string) => el("div", { className: `line ${cls}` }, lead, text);
  let body: Node[] = [];
  // The "No server yet?" help stays unless the check found a server.
  let setup = true;
  if (c.state === "current" && last) body = [line("ok", icon(ICON.check), connectionLine(last))];
  else if (c.state === "checking") body = [line("", el("span", { className: "spin" }), `Looking for a Rex server at ${host(c.base)}…`)];
  else if (c.state === "ready" || c.state === "done") {
    const r = c.result;
    if (r.kind === "invalid") body = [line("bad", icon(ICON.alert), "That isn't a server address. Use a host name such as panes.your-tailnet.ts.net.")];
    else if (r.kind === "unreachable") body = [line("bad", icon(ICON.x), `Nothing answered at ${host(c.base)}. Check the address, and that this computer is on the server's tailnet.`)];
    else if (r.kind === "not_allowed") {
      setup = false;
      body = [
        el("div", { className: "panel warn" },
          el("strong", {}, icon(ICON.alert), "A Rex server answered, but it doesn't allow Panes."),
          el("div", {}, "Restart it with this option, and the check runs again by itself:"),
          copyBox(`--websocket-origin-pattern ${last?.extensionId ?? chrome.runtime.id}`),
          el("div", {}, "Or run ", el("code", {}, "npx @omarestrella/panes"), ", which starts a server set up for Panes."),
        ),
      ];
    } else if (r.kind === "incompatible") {
      setup = false;
      body = [el("div", { className: "panel warn" }, el("strong", {}, icon(ICON.alert), "This Rex server doesn't work with this version of Panes."), el("div", {}, "Update Rex, and Panes, to the newest versions."), el("div", { title: r.message }, r.message))];
    } else {
      setup = false;
      body = [line("ok", icon(ICON.check), `Found it: Rex ${r.version}, ready for Panes.`)];
      if (r.groups.length)
        body.push(el("div", { className: "panel" }, el("h2", {}, "Connecting opens these groups in this browser"), el("ul", {}, ...r.groups.map((g) => el("li", {}, el("span", { className: "dot" }), el("span", { className: "title" }, g || "Untitled group"))))));
    }
  }
  $("check").replaceChildren(...body);
  $("setup").hidden = !setup;
}
serverInput.oninput = () => scheduleCheck(DEBOUNCE_MS);

/** The settings view: opened with the cog, and always shown while no server is set. */
let settingsOpen = false;
let last: Status | null = null;
function openSettings(open: boolean) {
  settingsOpen = open;
  if (last) void render(last);
  if (open) serverInput.focus();
}

/** Show the settings view, and check what's in the box the first time it appears. */
let settingsShown = false;
function showSettings(shown: boolean) {
  $("settings-view").hidden = !shown;
  if (shown && !settingsShown) scheduleCheck(0);
  if (!shown) {
    clearTimeout(checkTimer);
    checking?.abort();
  }
  settingsShown = shown;
}

/** One line on how the connection stands, for the settings view and the main view. */
function connectionLine(s: Status): string {
  const rex = s.model?.rex;
  if (!s.server) return "No server set.";
  if (s.connection === "connected") return rex?.state === "ready" ? `Connected to ${s.server} (Rex ${rex.version}).` : `Connected to ${s.server}; loading the groups…`;
  if (s.problem === "unreachable") return `Can't reach ${s.server}.`;
  if (s.problem === "incompatible") return s.error ?? `${s.server} runs a Rex version that doesn't work with Panes.`;
  return s.connection === "connecting" ? `Connecting to ${s.server}…` : `Reconnecting to ${s.server}…`;
}

const settingsButton = () => el("button", { className: "secondary", textContent: "Server settings", onclick: () => openSettings(true) });

// Chrome's tab group colors, as their nearest Nord hues (pink has none, so it's a pinker Aurora purple).
const COLORS: Record<string, string> = { grey: "#7b88a1", blue: "#5e81ac", red: "#bf616a", yellow: "#ebcb8b", green: "#a3be8c", pink: "#c895bf", purple: "#b48ead", cyan: "#88c0d0", orange: "#d08770" };

async function act(p: Promise<Status & { error?: string }>) {
  busy = true;
  connectButton.disabled = true;
  $("action-error").textContent = "";
  try {
    const r = await p;
    if (r == null) {
      // The background is older than this popup (an unpacked build changed on disk, and Chrome
      // hasn't restarted the extension): it doesn't know what was asked.
      const reload = el("button", { type: "button", className: "small", textContent: "Reload Panes", onclick: () => chrome.runtime.reload() });
      $("action-error").replaceChildren("Panes was updated and needs a reload to do that. ", reload);
    } else if (r.error) $("action-error").textContent = r.error;
  } finally {
    busy = false;
    connectButton.disabled = check.state !== "ready";
    await refresh();
  }
}

async function render(s: Status | null) {
  if (!s || !("connection" in s)) return;
  last = s;
  const m = s.model;
  const connected = s.connection === "connected" && !!m;
  const rex = m?.rex;
  const ok = connected && rex?.state === "ready";
  $("state-text").textContent = ok ? "" : !s.server ? "No server" : s.problem ? "Can't connect" : s.connection === "connected" ? "Loading" : s.connection === "connecting" ? "Connecting" : "Reconnecting";
  $("state").dataset.ok = String(ok);
  $("state").title = connectionLine(s);
  const shared = groupsOf(m);

  // Settings, behind the cog. With no server there's nothing else to show, so they're the first view.
  const settings = settingsOpen || !s.server;
  $("cog").setAttribute("aria-expanded", String(settings));
  $("intro").hidden = !!s.server;
  $("forget").hidden = !s.server;
  $("done").hidden = !s.server;
  if (!settingsShown && document.activeElement !== serverInput) serverInput.value = s.server ?? "";
  showSettings(settings);
  // The connection changed under an open check of the same server: say so.
  if (settings && (check.state === "current") !== isCurrent(s)) scheduleCheck(0);
  if (settings) {
    $("problem").hidden = true;
    $("main").hidden = true;
    return;
  }

  // Not connected yet: say so, and offer the way out.
  $("problem").replaceChildren(
    el("p", { className: s.problem ? "conn bad" : "conn", title: s.error ?? "" }, connectionLine(s)),
    ...(s.problem === "unreachable" ? [el("p", { className: "hint" }, "Open Server settings to see what's wrong: they check the address.")] : []),
    settingsButton(),
  );
  $("problem").hidden = connected;
  $("main").hidden = !connected;
  if (!connected) return;

  // This window's groups, each with a sync switch; then synced groups open in other windows.
  const win = await chrome.windows.getLastFocused().catch(() => null);
  const windowGroups: any[] = win ? await chrome.tabGroups.query({ windowId: win.id }) : [];
  const [tab] = await chrome.tabs.query({ active: true, lastFocusedWindow: true }).catch(() => []);
  const activeGroup = tab && tab.groupId !== -1 ? tab.groupId : null;
  const sessionOf = new Map(Object.entries(s.groups).map(([sid, gid]) => [gid, sid]));
  const model = new Map(shared.map((g) => [g.sessionId, g]));
  /** What's in a group: its tabs' titles, or how many there are. */
  const contents = async (gid: number | undefined, sid: string | undefined) => {
    const tabs: any[] = gid !== undefined ? await chrome.tabs.query({ groupId: gid }).catch(() => []) : [];
    const titles = tabs.sort((x, y) => x.index - y.index).map((t) => t.title).filter(Boolean);
    if (titles.length) return titles.join(", ");
    const n = sid ? model.get(sid)?.tabs.length ?? 0 : 0;
    return n ? `${n} ${n === 1 ? "tab" : "tabs"}` : "";
  };
  const row = (o: { color: string; title: string; meta: string; here: boolean; on: boolean; toggle: () => void }) => {
    const dot = el("span", { className: "dot" });
    dot.style.background = COLORS[o.color] ?? COLORS.grey;
    const sw = el("button", { type: "button", className: "switch", disabled: busy || !ok, onclick: o.toggle });
    sw.setAttribute("role", "switch");
    sw.setAttribute("aria-checked", String(o.on));
    sw.setAttribute("aria-label", `Sync ${o.title}`);
    return el("li", { className: o.here ? "here" : "" }, dot, el("span", { className: "text" }, el("span", { className: "title", textContent: o.title }), el("span", { className: "meta", textContent: o.meta })), sw);
  };
  const share = (groupId: number) => () => act(send("shareGroup", { groupId }));
  const unshare = (sessionId: string) => () => act(send("unshareGroup", { sessionId }));
  const here: Node[] = [];
  const listed = new Set<string>();
  for (const g of windowGroups) {
    const sid = sessionOf.get(g.id);
    if (sid) listed.add(sid);
    const title = (sid && model.get(sid)?.label) || g.title || "Untitled group";
    here.push(row({ color: g.color, title, meta: await contents(g.id, sid), here: g.id === activeGroup, on: !!sid, toggle: sid ? unshare(sid) : share(g.id) }));
  }
  const elsewhere: Node[] = [];
  for (const g of shared) {
    if (listed.has(g.sessionId)) continue;
    const gid = s.groups[g.sessionId];
    const info = gid !== undefined ? await chrome.tabGroups.get(gid).catch(() => null) : null;
    const what = await contents(info ? gid : undefined, g.sessionId);
    elsewhere.push(row({ color: info?.color ?? "grey", title: g.label || "Untitled group", meta: info ? what : `${what ? `${what} · ` : ""}opening…`, here: false, on: true, toggle: unshare(g.sessionId) }));
  }
  $("groups").replaceChildren(...(here.length ? here : [el("li", { className: "empty" }, "No tab groups in this window")]));
  $("elsewhere").replaceChildren(...elsewhere);
  $("elsewhere-section").hidden = !elsewhere.length;
  $("foot-text").textContent = rex?.state === "ready" ? `${s.server} · Rex ${rex.version}` : s.server ?? "";

  const newBtn = $("new") as HTMLButtonElement;
  newBtn.hidden = activeGroup !== null;
  newBtn.disabled = busy || !ok;

  const la = s.lastApply;
  // "Skipped because Rex is unreachable" is already the header's status.
  const msgs = [...(s.lastOpError ? [s.lastOpError] : []), ...(la?.warnings ?? []), ...(la?.notes ?? [])];
  $("notes").replaceChildren(...msgs.map((t) => el("li", {}, t)));

  $("dev").hidden = !s.dev;
  if (s.dev) {
    ($("nosplit") as HTMLInputElement).checked = s.disableSplit;
    $("last").textContent = la ? `Last sync ${new Date(la.at).toLocaleTimeString()}: ${Object.entries(la.ops).filter(([, v]) => v).map(([k, v]) => `${k} ${v}`).join(", ") || "no changes"}` : "";
  }
}

const refresh = () => send("getStatus").then(render);
$("new").onclick = () => act(send("newGroup"));
$("nosplit").onchange = (e) => act(send("setDisableSplit", { value: (e.target as HTMLInputElement).checked }));
$("drop").onclick = () => act(send("dropConnection"));
$("cog").onclick = () => openSettings(!settingsOpen);
$("done").onclick = () => openSettings(false);
$("forget").onclick = () => act(send("setServer", { server: "" }));
chrome.runtime.onMessage.addListener((msg: any) => msg?.type === "status" && render(msg.status));
void refresh();
