---
name: routing
description: "Explains live PanCode model routing, checks setup health from harness findings, and applies scoped route edits through configure_pancode without guessing models or scopes. Use when asked which model handles a role and why, whether a setup is optimal, or to change a route for a session, goal, repo, or always."
metadata:
  pancode-triggers: "which model reviews my code; why did this role use that model; change model route; is my setup optimal; route this agent; make route permanent; route set"
---

# Routing

Never name a model, connection, route, or finding from memory. Every fact comes from a live tool read made in this turn.

## Live reads

- Current table, resolved roles, route sets, and inventory: `context(scope="settings")`
- Computed default plan with reasons, metered proposals, and unrouted roles: `context(scope="plan")`
- Harness-computed setup findings and fixes: `context(scope="review")`

## Four nouns

- **Role**: anything that makes model calls (`main`, a `side` role, an `agents.<want>` group, or an agent id).
- **Target**: `connection/model[:thinking]`, `main`, `off`, or an ordered fallback list (agent targets may add `host`).
- **Route**: one entry pairing a role or group with a target.
- **Route set**: a named table of routes under `routeSets`, activated with `routes.use`.

## Precedence

Narrowest scope wins (`call`, `session`, `thread`, `project.local`, `project`, `user`, `default`), and inside a scope the specific role beats its group. An entry whose target cannot serve the role here is skipped with a reason and resolution continues.

## Answering "why did X go to Y?"

Call `context(scope="settings")` and read `routing.roles[X]`. Report the resolved `target`, `origin` (`scope`, `key`, and `set` when present), any `fallbacks`, `hosts`, and `skipped` steps.

## Reviewing a setup

Call `context(scope="review")`. Report only the findings returned there, together with each finding's concrete fix. Do not invent issues the review read did not report.

## Choosing a scope and editing

Match the operator's words to the scope:

- One dispatch only: pass the `route` argument on `dispatch`. Never edit routing settings for a one-off.
- "for now" or "for this session": `scope="session"` (live, settings files untouched; reverse by setting `value=""` or `action="rollback"` at `scope="session"`).
- "for this goal" or "for this thread": `scope="thread"` (live on the goal thread; reverse by clearing the entry at `scope="thread"`).
- "in this repo" or "for this project": `scope="project"` (writes `.pancode/settings.local.yaml`; preview, then apply on the operator approval card).
- "always" or "by default": `scope="user"` (writes `settings.yaml`; preview, then apply on the operator approval card).
- Words do not say which scope: ask with `ask_user` before writing.

Write `routes.<key>` (or `routeSets` at `project`/`user`) through `gateway(op="call", capability="configure_pancode")`. Never edit settings files directly or run `pancode configure` or `pancode routes` via shell to bypass approval.
