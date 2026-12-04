<p align="center">
  <img src="docs/images/icon.png" width="112" height="112" alt="Panes icon">
</p>

<h1 align="center">Panes</h1>

<p align="center">
  <strong>Your tab groups, in every browser.</strong><br>
  Synced through a <a href="https://www.superlogical.com/rex/">Rex</a> server you run on your own <a href="https://tailscale.com/">Tailscale</a> network. No account, no cloud.
</p>

<p align="center">
  <a href="https://github.com/omarestrella/panes/releases/latest"><img src="https://img.shields.io/github/v/release/omarestrella/panes?label=extension" alt="Latest release"></a>
  <a href="https://www.npmjs.com/package/@omarestrella/panes"><img src="https://img.shields.io/npm/v/@omarestrella/panes?label=server" alt="npm version"></a>
  <a href="https://github.com/omarestrella/panes/actions/workflows/ci.yml"><img src="https://github.com/omarestrella/panes/actions/workflows/ci.yml/badge.svg" alt="CI"></a>
  <a href="LICENSE"><img src="https://img.shields.io/github/license/omarestrella/panes" alt="MIT license"></a>
</p>

<p align="center">
  <a href="#quick-start">Quick start</a> ·
  <a href="#how-it-works">How it works</a> ·
  <a href="#setup">Setup</a> ·
  <a href="#development">Development</a> ·
  <a href="PRIVACY.md">Privacy</a>
</p>

<p align="center">
  <img src="docs/images/sync.png" alt="The same &quot;Lisbon trip&quot; tab group, with Google Maps open, in two browser windows">
</p>

Share a tab group and it opens in your other browsers. From then on, any tabs you add, close, move or navigate follow along.

## Features

- **Live tab groups.** New tabs, closed tabs, navigation, tab order and group names stay in sync across every browser connected to your server.
- **Pick what's shared.** One switch per group. Groups you don't share are never touched, and turning sync off leaves the tabs where they are.
- **Split View too.** Side-by-side tabs stay split on every computer, in browsers that have Chrome's Split View.
- **Your own server.** Tabs only travel between your browsers and a Rex server you run, over your tailnet. One command starts it, in the foreground or in the background.
- **Survives restarts.** Reload the extension, restart the browser or the server, and your groups come back where they were.
- **Light and dark.** The popup follows your system theme, in [Nord](https://www.nordtheme.com/) colors.

<table>
  <tr>
    <td width="50%"><img src="docs/images/popup.png" alt="The Panes popup, with a sync switch for each tab group"></td>
    <td width="50%"><img src="docs/images/setup.png" alt="Connecting the popup to a server"></td>
  </tr>
  <tr>
    <td align="center">One switch per group</td>
    <td align="center">Connect to your own server</td>
  </tr>
  <tr>
    <td colspan="2"><img src="docs/images/themes.png" alt="The popup in light and dark themes"></td>
  </tr>
  <tr>
    <td colspan="2" align="center">Follows your system's light or dark theme</td>
  </tr>
</table>

## Quick start

1. **Run the server** on any computer with [Rex](https://www.superlogical.com/rex/) 1.0.1+ and Node 20+:
   ```sh
   npx @omarestrella/panes daemon start
   ```
   The first time, approve it with the Tailscale link it prints. Then it prints its address, like `panes.your-tailnet.ts.net`.
2. **Install the extension** in each browser, from the [latest release](https://github.com/omarestrella/panes/releases/latest) (see [Setup](#setup)).
3. **Connect:** open the Panes popup, click the cog, enter the server's address, and flip on the groups you want everywhere.

## How it works

```mermaid
flowchart LR
  A["Browser A<br/>Panes extension"] <-->|WebSocket over your tailnet| R[("Rex server<br/>panes.your-tailnet.ts.net")]
  B["Browser B<br/>Panes extension"] <-->|WebSocket over your tailnet| R
```

Each shared tab group is a session on the Rex server, and each tab is a pane in it, labelled with the tab's URL. When one browser changes a group, the server tells the others and they apply the same change. A URL too long for a label is kept as a file on the server's machine, under `~/.panes/urls`. The server only listens on your tailnet, and only lets the Panes extension in.

## Setup

You need [Rex](https://www.superlogical.com/rex/) 1.0.1+ and Node 20+ (or Bun) on the computer that runs the server, Tailscale on every computer, and a Chromium browser (Chrome, Helium, etc.).

**Run the server** on any one computer:

```sh
npx @omarestrella/panes     # or: bunx @omarestrella/panes, pnpx @omarestrella/panes
```

It starts a separate Rex server just for Panes. Every session on it becomes a shared group, so don't use the Rex server you work in day to day. The first time, it prints a Tailscale link to approve the server. After that it prints its address. Leave it running, or run `npx @omarestrella/panes daemon start` to keep it running in the background (`daemon status` and `daemon stop` check on it and stop it). Options are in [src/server/README.md](src/server/README.md).

If you'd rather not run the launcher, start Rex yourself with the same options it uses:

```sh
rex server run \
  --listen unix:///tmp/panes-server.sock \
  --state-dir ~/.panes-server \
  --tailscale --tailscale-hostname panes \
  --websocket-origin-pattern <extension ID>
```

- `--listen` and `--state-dir` keep this server apart from your regular Rex server: its own socket, and its own sessions. Without `--listen`, it would take Rex's default socket, the one your regular server uses.
- `--tailscale` puts the server on your tailnet as its own device, here `panes`, so its address is `panes.<your-tailnet>.ts.net`. On the first run, Rex logs a Tailscale login link. Open it to approve the device.
- `--websocket-origin-pattern` lets the extension connect. Use the ID the Panes popup shows, and repeat the flag for each browser build with a different ID.
- Don't add `--allow-anonymous` or other listeners. The server should only be reachable over your tailnet.

You can also use the Rex server you already run with the Rex app. Turn on **Settings → Server → Tailscale → Serve over Tailscale**, add the extension under **Settings → Developer → Web Client Origins**, and restart Rex. Then enter that server's tailnet address in Panes. Each shared group becomes a session, and each tab is backed by a terminal pane labelled with its URL, so you'll see those panes in the Rex app. Sessions with only terminals in them aren't touched: they don't show up in Panes, and turning off sync for a session that also has terminals only closes its tab panes.

**Install the extension** in each browser. Until it's in the Chrome Web Store, download the zip from the [latest release](https://github.com/omarestrella/panes/releases/latest), unzip it, go to `chrome://extensions`, turn on Developer mode, choose Load unpacked, and pick the unzipped folder. A build loaded this way has its own extension ID, so start the server with `--extension-id <ID>`, using the ID the popup shows.

**Connect:** open the Panes popup, click the cog, and enter the server's address.

To share, open the popup and either choose **Share this tab** or flip the switch next to an existing group. Turning the switch off stops syncing that group and leaves its tabs where they are.

## Good to know

- Closing a tab closes it everywhere. Closing the last tab in a group ends the group. Closing a window or quitting the browser doesn't: the group stays on the server.
- Browsers without Chrome's Split View API show split pages as two tabs.
- If the popup says the server won't let the extension in, restart the server with `--extension-id` and the ID the popup shows.
- What the extension sends, and where, is in [PRIVACY.md](PRIVACY.md).

## Development

You need [Bun](https://bun.com/) 1.4.5+. To run Panes from source:

```sh
bun install
bun run build extension-dev
bun run server
```

`bun run server` runs the same launcher as `npx @omarestrella/panes` from this checkout, as a device named `panes-dev` with its state in `.demo/server`, so it doesn't collide with a real `panes` server. Load `dist/extension-dev` as an unpacked extension. Its ID is pinned by a key in the repo, and the server already allows it, so it doesn't need `--extension-id`.

Checks and builds:

```sh
bun run typecheck
bun run test
bun run build      # dist/extension-dev, dist/extension + its zip, dist/server (the npm package)
```

`bun run dev --server <address> --browsers 2` opens two Helium profiles and reloads the extension when you save. `E2E_SERVER=<address> bun run test:ext` runs the end-to-end test in two profiles against a real server. Use a test server for both: they create and delete groups. Helium has to be installed, or set `HELIUM` to its path.

| Path | |
| --- | --- |
| `src/extension/` | the popup, and keeping tabs in sync |
| `src/core/` | the shared-group model, ops, long URLs |
| `src/protocol/` | the Rex control protocol client |
| `src/server/` | the `npx @omarestrella/panes` server launcher |

## Releasing

Run the **Release** workflow from the Actions tab and pick patch, minor, major or an exact version. It bumps the version in `package.json` and `src/product.ts`, tests and builds, commits the bump to `main` with a `v` tag, attaches the store zip to a GitHub release, and stages `@omarestrella/panes` on npm. The npm release goes live once you approve it on npmjs.com with 2FA. `bun scripts/version.ts patch` does the bump locally.

npm publishing uses [trusted publishing](https://docs.npmjs.com/trusted-publishers), so there's no npm token in the repo. The package's trusted publisher on npmjs.com is user `omarestrella`, repository `panes`, workflow `release.yml`, and it's only allowed to stage.

The zip is what goes to the Chrome Web Store. Zips aren't committed.

## License

[MIT](LICENSE). Panes isn't affiliated with Superlogical, who make Rex.
