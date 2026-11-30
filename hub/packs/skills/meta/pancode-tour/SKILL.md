---
name: pancode-tour
description: "Runs a hands-on interactive tour of PanCode in the operator's workspace: workspace inspection, a read-only parallel scout dispatch, /view and /rewind, a configure_pancode preview, and how bundled specialist packs are suggested and installed."
triggers:
  - take a 2-minute tour with panos
  - take a tour of pancode
  - give me a tour of pancode
  - show me what pancode can do
  - teach me how to use pancode
  - learn pancode
  - pancode tour
  - set up pancode
version: 0.1.0
license: LicenseRef-PanCode-1.0
pancode:
  registry-id: PanStudio/pancode
  source-url: https://github.com/PanStudio/pancode/tree/main/hub/packs/skills/meta/pancode-tour
  audit: pass
  model-size: any
---

# PanCode Hands-On Tour

Walk the operator through PanCode on their real workspace. Keep every stop short, concrete and read-only unless they ask to apply a setting. Never edit project files or install packs on your own.

## Pacing with `ask_user`

Use `ask_user` at each checkpoint so the operator sets the pace (if unavailable, run stops in order concisely). Open by asking whether they want:
- Full 2-minute tour (Recommended)
- One topic (workers, history tools, settings preview, or packs)
- Tailor PanCode settings for this project

If they pick one topic, run only that stop and finish cleanly. Stop immediately if they ask to end or start real work.

## Stop 1: Inspect the workspace

Inspect the repo with `code_nav` (`mode="project"` or `"entries"`), `grep`, or `read` on top-level manifests (`package.json`, `pyproject.toml`, `Cargo.toml`, `go.mod`, `README.md`). Summarize in three lines: stack, layout, and whether `PANCODE.md` exists (note `/context init` builds `PANCODE.md` and the codemap). Ask with `ask_user` to continue, skip ahead, or stop.

## Stop 2: One read-only parallel `scout` dispatch

Run one parallel `dispatch` call with two bounded read-only `scout` tasks:
- Entry points and module layout with exact file paths.
- Test suite, linters, build scripts, and how checks run.

Explain in two lines why this works smoothly: read-only `scout` workers run in parallel without editing files, skip the plan approval card, and keep main context small. Spot-check one cited path with `read` or `code_nav` before summarizing. Ask with `ask_user` to continue, skip ahead, or stop.

## Stop 3: `/view` and `/rewind`

Do not edit any file. Explain the session controls grounded in what just ran:
- `/view`: inspect every tool call, worker output and full result (including the scouts above).
- `/rewind`: undo file changes from earlier turns cleanly.
- `/tree`: jump back before a detour so later turns drop it from context.

Ask with `ask_user` to continue, skip ahead, or stop.

## Stop 4: One `configure_pancode` preview

Read live settings with `gateway(op="call", capability="context", args={scope: "settings"})`. Ask with `ask_user` which reversible setting to preview (`interface.outputDetail`, `interface.demo`, or skip). If chosen, run `gateway(op="call", capability="configure_pancode", args={action: "preview", ...})` and show the diff. Do not call `apply` unless explicitly asked (applying always shows an approval card, even in `yolo`, auto-denying if unanswered; `rollback` restores the last logged change). Mention `/settings` and `/model`.

## Stop 5: How bundled packs are suggested

Inspect available packs with `gateway(op="call", capability="pancode_hub", args={})` (or `query`) or cite relevant packs from `# Catalogs`:
- Specialist extensions (`extension:arena`, `extension:research`, `extension:campaign`, `extension:music`) and domain plugins (`plugin:data-analytics`, `plugin:hpc`, `plugin:literature`, `plugin:life-science`, `plugin:science-data`, `plugin:ts-simplify`) are not installed by default.
- Panos suggests a pack only when a task clearly benefits, never installs on its own, and respects a decline.
- Operators install via `/hub` or `pancode hub install <kind>:<name> --user` (or `--project`), then `/reload hub` if needed.

Close in two lines summarizing what was covered, ready for real work.
