---
name: herdr-contained
description: Reaches the operator's Herdr session (panes, tabs, workspaces, agents) from a sandboxed PanCode session, where herdr fails with Operation not permitted because contained commands cannot open Unix sockets. Use only when the operator asks to use Herdr.
license: LicenseRef-PanCode-1.0
metadata:
  pancode-triggers: "use herdr; herdr operation not permitted; open a herdr pane; drive an agent in another herdr pane"
  pancode-model-size: "any"
  pancode-verified-at: "2026-12-08"
  pancode-registry-id: "panmorphic/pancode"
  pancode-source-url: "https://github.com/panmorphic/pancode/tree/main/hub/packs/skills/meta/herdr-contained"
  pancode-audit: "pass"
---

# Herdr from a contained session

PanCode's sandbox refuses Unix-domain sockets (`safety.sandboxUnixSockets: block`), so a contained
`herdr` call that talks to the server fails with `Operation not permitted`. PanCode also strips every
`HERDR_*` variable from tool commands, so `HERDR_ENV` is unset even inside a Herdr pane. Skip the
`HERDR_ENV=1` check from Herdr's own skill; the operator asking for Herdr is the signal. Never change
the socket setting: the route below asks the operator for each script instead.

1. **Learn the syntax contained.** `herdr --help`, `herdr <group>` and `herdr --skill` need no socket,
   so run them as ordinary commands. The installed binary is the authority for command syntax.
2. **Write one script per purpose.** Put the exact `herdr` commands in a `#!/bin/sh` file in the
   directory `echo "${TMPDIR:-/tmp}"` prints, such as `<that directory>/herdr-panes.sh`, and name it
   by that absolute path: the session option covers only a file inside the workspace or a scratch
   root, and a scratch file leaves the project untouched. Never write a passthrough such as `herdr "$@"`: an approval covers the file's content, not its arguments, so a
   passthrough would let every later herdr command run unasked.
3. **Run it unsandboxed.** Call `bash` with `command: "sh <absolute path>"`, `unsandboxed: true` and
   `unsandboxed_reason: "herdr needs the operator's herdr socket"`. The operator answers on a card. Its
   session option reruns that unchanged file from the same directory without asking again; an edited
   script asks again. A declined card ends the attempt: say so and stop.
4. **Reach the right session.** Bare `herdr` finds the operator's default session at
   `${XDG_CONFIG_HOME:-$HOME/.config}/herdr/herdr.sock`. For a named session, put
   `export HERDR_SOCKET_PATH=<socket>` at the top of the script, with the socket that
   `herdr session list` prints for that name (run it through steps 2 and 3).

Never send keys to the pane PanCode itself runs in; that types into this composer. Never run
`herdr server stop`, `herdr session stop` or `herdr session delete`, and never close a pane, tab or
workspace you did not create, unless the operator asks for it.
