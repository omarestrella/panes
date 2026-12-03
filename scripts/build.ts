// Builds the extension:
//   dist/extension/          store build (no "key", no developer hooks) + dist/panes-extension-<v>.zip
//   dist/extension-dev/      development build (pinned dev key = stable ID, developer section enabled)
//   dist/server/             the @omarestrella/panes npm package (npx @omarestrella/panes), for Node 20+
// Usage: bun scripts/build.ts [all|extension|extension-dev|server]

import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { LISTING_NAME, PRODUCT_NAME, REPOSITORY, VERSION } from "../src/product.ts";

const ROOT = path.resolve(import.meta.dirname, "..");
const DIST = path.join(ROOT, "dist");
const what = process.argv[2] ?? "all";

async function buildExtension(dev: boolean) {
  const out = path.join(DIST, dev ? "extension-dev" : "extension");
  fs.rmSync(out, { recursive: true, force: true });
  fs.mkdirSync(path.join(out, "icons"), { recursive: true });
  const r = await Bun.build({
    entrypoints: [path.join(ROOT, "src/extension/background.ts"), path.join(ROOT, "src/extension/popup.ts")],
    outdir: out,
    naming: "[name].[ext]",
    target: "browser",
    format: "esm",
    minify: !dev,
    sourcemap: dev ? "inline" : "none",
    define: { __DEV__: String(dev) },
  });
  if (!r.success) throw new AggregateError(r.logs, "extension build failed");
  for (const f of ["popup.html", "popup.css"]) fs.copyFileSync(path.join(ROOT, "extension", f), path.join(out, f));
  for (const s of [16, 32, 48, 128]) fs.copyFileSync(path.join(ROOT, `extension/icons/icon-${s}.png`), path.join(out, `icons/icon-${s}.png`));
  const icons = { 16: "icons/icon-16.png", 32: "icons/icon-32.png", 48: "icons/icon-48.png", 128: "icons/icon-128.png" };
  const manifest: Record<string, unknown> = {
    manifest_version: 3,
    name: dev ? `${PRODUCT_NAME} (dev)` : LISTING_NAME,
    short_name: "Panes",
    version: VERSION,
    description: "Shares tab groups, tabs and split views across your browsers through a Rex server.",
    icons,
    // No host permissions and no content scripts: the only connection is the WebSocket to the Rex
    // server the user names. "tabs" is for reading a shared tab's URL when it navigates.
    permissions: ["tabs", "tabGroups", "storage"],
    background: { service_worker: "background.js", type: "module" },
    action: { default_title: "Panes", default_popup: "popup.html", default_icon: { 16: icons[16], 32: icons[32] } },
    // At least 116, where a WebSocket keeps the service worker running while it carries messages.
    minimum_chrome_version: "120",
    homepage_url: `https://github.com/${REPOSITORY}`,
  };
  // The key only pins the ID for unpacked development; the store assigns its own.
  if (dev) manifest.key = fs.readFileSync(path.join(ROOT, "extension/public-key.txt"), "utf8").trim();
  if ((manifest.name as string).length > 75 || (manifest.description as string).length > 132) throw new Error("name/description too long for the store");
  fs.writeFileSync(path.join(out, "manifest.json"), JSON.stringify(manifest, null, 2) + "\n");
  if (!dev) {
    const zip = path.join(DIST, `panes-extension-${VERSION}.zip`);
    fs.rmSync(zip, { force: true });
    execFileSync("zip", ["-qrX", zip, "."], { cwd: out });
    console.log(`extension (store) → ${path.relative(ROOT, out)}, ${path.relative(ROOT, zip)}`);
  } else {
    console.log(`extension (dev)   → ${path.relative(ROOT, out)}`);
  }
}

/** The @omarestrella/panes package: one plain-JS file for Node, no dependencies. Publish with `npm publish dist/server --access public`. */
async function buildServer() {
  const out = path.join(DIST, "server");
  fs.rmSync(out, { recursive: true, force: true });
  const r = await Bun.build({ entrypoints: [path.join(ROOT, "src/server/cli.ts")], target: "node", format: "esm", minify: false });
  if (!r.success) throw new AggregateError(r.logs, "server build failed");
  let js = await r.outputs[0].text();
  if (!js.startsWith("#!")) js = `#!/usr/bin/env node\n${js}`;
  fs.mkdirSync(out, { recursive: true });
  fs.writeFileSync(path.join(out, "panes.js"), js, { mode: 0o755 });
  const pkg = {
    name: "@omarestrella/panes",
    version: VERSION,
    description: "Runs a Rex server for the Panes browser extension, reachable over your tailnet.",
    license: "MIT",
    type: "module",
    bin: { panes: "panes.js" },
    files: ["panes.js", "README.md"],
    engines: { node: ">=20" },
    repository: { type: "git", url: `git+https://github.com/${REPOSITORY}.git` },
    homepage: `https://github.com/${REPOSITORY}`,
    keywords: ["rex", "tab-groups", "browser-sync", "tailscale"],
  };
  fs.writeFileSync(path.join(out, "package.json"), JSON.stringify(pkg, null, 2) + "\n");
  fs.copyFileSync(path.join(ROOT, "src/server/README.md"), path.join(out, "README.md"));
  console.log(`@omarestrella/panes → ${path.relative(ROOT, out)}`);
}

if (import.meta.main) {
  if (what === "all" || what === "extension") await buildExtension(false);
  if (what === "all" || what === "extension" || what === "extension-dev") await buildExtension(true);
  if (what === "all" || what === "server") await buildServer();
}
