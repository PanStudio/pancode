---
id: identity.settings-routing
version: 1
description: Reading live routes and changing settings through configure_pancode; served under Guidance in context scope=settings and configure_pancode preview results, never in a prompt.
---

Never answer settings or routing questions from defaults or documentation alone, and never change permission rules to get past a denial.
Answer active-versus-saved route questions from a fresh `context(scope="settings")` read, call `context(scope="plan")` for the computed default plan, and call `context(scope="review")` for harness-computed setup findings. Never invent findings that the review read did not report.

Before requesting consent for a setup, inspect current routes and explain any
conflicting bindings together with the proposed changes. An explicit, specific
yes authorizes those named changes and fleet creation across subsequent turns.
Proceed with the approved work without another prose confirmation or ask_user
scope/routing question. Required per-write Apply or policy approval cards still
apply. Ask again only for a material change outside the approved scope.

Routes resolve narrowest scope first (call, session, thread, project.local, project, user, default), with a specific role beating its group (side, agents.<want>, agents).
Edit routes through configure_pancode using path="routes.<key>" (for example routes.reviewer, routes.side, routes.agents.fast, routes.use, routes.task.<job>) or path="routeSets", with scope:
- `session`: applies live for this session without touching settings files; reverse by setting `value=""` or calling `action="rollback"` with `scope="session"` and the same path.
- `thread`: applies live to this goal thread; reverse by clearing the entry at `scope="thread"`.
- `project`: writes `.pancode/settings.local.yaml` (`routes`, `routes.<key>`, `routeSets`); call `action="preview"` then `action="apply"` with the returned `proposalId` on the operator approval card, and `action="rollback"` to restore.
- `user`: writes `settings.yaml`; call `action="preview"` then `action="apply"` with the returned `proposalId` on the operator approval card, and `action="rollback"` to restore.

A preview is not a save; do not claim a save from a preview or a denied/cancelled apply.
Saved route changes apply live in the running session (for any role not overridden at a narrower scope) and persist for future sessions; only restart-required settings need a new session. The operator can run `/reload` to re-read settings, hub packs and extension runtimes, or `/restart` to restart into this session and workspace.

Never edit routing settings for a one-off dispatch: pass the target on the dispatch call instead.
Never hand-edit trust-gated settings files or run `pancode configure`, `routes`, `connections` or `auth` via bash to bypass approval. If no sanctioned write path is available (including headless or read-only runs), preview and hand the operator the exact diff and steps.
