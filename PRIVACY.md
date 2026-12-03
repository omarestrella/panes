# Panes privacy policy

_Last updated December 3, 2026_

Panes syncs tab groups between your browsers through a Rex server you run. It has no servers of its own, collects nothing, and has no analytics.

## What it uses

For the tab groups you share, Panes reads each tab's URL, its position, whether it's in a split view, and the group's name. It sends those to your Rex server so your other browsers can open the same tabs.

It doesn't read what's on any page. It has no host permissions and no content scripts.

The popup lists the tab groups in the current window, with their tabs' titles, so you can choose one to share. That list is only shown in the popup. Nothing about a group is sent anywhere until you share it.

## Where it goes

Only to the Rex server at the address you enter, over your Tailscale network. Nothing goes to the developer or anyone else.

On the server, each shared group is a Rex session and each page is a block labelled with its URL. URLs too long for a label are saved as files in `~/.panes/urls/` on the server's machine. If you've set Rex up to sync sessions to other machines, your shared groups go there too.

## What's stored in the browser

The server's address, plus which tabs and groups Panes is syncing and their URLs. These are kept in the extension's local storage so the same groups are picked up after a restart. Uninstalling Panes deletes them. Panes doesn't log URLs.

## Deleting your data

Turn off syncing for a group, or close its last tab, and its session is removed from the server. The tabs stay in your browsers. Long-URL files stay in `~/.panes/urls/` until you delete them.

## Chrome Web Store

Panes' use of information received from Chrome APIs adheres to the [Chrome Web Store User Data Policy](https://developer.chrome.com/docs/webstore/program-policies/policies), including the Limited Use requirements. Tab URLs are used only to sync the groups you share. They aren't sold, used for ads, or read by anyone.

## Contact

Open an issue at https://github.com/omarestrella/panes/issues.

Panes is an independent project. It isn't affiliated with or endorsed by Superlogical, the maker of Rex.
