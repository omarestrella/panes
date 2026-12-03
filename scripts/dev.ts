// bun run dev --server <address> [--browsers 2]
// One command for development. Nothing touches your real browser profile:
//   - builds the dev extension and rebuilds it on change, reloading it in the browser
//   - opens Helium (or $HELIUM) on a dev profile (.demo/dev/profile) with the extension loaded,
//     connected to the Rex server at --server (start one with `bun run server`); --browsers N
//     opens N profiles side by side on the same server, to test sharing between browsers
// The profile persists between runs, so your tabs and the extension's state carry over.

import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { chromium, type BrowserContext } from "playwright";
import { EXTENSION_IDS } from "../src/product.ts";

const ROOT = path.resolve(import.meta.dirname, "..");
const HELIUM = process.env.HELIUM ?? "/Applications/Helium.app/Contents/MacOS/Helium";
const DEV = path.join(ROOT, ".demo/dev");
const PROFILE = path.join(DEV, "profile");
const EXT = path.join(ROOT, "dist/extension-dev");
const EXT_ID = EXTENSION_IDS[0];

const args = process.argv.slice(2);
const flag = (name: string) => {
  const i = args.indexOf(name);
  return i >= 0 ? args[i + 1] : undefined;
};
const SERVER = flag("--server");
const browsers = Number(flag("--browsers") ?? 1);
if (!Number.isInteger(browsers) || browsers < 1 || browsers > 4) throw new Error("--browsers takes 1 to 4");
// The first profile keeps its old path, so an existing dev profile carries over.
const PROFILES = Array.from({ length: browsers }, (_, i) => (i === 0 ? PROFILE : `${PROFILE}-${i + 1}`));

const log = (m: string) => console.log(`\x1b[2m[dev]\x1b[0m ${m}`);
const build = () => execFileSync(process.execPath, [path.join(ROOT, "scripts/build.ts"), "extension-dev"], { stdio: "inherit" });

for (const p of PROFILES) fs.mkdirSync(p, { recursive: true });
build();

/**
 * Turns on developer mode in the profile. Without it, Helium disables a --load-extension
 * extension the moment it's reloaded (it comes back as a plain unpacked extension:
 * "unsupportedDeveloperExtension"), so reload-on-save would silently drop it.
 */
async function developerMode(ctx: BrowserContext) {
  const page = await ctx.newPage();
  try {
    await page.goto("chrome://extensions");
    await page.evaluate(() => new Promise<void>((res) => (globalThis as any).chrome.developerPrivate.updateProfileConfiguration({ inDeveloperMode: true }, () => res())));
  } finally {
    await page.close();
  }
}

// 3. The browsers, side by side when there are several.
const popupUrl = `chrome-extension://${EXT_ID}/popup.html`;
const width = browsers > 1 ? 900 : 1200;
const contexts: BrowserContext[] = [];
for (const [i, profile] of PROFILES.entries()) {
  const ctx = await chromium.launchPersistentContext(profile, {
    executablePath: HELIUM,
    headless: false,
    viewport: null,
    args: [`--disable-extensions-except=${EXT}`, `--load-extension=${EXT}`, ...(browsers > 1 ? [`--window-size=${width},800`, `--window-position=${20 + i * (width + 10)},40`] : [])],
  });
  contexts.push(ctx);
  await developerMode(ctx);
  if (SERVER) {
    const sw = ctx.serviceWorkers().find((w) => w.url().includes(EXT_ID)) ?? (await ctx.waitForEvent("serviceworker"));
    await sw.evaluate((server) => (globalThis as any).__panes.setServer(server), SERVER);
  }
  const first = ctx.pages()[0] ?? (await ctx.newPage());
  await first.goto(popupUrl);
  ctx.on("close", () => {
    contexts.splice(contexts.indexOf(ctx), 1);
    if (contexts.length === 0) {
      process.exit(0);
    }
  });
}
log(`${browsers > 1 ? `${browsers} Helium profiles are` : "Helium is"} open with the dev extension. Popup: ${popupUrl} (also under the toolbar's extensions menu)`);
log(SERVER ? `Rex server: ${SERVER}. Ctrl-C to stop.` : "No --server given: set the Rex server in the popup. Ctrl-C to stop.");

async function reloadExtension() {
  await Promise.all(
    contexts.map(async (ctx) => {
      const sw = ctx.serviceWorkers().find((w) => w.url().includes(EXT_ID));
      if (!sw) return;
      const next = ctx.waitForEvent("serviceworker", { timeout: 10_000 }).catch(() => null);
      await sw.evaluate(() => (globalThis as any).chrome.runtime.reload()).catch(() => {}); // closes extension pages
      await next;
      if (!ctx.pages().some((p) => p.url().startsWith(popupUrl))) await (await ctx.newPage()).goto(popupUrl).catch(() => {});
    }),
  );
}

// 4. Watch: any change rebuilds the extension and reloads it.
let pending = new Set<string>();
let timer: ReturnType<typeof setTimeout> | null = null;
let busy = Promise.resolve();
const onChange = (rel: string) => {
  pending.add(rel);
  if (timer) clearTimeout(timer);
  timer = setTimeout(() => {
    const files = [...pending];
    pending = new Set();
    busy = busy.then(async () => {
      log(`changed: ${files.join(", ")}`);
      try {
        build();
        await reloadExtension();
        log("extension rebuilt and reloaded");
      } catch {
        log("build failed; fix and save again");
      }
    });
  }, 150);
};
for (const dir of ["src", "extension"]) {
  fs.watch(path.join(ROOT, dir), { recursive: true }, (_e, f) => {
    if (!f || f.endsWith("~") || f.includes(".DS_Store") || f.endsWith(".pem")) return;
    onChange(`${dir}/${f}`);
  });
}

const stop = async () => {
  await Promise.all(contexts.map((c) => c.close().catch(() => {})));
  process.exit(0);
};
process.on("SIGINT", stop);
process.on("SIGTERM", stop);
