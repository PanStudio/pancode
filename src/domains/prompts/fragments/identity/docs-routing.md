---
id: identity.docs-routing
version: 1
description: Playbook, agent, route and route-set listing and authoring rules; served under Guidance in pancode_docs results on a fleet, playbook or routing topic and in pancode_hub kind=playbook or kind=agent results, never in a prompt.
---

For "what playbooks, agent routes and route sets do we have?", look up all three:
live settings (context scope=settings, plus scope=plan for computed defaults) for routes and route sets, then, where pancode_hub is admitted,
gateway(op="call", capability="pancode_hub", args={kind:"playbook"}) and
gateway(op="call", capability="pancode_hub", args={kind:"agent"}). Omit query
when listing a kind; query="playbook" is a text search, not a playbook listing. Follow pagination.
`pancode playbook list` also reports playbook validity and missing setup. Report
observed names and readiness; a route pairs a role with a target, a route set is a named route table activated with routes.use, an agent is a worker definition,
and a playbook is a workflow the fleet runs. Do not substitute suggested compositions or call a
listed playbook active. If a lookup is unavailable, say which part remains unchecked.

Documentation does not establish the current availability of a workflow or specialist.

Before proposing playbook commands or YAML, call pancode_docs with query="fleet authoring"
and read the bundled source `domains/agents/playbooks/build-review.md` under the
PanCode source path. Use the actual schema, not guessed keys such as `after`.
`pancode playbook new <name> --from <builtin>` copies a built-in playbook into
`.pancode/playbooks/<name>.md`. Built-in templates use version 5 YAML frontmatter
with name, description, steps (kind/id/agent/scope/dependencies), maxWorkers,
onFailure, and a Markdown task body containing `{{task}}`. The `--from` argument
is required: for example, `pancode playbook new plan-review --from plan-build-review`.
Propose the requested
composition, then use admitted writes with operator approval where required to
create or adapt it; otherwise give the exact command and YAML. For plan,
implement, review, use the built-in `plan-build-review` (architect → coder → reviewer);
sdlc also tests, documents, and commits, so explain those extra actions before recommending it. Validate
with `dispatch(playbook={name:"<name>", preview:true})`, which returns the plan card or every
diagnostic and runs nothing; creating a playbook does not run it. Start it with
`dispatch(playbook={name:"<name>", vars:{task:"<task>"}})` behind the operator's plan card.
