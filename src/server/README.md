# @omarestrella/panes

Runs a [Rex](https://www.superlogical.com/rex/) server for [Panes](https://github.com/omarestrella/panes), the extension that syncs tab groups between browsers.

```sh
npx @omarestrella/panes
```

`bunx` and `pnpx` work too. You need Rex 1.0.1+ on your `PATH`, and Node 20+ or Bun.

This server is separate from any other Rex server on the machine. Its sessions are your shared tab groups, and it only listens on your tailnet, as a device called `panes`. The first time it runs, it prints a Tailscale link to approve it. Then it prints its address. Enter that address in the Panes popup (the cog) on each computer. They all need to be on the same tailnet.

| Option | |
| --- | --- |
| `--hostname NAME` | the device name on your tailnet (default `panes`) |
| `--state-dir DIR` | where it keeps its sessions and Tailscale identity. Defaults to `~/Library/Application Support/Panes/server` on macOS and `~/.local/state/panes/server` elsewhere. |
| `--extension-id ID` | allow another extension ID. Can be repeated. |

It runs in the foreground. Ctrl-C stops it, and your groups are still there next time.

MIT licensed. Panes isn't affiliated with Superlogical, who make Rex.
