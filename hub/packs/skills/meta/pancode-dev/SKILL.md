---
name: pancode-dev
description: Change PanCode in its own checkout, from finding the owning seam to handing a reviewable commit back to the lead. For proving the change, use pancode-test.
license: LicenseRef-PanCode-1.0
metadata:
  pancode-triggers: "fix a bug in PanCode itself; change the PanCode turn loop; update a PanHub pack; work a PanCode lane brief"
  pancode-model-size: "any"
  pancode-verified-at: "2026-12-05"
  pancode-registry-id: "PanStudio/pancode"
  pancode-source-url: "https://github.com/PanStudio/pancode/tree/main/hub/packs/skills/meta/pancode-dev"
  pancode-audit: "pass"
---

# Change PanCode in its own checkout

1. **Identify the two trees.** The source-tree notice names the running install. `context(scope="workspace")` names the checkout, branch, HEAD and dirty files. A tool call in this session exercises the former. If invoked from another project, identify the intended PanCode checkout before editing; never treat that project or the installed package as your target. If they coincide, do not rebuild underneath running sessions. See [what makes an edit live](references/live-edit.md) before trying a change.
2. **Fix the scope.** Read the maintainer's request, the lane brief if any, and the repository handbook. State the observable outcome. Ask before creating or modifying tests, fixtures, snapshots or harnesses, including GUI tests; the fix does not have to wait for test authoring. No incidental docs sweep or release work. For a multi-lane assignment, use [lane ownership and landing](references/lane.md) before dispatching.
3. **Trace the path that runs.** Use `code_nav` on the owner with `related=true`, read callers and the consumer that observes the result. TUI, headless main and ACP share session-control; a worker is a different boot path. For routing, fleet or startup changes consult the [change map](references/change-map.md); for removing code see [simplification](references/simplify.md). Do not add a field, setting, verb or file convention for one consumer.
4. **Edit the owner.** Put policy there, not in the composition root or a parallel UI implementation. Keep one lane responsible for shared registry hunks. For a hub change, bump `plugin.json` for a plugin-backed pack and also `SKILL.md` for a skill. For a standalone extension bump `pancode-extension.yaml` instead. Run `pnpm run hub:pin`, `node site/hub-catalog.mjs`, then `pnpm run hub:check`. Pinning fetches community rows: if egress is unavailable report that blocker. Inspect and commit the generated changes, never edit the indexes by hand.
5. **Return evidence, not a release.** Follow `pancode-test` for the smallest check that could distinguish the change from the old behavior. Report the diff, observed result, limits and exact head if committed. Use conventional commits without hand-written trailers. Landing, pushing, tagging and publishing are separate grants.
