---
name: pancode-test
description: Prove a change to PanCode itself at the boundary a user or caller observes, using an isolated candidate or the smallest existing check. For implementing the change, use pancode-dev.
license: LicenseRef-PanCode-1.0
metadata:
  pancode-triggers: "verify my PanCode fix; smoke the candidate build; check the live smoke route; choose a focused PanCode test"
  pancode-model-size: "any"
  pancode-verified-at: "2026-12-05"
  pancode-registry-id: "panmorphic/pancode"
  pancode-source-url: "https://github.com/panmorphic/pancode/tree/main/hub/packs/skills/meta/pancode-test"
  pancode-audit: "pass"
---

# Prove the behavior

1. **Name the observation first.** What input and which output, persisted state or side effect distinguish broken from fixed? Reproduce the old result when feasible. A passing typecheck, a copied implementation in a fixture, a string match in source or a model saying “it worked” cannot answer that question.
2. **Choose one discriminating check.** Exercise the changed entry point; reuse a focused existing check if it reaches the same boundary. For a handbook correction, verify the cited path or command. For a resource pack, validate the bytes and load it as a consumer. For lifecycle changes, select the relevant [transition](references/lifecycle-validation.md). Consult the [gate map](references/test-map.md) only to locate the check. Full suites, CI and release qualification are separate requests.
3. **Protect the operator's machine.** Set `TMPDIR` under this task's scratch root *before* builds, tests or probes. Run the root pnpm scripts, not bare `node --test`. Ask and wait before editing any tests, fixtures, snapshots or harnesses; propose the behavior and smallest addition. Missing coverage does not authorize creating it.
4. **Use the right process.** A source import sees an edit; a subprocess sees its built bytes. For runtime changes, build the candidate in the lane and drive its `dist/cli/index.js` from an isolated home as in [the candidate recipe](references/harness.md). Use a dedicated tab for TUI behavior. For an authorized model smoke, use only the route named by the operator, lead or project rule, in the provisioned scratch home. If no route is named or it is unavailable, report the blocker; never substitute a route or use the real home.
5. **Report what happened.** Name the revision (and dirty diff if any), surface, input, expected and observed result. Separate source, built process, installed package and live-model evidence. Give failures, skips, inconclusive observations and unexercised platforms by name. Do not call a failure pre-existing without reproducing it on the named base. Stop when the requested behavior has evidence, not when a test count grows.
