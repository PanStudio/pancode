---
name: panvoice
description: "Puts a PanCode session on the operator's phone with PanVoice: installs the daemon, opens the phone line with /attach pair, and explains what a call can do, including which approvals a spoken yes may answer. Not for building a voice client; read references/attach-line.md for the attach wire."
license: LicenseRef-PanCode-1.0
metadata:
  pancode-triggers: "set up panvoice; call panos from my phone; voice line to this session; phone approvals; push notifications for approvals"
  pancode-model-size: "any"
  pancode-verified-at: "2026-12-10"
  pancode-registry-id: "panmorphic/pancode"
  pancode-source-url: "https://github.com/panmorphic/pancode/tree/main/hub/packs/skills/workflow/panvoice"
  pancode-audit: "pass"
---

# PanVoice

PanVoice puts a PanCode session on the operator's phone over their tailnet. The phone app is an installed web app with an inbox of watched sessions, Web Push when the session needs a decision, and three actions: **Call** to talk with Panos, **Reply** to text Panos, and **Approve** to answer a card. PanVoice runs no language model. It turns speech into text for Panos and speaks its words back, so every answer the operator hears comes from this session.

Installing and starting PanVoice changes the operator's machine (a user service, a config file, a Tailscale serve rule). Propose the commands and let the operator run them or approve each one; never run them unasked.

## 1. Check the machine

PanVoice needs Linux with systemd user services, `uv`, and Tailscale signed in on both the machine and the phone. Check with `uv --version`, `systemctl --user status` and `tailscale status`. Speech runs on the CPU, and the daemon holds about 1.3 GB of memory once its voices are loaded.

Done when all three commands succeed.

## 2. Install the daemon

```bash
uv tool install --python 3.12 git+https://github.com/panmorphic/panvoice
panvoice install --dry-run
panvoice install
```

`panvoice install` writes `~/.config/panvoice/env` (mode 0600) with the operator's Tailscale login as the only allowed user, writes and starts the `panvoice.service` user unit, publishes it with `tailscale serve`, and prints anything missing. `--dry-run` shows every step without taking it. Suggest `loginctl enable-linger "$USER"` so the daemon outlives the login session. The first start downloads the speech models; the port opens once they are loaded.

Done when `systemctl --user is-active panvoice` prints `active` and the install printed the phone URL.

## 3. Open the phone line

On the phone, open the printed `https://` address, add it to the home screen, and turn notifications on inside the app. iOS delivers Web Push only to an installed app.

In this session, run `/attach pair`. The session appears in the app's inbox; the operator taps **Watch** to get its pushes. `/attach off` closes every line.

Done when the session shows in the app as watched.

## 4. What a call can do

- Ask a question or give an instruction. Panos answers in its own words; real work steers the running session the way a typed message does.
- Say "stop" to interrupt a run, "yes" or "no" to an approval, or name an option to answer a question.
- Text the same line with **Reply** in the app.
- A page from Panos arrives as a push; tapping it calls back and the call opens with the page.

## 5. Approvals by voice

A spoken yes answers only actions classed `read`, `write`, `execute` or `dispatch`. Actions classed `system_modify`, `git_destructive`, `destructive` or `unknown` always wait for a tap on the screen, and the call says so. PanVoice checks the action class PanCode assigned, never the words spoken, so no phrasing can approve a destructive action by voice.

When a card is open during a call, mention it plainly and let the operator decide; never decide an approval for them.

## Gotchas

- The session must stay attached. If the app shows the line as closed, run `/attach pair` again.
- A PanCode build whose attach manifest lacks `talk` still works: the call says "On it." and speaks the answer when the turn finishes.
- Only the Tailscale logins in `PANVOICE_ALLOW` reach the daemon; everyone else gets a 403.
- English speech only. Code, paths and diffs stay on the screen; a call reads prose aloud.
