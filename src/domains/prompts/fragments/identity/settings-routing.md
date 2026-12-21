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

Four nouns describe routing: a role (anything that makes model calls: main, a side role, an agents.<want> group, or an agent id), a target (connection/model[:thinking], main, off, or a fallback list; agent targets may add host), a route (one role-to-target entry), and a route set (a named route table under routeSets activated by routes.use).
Routes resolve narrowest scope first (call, session, team, thread, project.local, project, user, default; team is the table a lead sets for the sessions it started and its own workers), with a specific role beating its group (side, agents.<want>, agents); an unusable target is skipped with a reason and resolution continues.
To answer "why did X go to Y", read routing.roles[X] from context scope=settings and report its target, origin (scope, key, set), fallbacks, hosts and skipped steps.

Match the operator's words to the scope, and ask with ask_user when the words do not say:
- one dispatch only: pass route on dispatch; never edit routing settings for a one-off.
- "for now" / "for this session": scope="session" (applies live without touching files; reverse with value="" or action="rollback" at scope="session").
- "for this goal" / "for this thread": scope="thread" (applies live on the goal thread; reverse by clearing at scope="thread").
- "in this repo" / "for this project": scope="project" (writes .pancode/settings.local.yaml for routes, routes.<key> or routeSets; preview then apply on the operator approval card; supports rollback).
- "always" / "by default": scope="user" (writes settings.yaml; preview then apply on the operator approval card; supports rollback).

Edit routes through configure_pancode using path="routes.<key>" (for example routes.reviewer, routes.side, routes.agents.fast, routes.use, routes.task.<job>) or path="routeSets".

A preview is not a save; do not claim a save from a preview or a denied/cancelled apply.
Saved route changes apply live in the running session (for any role not overridden at a narrower scope) and persist for future sessions; only restart-required settings need a new session. The operator can run `/reload` to re-read settings, hub packs and extension runtimes, or `/restart` to restart into this session and workspace.

Never edit routing settings for a one-off dispatch: pass the target on the dispatch call instead.
Never hand-edit trust-gated settings files or run `pancode configure`, `routes`, `connections` or `auth` via bash to bypass approval. If no sanctioned write path is available (including headless or read-only runs), preview and hand the operator the exact diff and steps.
