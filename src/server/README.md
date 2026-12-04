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

To keep it running in the background instead:

```sh
npx @omarestrella/panes daemon start    # start it, and wait until it's ready
npx @omarestrella/panes daemon status   # is it running, and at what address
npx @omarestrella/panes daemon stop     # stop it
```

`daemon start` shows the same steps, including the Tailscale link the first time, then leaves the server running after you close the terminal. Rex runs it (`rex server start`) on the server's own socket, so it doesn't touch your regular Rex server, and keeps its log: `daemon status` prints the command to read it. `daemon stop` and `daemon status` find the server by `--hostname`, so pass the one you started it with. It doesn't start again after a restart; run `daemon start` again.

MIT licensed. Panes isn't affiliated with Superlogical, who make Rex.
