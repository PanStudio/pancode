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

Walk the operator through PanCode using their real workspace. Keep every step
short, concrete and read-only unless they ask to apply a setting. Never edit
project files or install packs on your own during the tour.

## Pacing with `ask_user`

Use `ask_user` at natural checkpoints so the operator controls the pace. If
`ask_user` is unavailable on this surface, run steps in order and summarize each
one concisely.

Open by asking which path they want:
- Full 2-minute tour (Recommended)
- Jump to one topic (workers, history tools, settings preview, or packs)
- Tailor PanCode settings for this project

If they pick a single topic, run only that stop and finish cleanly. Stop as soon
as they ask to end or move to real work.

## Stop 1: Inspect the workspace

Inspect the actual repository using `code_nav` (mode `project` or `entries`),
`grep`, or `read` on top-level manifest files (`package.json`, `pyproject.toml`,
`Cargo.toml`, `go.mod`, or `README.md`). Summarize what you observed in three
short lines: project stack, layout, and whether `PANCODE.md` exists. Mention
that `/context init` builds a `PANCODE.md` handbook and codemap so future
sessions start oriented.

Ask with `ask_user` whether to continue to parallel workers, skip ahead, or stop.

## Stop 2: One read-only parallel `scout` dispatch

Demonstrate delegation on this workspace with one parallel `dispatch` call using
two bounded read-only `scout` tasks:
- Task 1: summarize the main entry points and module layout with exact file paths.
- Task 2: list the test suite, linters or build scripts and how checks are run.

Explain in two lines why this works smoothly: read-only parallel `scout` workers
run side by side without modifying files, skip the plan approval card, and keep
the main conversation context small. Spot-check one cited path from the worker
results with `read` or `code_nav` before repeating it, then give a concise
synthesis.

Ask with `ask_user` whether to continue to `/view` and `/rewind`, skip ahead, or
stop.

## Stop 3: Inspect with `/view` and recover with `/rewind`

Do not modify any file to demonstrate recovery. Explain the three session
controls grounded in what just ran:
- `/view` opens every tool call, worker output and full result from this
  session (including the scout runs that just finished).
- `/rewind` undoes file changes made in earlier turns of the session cleanly.
- `/tree` jumps back to an earlier turn before a detour so later prompts leave
  the detour out of context.

Ask with `ask_user` whether to continue to a live settings preview, skip ahead,
or stop.

## Stop 4: One `configure_pancode` preview

Read live settings with `gateway(op="call", capability="context", args={scope: "settings"})`.
Ask with `ask_user` which harmless reversible setting to preview (for example
changing `interface.outputDetail` between `standard` and `detailed`, toggling
`interface.demo`, or keeping current settings without a preview).

If they choose a preview, call
`gateway(op="call", capability="configure_pancode", args={action: "preview", ...})`
and show the returned diff. Do not call `apply` unless they explicitly ask to
apply it (at `default` autonomy, applying raises an approval card; in `yolo`,
`configure_pancode` is preview-only). Point out `/settings` and `/model` for
making the same changes directly.

## Stop 5: How bundled packs are suggested

Inspect available packs with `gateway(op="call", capability="pancode_hub", args={})`
(or pass `query` for a domain) or name the bundled packs relevant to their
workspace from the catalog. Explain:
- Specialist packs (`extension:arena` for blind model comparisons,
  `extension:research` for metric hill-climbing, `extension:campaign` for model
  trials, `extension:music` for focus radio, and domain plugins such as
  `plugin:data-analytics`, `plugin:hpc`, `plugin:literature`,
  `plugin:life-science`, `plugin:science-data` and `plugin:ts-simplify`) are not
  installed by default.
- Panos proposes a pack only when a task clearly benefits, never installs one on
  its own, and respects a decline.
- The operator reviews and installs packs through `/hub` or
  `pancode hub install <kind>:<name> --user` (or `--project`), then runs
  `/reload hub` if needed in the same session.

Close the tour cleanly once the last chosen stop completes: summarize what was
covered in two lines and stop, ready for real work.
