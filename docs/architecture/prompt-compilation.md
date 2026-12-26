# Prompt Compilation

PanCode compiles every system prompt from typed inputs and disk fragments. The pure compiler is [compiler.ts](../../src/domains/prompts/compiler.ts). The prompts domain in [extension.ts](../../src/domains/prompts/extension.ts) owns the per-session source snapshots and the dynamic sections that surround the compiled fragments. The fragment files live under `src/domains/prompts/fragments/`. No natural-language parser decides what renders: every condition is a typed input, a registered tool name or a session-standing tool limit.

This page owns which fragments each prompt carries and how they are selected. The cache identity, section order and tool delivery around the compiled text are in [Prompt Envelope and Tools](prompt-envelope-and-tools.md).

## Three compilation tiers

| Tier | Who gets it | Entry point | Selected by |
| --- | --- | --- | --- |
| Attended main | The TUI, the GUI and ACP sessions | `compile` | `headless` is unset in the session inputs |
| Headless main | `pancode run` without `--agent` | `compile` | `headless: true` in the session inputs |
| Worker | Every dispatched worker, including `pancode run --agent` and `pancode fleet` steps | `compileWorker` | A separate entry point with its own inputs |

The orchestrator derives `headless` from whether the process was started as a headless run (`src/entry/orchestrator.ts`). The GUI and ACP are attended for the compiler. They differ from the TUI in two inputs: under `prompts.profile: v2`, ACP and GUI sessions get no Mermaid drawing row (the `terminal` fact), and they get the `ask_user` turn-ending contract only when the ACP client enables interviews in its handshake (see [ACP](acp.md)).

Operator-facing text has no reader in a run without an operator and would be resent on every request. The attended-only fragments below carry that text, so the shared fragments stay small and a headless prompt omits the rest.

## Fragment authoring rules

Fragments are Markdown files under `src/domains/prompts/fragments/`, loaded by `loadFragments` in [fragment-loader.ts](../../src/lib/fragments/fragment-loader.ts).

- The frontmatter `id` is a dotted namespace matching `^[a-z0-9-]+(\.[a-z0-9-]+)+$` and is unique across the tree. A duplicate id fails the load with both paths named.
- `version` must be exactly `1`.
- `description` must be a non-empty string.
- `dynamic` is optional and must be a boolean when present. It sets the `dynamic` flag recorded in the manifest.
- `requires`, `surfaces` and `when` are optional preconditions ([preconditions.ts](../../src/lib/fragments/preconditions.ts)). `requires` lists capabilities that must be reachable, directly or through the gateway. `surfaces` lists the tiers the fragment renders on (`attended`, `headless`, `worker`); without it the fragment renders on every tier. `when` takes `sandbox: active|absent` and `autonomy: default|yolo|yolo-unconfined`. An unknown name fails the load. The preconditions that held for a compile are recorded on the fragment's manifest entry.
- A body row can carry its own condition as a `{name}` marker, where the name is a builtin tool, a tier, or one of `sandbox`, `terminal` and `peers`. A list item that opens with a marker is kept or dropped whole, and an inline marker keeps or drops the text up to the end of its sentence. A marker with an unknown name fails the load.
- A file name does not have to match its id. `identity/pancode-worker.md` carries `identity.pancode-worker`.
- A missing or malformed frontmatter block fails the whole load with a path-qualified error, so the compiler never sees a partial table. If the first load fails, the domain starts with an empty table and every compile throws `prompts: no fragments loaded`; the chat reports `prompt compile failed; using fallback identity`.
- Fragments are read at runtime from the package's own `src/` directory, resolved through `resolvePackageRoot`. The npm package ships `src/**` for this reason, and fragment text is not bundled into `dist/`.
- The frontmatter goes through `parsePackagedYaml` in `src/core/packaged-yaml.ts`. The build (`scripts/build/build-preparsed-yaml.ts`) records each shipped fragment's parse in `dist/assets/preparsed-yaml.json`, keyed by the SHA-256 of the exact frontmatter text, and the loader uses a recorded parse only when that digest matches. An edited fragment, a missing asset or a source checkout that never built one parses its YAML at runtime, so the raw text stays authoritative.
- `contentHash` is the SHA-256 of the raw file text, frontmatter included. It feeds the fragment manifest.
- The table reloads on a plugin reload, on `/reload prompts`, and when a config hot-reload diff names a path containing `prompt` or `fragment`. Each reload advances the fragment epoch inside `inputEpoch()`.
- A fragment that teaches a tool renders only when that tool is reachable. Guidance for an operator belongs in an attended-only fragment, never in a shared one.

## Fragment inventory by tier

There are 45 fragment files. Five of them (`identity.pancode-v2`, `operating.work`, `operating.harness`, `operating.delegating` and `operating.attended`) render only under `prompts.profile: v2`, described under [Prompt profile v2](#prompt-profile-v2); the table below is the default `v1` profile. Sections that are not fragments (`tool-contract`, `retrieval-hints`, `runtime`, `project-context`, `memory`, and the one-line header of the safety section) are rendered inline from typed inputs. The current task scope is not a compiled section at all; it rides in the turn's reminder, as described under [Task scope](#task-scope).

| Fragment | Attended main | Headless main | Worker | Renders when |
| --- | --- | --- | --- | --- |
| `identity.pancode` | yes | yes | no | Always for a main prompt. The prompts domain passes this identity. |
| `identity.method-voice` | yes | yes | no | The identity is `identity.pancode` or `identity.pancode-v2`. Appended to the identity body in both profiles. |
| `identity.pancode-attended` | yes | no | no | Attended and the identity is `identity.pancode`. |
| `identity.pancode-worker` | no | no | yes | Always. |
| `identity.self-awareness` | yes | yes | no | The identity is `identity.pancode`. Rendered inside the harness-awareness section. |
| `identity.self-awareness-attended` | yes | no | no | Attended, `identity.self-awareness` rendered, and the `pancode_docs` routing row did not replace it. See [Attended-only fragments](#attended-only-fragments). |
| `identity.docs-lookup` | no, one routing row stands in | only with `pancode_docs` attached directly | no | Headless, `identity.self-awareness` rendered, provider tool support is not explicitly false, `gateway` and `pancode_docs` are both attached schemas, `pancode_docs` is a registered builtin, and the turn constraints admit `pancode_docs`. Rendered inside the harness-awareness section. An attended session that meets the same conditions through the gateway carries one routing row instead. |
| `identity.docs-routing`, `identity.settings-routing` | no | no | no | Never part of a system prompt. Tool results carry them as guidance; see [Attended-only fragments](#attended-only-fragments). |
| `identity.voice-register` | no | no | no | Never part of a system prompt. Loaded lazily by [voice-register.ts](../../src/domains/prompts/voice-register.ts) and prepended as a `<system-reminder>` on turns whose origin matches `attach [observer\|approver\|pair] <id> (panvoice)`, so voice replies adopt Panos's spoken register without changing the cached system prompt. |
| `operating.memory-guidance`, `operating.support-guidance` | yes, inline in the identity section | no | no | Attended, identity `identity.pancode`, and the `pancode_docs` routing row did not render. Otherwise `pancode_docs` results carry them as guidance. |
| `operating.contract` | yes | yes | yes | Always. |
| `operating.decisions` | yes | no | when the worker admits `decide` | `decide` is on the session's capability map, or among the worker's admitted tools. Appended to the operating contract. |
| `operating.contract-attended` | yes | no | no | Attended. |
| `operating.contract-headless` | no | yes | no | Headless main only. |
| `operating.report-guidance` | yes | no | no | Attended and `report` is on the session's capability map. |
| `operating.report` | at `yolo` only | yes | no | Headless, or autonomy `yolo`. |
| `operating.user-control` | yes | no | no | Attended. |
| `operating.steering` | yes | only with a steer channel | yes | `liveSteering` is not `false`. |
| `operating.coordinator` | yes | yes | no | The provider does not lack tool support, `dispatch` is on the attached surface and admitted by the session's standing tool limits, and a standing mode is not `answer`. |
| `operating.fleet` | yes | yes | no | The coordinator fragment rendered and the session has SSH hosts in `fleet.hosts`. |
| `operating.discovered-skills` | yes | yes | no | Skills are usable: `context` is reachable, skill discovery is on, the turn does not disable skills, the mode is not `answer`, and the ready-skill count is not zero. |
| `operating.skill-installs` | yes | no | no | Attended and `operating.discovered-skills` rendered. |
| `operating.worker` | no | no | yes | Always. |
| `dispatch.read-only` | no | no | yes | The dispatch is read-only. |
| `safety.default-sandboxed`, `safety.default-unsandboxed`, `safety.yolo`, `safety.yolo-unconfined`, `safety.worker`, `safety.worker-no-shell`, `safety.yolo-worker` | by autonomy | by autonomy | `safety.worker`, `safety.worker-no-shell` or `safety.yolo-worker` | The main prompt selects its safety body from the effective autonomy. `safety.default` names no fragment of its own: at `default` it resolves to `safety.default-sandboxed` when the session's shell runs in the OS sandbox, else `safety.default-unsandboxed`; an unconfined yolo reads `safety.yolo-unconfined`. A worker reads `safety.yolo-worker` when its permit inherited the operator's yolo, else `safety.worker` when it holds `bash`, `run_script` or `verify`, else `safety.worker-no-shell`. |
| `model.anthropic-5-5` | yes, in the runtime section | yes, in the runtime section | no | The provider supports tools and the wire model id names a Claude 5.5 model (`modelGuidanceFragmentId` in `src/domains/prompts/model-guidance.ts`). |
| `model.copilot-claude` | yes, in the runtime section | yes, in the runtime section | no | The provider supports tools, the runtime is `copilot-sdk` and the wire model id names a Claude model (`copilotRouteFragmentId` in `src/domains/prompts/model-guidance.ts`). |
| `operating.full-window` | yes, in the runtime section | yes, in the runtime section | no | `v1` only. The wire model id is `claude-opus-5.5` or `claude-opus-5-5` (case-insensitive, `FULL_WINDOW_NOTES_MODELS`), the provider supports tools, the context window is known and at least 48,000 tokens, and the turn mode is neither `answer` nor `proposal`. |
| `operating.reply-language` | yes, at the end of the runtime section | yes, at the end of the runtime section | no | `chat.replyLanguage` is set. It names the language as `<English name> (<tag>)`, such as `Greek (el)`, and keeps code, commands, file names, column names, identifiers and quoted output literal. The same line rides the turn's reminder, so a change applies from the next turn without moving the shared prefix. Workers never get it: the main session writes the reply. |
| `wiki.page`, `wiki.plan`, `wiki.repair` | no | no | no | Never part of a system prompt. See [Wiki generation fragments](#wiki-generation-fragments). |

For a given autonomy level and sandbox state the attended and headless tiers read the same safety fragment; the lines above it and the rows its conditions keep differ. A worker reads its own.

## Attended-only fragments

These six fragments render only when `headless` is unset; each declares `surfaces: [attended]` in its frontmatter. A headless run never carries them.

| Fragment | Section | What it carries | Condition beyond attended |
| --- | --- | --- | --- |
| `identity.pancode-attended` | identity | Guidance for replies to the operator: answer first, register matching, the in-chat "Remember: <value>" rule, and the rule that PanCode cannot inspect how its replies render. | The identity is `identity.pancode`. |
| `identity.self-awareness-attended` | harness-awareness | How PanCode answers questions about the software from the bundled docs and source, including `code_nav(source="pancode")`. | `identity.self-awareness` rendered and the `pancode_docs` routing row did not render. |
| `operating.contract-attended` | operating-contract | Asking before acting on a path outside the workspace, the rule that a repeated operator request after settled dispatches is not a loop block, and a one-line reason before a call the model expects to need approval. | None. |
| `operating.report-guidance` | operating-contract | Drafting a report about a problem in PanCode itself through `report`, offering one only for PanCode's own failures, and never filing an issue with `gh`. | `report` is on the session's capability map. |
| `operating.user-control` | operating-contract | Operator agency and understanding: state assumptions in time to steer, explain outcomes in proportion, do not present untested results as validated conclusions. | None. |
| `operating.skill-installs` | skills | Skill installation etiquette: install only when requested or approved, honor a marketplace reminder's interview options, do not bypass integrity checks. | `operating.discovered-skills` rendered. |

An attended session whose provider supports tools, with `gateway` attached and `pancode_docs` registered and admitted, carries one routing row in the harness-awareness section in place of `identity.self-awareness-attended` and `identity.docs-lookup`. The row sends a question about PanCode to `pancode_docs` first, live values to `context(scope="settings")` and changes to `configure_pancode`. The procedures arrive in those tools' results under `Guidance` (`src/domains/prompts/runtime-guidance.ts`):

- Every `pancode_docs` result carries `operating.support-guidance`, `operating.memory-guidance` when the query matches memory vocabulary, and `identity.docs-routing` when it names playbooks, fleets, workflows or profiles.
- A `pancode_hub` read of `kind=playbook` or `kind=agent` carries `identity.docs-routing`.
- A `context(scope="settings")` read and a `configure_pancode` preview carry `identity.settings-routing`.

When the routing row does not render, an attended `identity.pancode` prompt inlines `operating.memory-guidance` and `operating.support-guidance` into the identity section, keeps `identity.self-awareness-attended`, and adds a one-line settings row when `context` is an attached schema. `identity.docs-routing` and `identity.settings-routing` never enter a compiled prompt.

Attended prompts (`operating.contract-attended` in v1 and `operating.attended` in v2) carry one line directing show-me-around, tour, demo and teaching requests to the shipped [Show me around](../guide/show-me-around.md) guide, which the model reads with `pancode_docs`. When `pancode_hub` is reachable in an attended session (outside `answer` and `proposal` turn modes), `# Catalogs` lists uninstalled bundled extensions and plugins (each purpose capped at 140 characters, `CATALOG_PURPOSE_MAX_CHARS`) so Panos can propose installing one when a task clearly benefits without installing on its own.

## Shared and role fragments

These fragments are not attended-only. Their tiers are in the inventory above.

- `identity.pancode` holds PanCode's identity, the rule that claims about the workspace come from files or tools, and the two-state turn ending: done with no closing offer, or waiting on a decision only the operator can make.
- `identity.method-voice` holds the Method Panos investigates by and the locked Voice it replies in. Both profiles append it to their identity, so `v1` and `v2` carry the same text.
- `identity.docs-lookup` routes a question about PanCode's documented commands, configuration or behavior to `pancode_docs` before any workspace search, follows a hit's ready-to-use read call for detail, names the docs pages the answer rests on, and keeps workspace questions away from `pancode_docs`.
- `operating.contract` is the constitutional posture shared by all three tiers: plain prose, honoring no-tools and no-delegation instructions, batching independent reads, and treating safety policy as authoritative.
- `operating.decisions` closes the operating contract where `decide` is reachable: record a consequential design choice before implementing it, and check the implementation against active decisions before committing.
- `operating.report` shapes a final reply nobody watched being produced. Its first line says where the task stands against the request (done, partly done or not done) and names any unmet clause.
- `operating.steering` tells the model that a user message arriving between tool results steers the current run, and that a later message wins over an earlier one.
- `operating.coordinator` routes intent and delegation. An exact operator assignment goes into `task` verbatim without the delegation wording around it. A suspicion goes into `task` or `briefing` as a question to test, never as a finding, and the coordinator does not certify two implementations equivalent until every path that changes the compared state is traced in each. When the operator names a connection or model for one dispatch, the coordinator pins it with dispatch's `connection` and `model` fields and never edits routing settings for a one-off request. Several independent reviews or investigations go out in one parallel dispatch whose tasks name their files, rather than being done in turn or read first. Without an OS sandbox, workers confined by `write_roots` cannot run `bash` or `verify`.
- `operating.fleet` states that workers run locally unless a pin or preference selects an SSH host, and how the model asks once per session for a host.
- `operating.discovered-skills` teaches progressive skill discovery through `context(scope="skills")` and carries `{SKILL_ACTIVATION_POLICY}`.
- `operating.worker` is the assigned-task contract. A task worded as an instruction to dispatch or delegate is the worker's own assignment, and the worker does it itself.
- `dispatch.read-only` tells a read-only worker that it must leave every user file unchanged: inspection inside the workspace, shell commands only inside its sandbox, and read-only workers of its own.
- The `safety.default` bodies (`safety.default-sandboxed`, `safety.default-unsandboxed`) and `safety.yolo` describe what runs, what is approval-required and what is blocked, in the safety net's action-class vocabulary. The default bodies describe containment, workspace snapshots and the safety judge; `safety.yolo` says nothing waits for approval, names the floor, tells the model when to ask with `ask_user` (an `{ask_user}` row, absent where no one can answer), and otherwise to take reasonable defaults and state its assumptions. `safety.yolo-worker` is the worker form of the yolo statement, and `safety.worker` and `safety.worker-no-shell` state what a worker's own commands may do, or that it runs none. They are the model-facing mirror of the enforced admission and grant nothing themselves. Each body describes only the reading session's own situation. Row conditions drop the lines a session cannot use, such as `/rewind` in a headless run, and the `{ask_user}` rows in the yolo bodies, which say how a yolo session asks.

The safety section opens with `Autonomy: <level>.` and a one-line directive, then one approval sentence, then the fragment body. The attended approval sentence says that approval-required calls pause for one operator confirmation. At `yolo` nothing parks, so the section carries no approval sentence. A worker has no autonomy level, so its section opens with a line naming its permit and, unless the permit inherited yolo, ends the line with its `onPermission` routing:

| `onPermission` | Sentence in the worker prompt |
| --- | --- |
| `escalate` | Approval-required calls pause for a bounded operator decision before execution. |
| `deny` | Approval-required calls are denied immediately; they are not parked for an operator. |
| `fail` | An approval-required call fails and ends the worker run; it is not parked for an operator. |

## Headless main prompt

A headless main prompt carries `identity.pancode`, `identity.method-voice`, `identity.self-awareness`, `identity.docs-lookup` only when `pancode_docs` is an attached schema, `operating.contract`, `operating.contract-headless`, `operating.report`, `operating.steering` only when a steer channel exists, `operating.coordinator` when dispatch is reachable, `operating.fleet` too when the session has SSH hosts, `operating.discovered-skills` without `operating.skill-installs`, and `safety.<level>`.

`operating.contract-headless` is the only fragment that renders for headless main alone. It carries the unattended finishing rule: restate the task as separate clauses, check whether existing tests cover each clause, write a focused reproduction test only when no existing test covers the clause and the task and project instructions allow tests, make the reproduction fail on untouched code first, and map each clause to evidence in the diff or a check that ran before the final report. A clause without evidence is unfinished.

The safety section swaps the attended approval sentence for this one: "No operator is attached to this headless run, so approval-required calls are denied instead of pausing; use recognized commands and typed checks, and report what could not run." A headless run denies every approval ask the safety judge does not allow (`src/core/headless-permission.ts`), and at `yolo` nothing asks, so the prompt never promises a pause.

Other differences from the attended tier:

- The capability map and usage notes leave out `artifact`, `pancode_docs`, `pancode_hub`, `credential_present`, `decide`, `evidence`, `job` and `tasks` unless a schema is attached directly (`HEADLESS_UNMAPPED_CAPABILITIES`). A fragment or row that requires one of them does not render either, so `operating.decisions` is absent and `identity.docs-lookup` renders only when `pancode_docs` is attached directly: the prompt never names a capability its map leaves out. Each stays reachable through `gateway(op="find")`, and a find that names the capability exactly also returns its schema, so the call needs no `describe` round trip ([gateway/index.ts](../../src/tools/gateway/index.ts)).
- The `ask_user` turn-ending contract never renders, because no operator can answer an interview.
- No `Routes:` line appears in the runtime block, because the orchestrator passes route sources to attended sessions only.
- The orchestrator registers task-ranked skills and capability advice for headless main turns as well as attended turns. The advice rides model-only reminder text in the message tail, alongside the system prompt's conditional skills guidance; it does not alter tool schemas ([skills-reminder.ts](../../src/domains/middleware/skills-reminder.ts)).
- On PanCode's own repository the run starts with both self-development skills loaded. See [Self-development skills](#self-development-skills).

## Worker prompt

`compileWorker` builds the worker's stable system prompt in this order:

1. `identity.pancode-worker`.
2. The operating-contract section: `operating.contract`, with `operating.decisions` appended when the worker admits `decide`, then `operating.worker`, then a fixed sentence forbidding claims of completions, validations or file changes that no tool call in the run supports.
3. `operating.steering`, unless `liveSteering === false`.
4. The tool contract, rendered inline from the final admitted tool names, one line naming the admitted capabilities reached through `gateway`, and one registry-owned hint per attached tool.
5. The safety section: a line naming the run's permit, the `onPermission` sentence, then the `safety.worker` body, or `safety.worker-no-shell` for a worker holding none of `bash`, `run_script` and `verify`. When the worker's permit inherited the operator's yolo, the section carries the permit line and the `safety.yolo-worker` body, and no `onPermission` sentence.
6. `dispatch.read-only`, when the dispatch is read-only.
7. The persona: the recipe body or a bounded request override, with bound-skill mechanics. The manifest records it as `persona.<recipe id>`.
8. Additional fragments: the `context.pancode-repo-awareness` note when the run's working directory is inside PanCode's own source tree, then project rules scoped to the run's working-context paths, then the operator profile.

`compileWorker` also computes `pinnedPrefix` (character count and SHA-256) when a dynamic tail follows the stable preamble: before `dispatch.read-only` when `extraReadRoots` are present, or after `persona` when `additionalFragments` follow (`src/domains/prompts/compiler.ts`). At request time, `workerPinnedPrefix` in `src/engine/worker-run/stream.ts` passes that boundary with `pancodeCallScope: "worker"` to `providerCallStage` in `src/engine/provider-diagnostics.ts`, which applies worker-scope pinned-prefix splitting on `anthropic-messages`, `copilot-sdk`, `openai-codex-responses`, and explicit-mode `openai-responses`.

The turn's scope reaches a worker as a separate `dispatch-turn-scope` task message, so the compiled worker prompt does not vary with it.

`compileWorker` throws when the persona is dynamic or empty, when `hasCanonicalContext` disagrees with the final attached tool surface, or when bound skills are requested without canonical `context`.

`liveSteering === false` drops `operating.steering`; an undefined value reads as true. The flag is false when nothing can steer the worker. Dispatch sets it through `workerSteering`, and `workerSteering` is false in the headless orchestrator, in `pancode fleet`, and in `pancode run --agent` without `--steer-channel`. A headless main run without a steer channel sets `liveSteering: false` for its own prompt as well.

A worker never receives `operating.coordinator`, `operating.fleet`, `operating.discovered-skills`, `operating.user-control`, `operating.contract-attended`, `operating.contract-headless`, `operating.report`, `operating.report-guidance`, any attended-only identity fragment, or the `pancode_docs` routing row. Its reply goes to the orchestrator, so conversational and operator-facing guidance has no reader. The constitutional contract and the safety body stay shared. Project context, memory, the briefing, pipeline input and the task are separate dynamic messages; see [Prompt Envelope and Tools](prompt-envelope-and-tools.md).

## Rules that cross tiers

- The install rule lives in `operating/contract.md` and applies to every tier. A check that cannot run because declared dependencies were never installed is setup, so the run installs through the normal approval path and reruns the check. A failure confined to files the change does not touch predates the change, including a missing module imported only there; the run reports it instead of repairing it or installing for it.
- The unattended finishing rule lives only in `operating.contract-headless` and in the coder persona, `src/domains/agents/builtins/coder.md`. Other worker personas and attended sessions do not carry it.
- Neighboring-test guidance for reproduction tests appears in the same two places.
- The completion-claim sentence is added to every worker prompt by the compiler. It is not a fragment.

## Prompt profile v2

`prompts.profile` selects the main prompt's text: `v1` (the default) or `v2`. `v2` is experimental. The setting is restart-required, because the profile is fixed when a session compiles its prefix. Everything else on this page describes `v1`. Under `v2` the compiler makes these swaps:

- `identity.pancode-v2` replaces `identity.pancode`, and `operating.work` replaces `operating.contract`. A worker keeps its own identity and gets `operating.work` in place of `operating.contract`; the rest of its prompt is unchanged.
- `operating.harness` renders as its own `harness` section: one row per mechanism (code navigation, skills, `verify`, `tasks`, `dispatch`, `monitor`, `job`, memory, `decide`, recall, `pancode_docs`), each kept only when its capability is reachable. It replaces `operating.discovered-skills`, `operating.decisions` and the `pancode_docs` lookup.
- `operating.delegating` replaces `operating.coordinator` in the delegation section. `operating.fleet` still follows it when the session has SSH hosts.
- `operating.attended` renders as its own `operator` section in attended sessions. It replaces `identity.pancode-attended`, `operating.contract-attended`, `operating.user-control`, attended steering guidance, the turn-ending contract and the demo guidance. Its Mermaid row renders only in the terminal UI.
- A headless prompt keeps `operating.contract-headless` and `operating.steering`, and the operating contract states that a call needing approval is denied, so the safety section carries no approval sentence.
- The harness-awareness section is empty. The two lines of `identity.self-awareness` naming the docs and source paths and the settings path move to the runtime section.
- The section order is identity, operating-contract, harness, delegation, tool-contract, safety, operator, harness-awareness, retrieval-hints, project-context and runtime, then additional fragments and memory as in `v1`.
- When the chat model's context window is under 48,000 tokens, the capability map drops its examples.

`PROMPT_BUDGET_CHARS` in `src/domains/prompts/compiler.ts` holds the `v2` size budgets a contract test enforces on a reference fixture: 29,273 characters attended, 27,586 for ACP, 22,373 headless, 22,671 headless at `yolo` and 11,500 for a worker.

## Self-development skills

When the session's working directory is inside PanCode's own source tree, the prompts extension adds the dynamic fragment `context.pancode-repo-awareness`. The system prompt carries no skill-loading note.

- On the session's first turn, attended or headless, the chat loop loads `pancode-dev` and `pancode-test` through the same `context(scope="skills")` path as an explicit load, before the first request ([submit-prepare.ts](../../src/session-control/chat-loop/submit-prepare.ts)). Their bodies ride the first request's message tail, and the session records a `skillActivation` with trigger `host`, so resume, fork and compaction keep them without loading again.
- The load is skipped when skills are disabled, the turn is in answer or proposal mode, a `/skill` request is pending, the turn is a continuation, or the model cannot activate skills. A load that is refused, truncated or whose digest disagrees is skipped, not delivered.

## Substitutions

The compiler fills these tokens by plain string replacement, one occurrence per token. Fragments carry the raw token text and the compiler owns the values.

| Token | Fragment | Replaced with |
| --- | --- | --- |
| `{PANCODE_DOCS_PATH}` | `identity.self-awareness` | `<package root>/docs` |
| `{PANCODE_SRC_PATH}` | `identity.self-awareness` | `<package root>/src` |
| `{PANCODE_PACKAGES_SRC_PATH}` | `identity.self-awareness` | `<package root>/packages/*/src` |
| `{PANCODE_SRC_PACKED_NOTE}` | `identity.self-awareness` | In an installed package whose `.ts` source ships in `dist/assets/source.pack`, a sentence saying `read` and `code_nav` open the packed source but `grep`, `find` and `bash` do not see it; in a checkout, the empty string (`sourceIsPacked` in `src/core/source-pack.ts`) |
| `{PANCODE_SETTINGS_PATH}` | `identity.self-awareness` | `settings.yaml` inside the live config directory, so an isolated `PANCODE_HOME` or config override moves it |
| `{PANCODE_STATE_PATH}` | `identity.self-awareness` | The live state directory |
| `{SKILL_ACTIVATION_POLICY}` | `operating.discovered-skills` | Instructions to load a matching ready skill through the gateway, or to suggest `/skill <name>` when the model may not activate skills |

`wiki.page`, `wiki.plan` and `wiki.repair` use a different placeholder family, double-brace tokens such as `{{pagePath}}`. They are filled by the wiki generator, not the compiler.

## Wiki generation fragments

`wiki.page`, `wiki.plan` and `wiki.repair` load through the same fragment loader and carry the same id, version and content-hash contract. `src/domains/context/wiki/prompts.ts` reads them by id on every call, replaces each `{{token}}` with a per-dispatch value (a page's path, relative path and title; the plan file's path), and sends the result as a wiki-generation dispatch's `task`. `wiki.repair` assigns bounded edits to an existing draft after a publication validation failure. They never become a compiled system prompt. The loader hands back the raw body, so the one caller that needs live values fills them in. The `wiki.page` and `wiki.plan` bodies begin and end with a standalone `---` line that is ordinary body text.

## Dynamic sections

The compiled prompt has fixed sections in this order (`SESSION_PROMPT_SECTION_ORDER`): identity, operating-contract, delegation, skills, safety, tool-contract, harness-awareness, retrieval-hints, project-context, runtime. Additional fragments follow, then memory. A summary of the operator's recent context operations (initialize, refresh, recall, reset and the like) in this session is not compiled: it rides in the next turn's reminder, once, and again only when no message still in context carries it, so a failed recall leaves the cached prefix intact. The whole system prompt precedes the history, so any byte that moves re-bills every message behind it: memory renders last but stays frozen for the session, a resumed process included, and path-scoped rules ride the turn's reminder. The compiler orders sections by volatility in `SESSION_PROMPT_SECTION_ORDER` (or `SESSION_PROMPT_SECTION_ORDER_V2` under `v2`) and records `pinnedPrefix` (a character count and SHA-256) before `harness-awareness` in `v1` (where `harness-awareness` embeds per-home XDG paths) and after `operator` at the empty `harness-awareness` slot in `v2` (where those paths move to `runtime`), so a provider that splits its system prompt for caching can place a breakpoint where the install-wide bytes end. The main thread and dispatched workers split there (`providerCallStage` in `src/engine/provider-diagnostics.ts`) on Anthropic Messages (a second system block with its own breakpoint), on `copilot-sdk` (`pinnedSystemBlocks` in `src/engine/copilot/stream/open.ts`, marking the pinned head static with a cache breakpoint and marking the session block with a cache breakpoint on Claude models), on `openai-codex` (the rest follows the head as its own item: a second developer item when the prompt travels as developer items, the first input item after `instructions` on SSE; see [Context engine](context-engine.md)), and on explicit-mode `openai-responses`. Sections fall into three stability tiers:

- Pinned: fixed by the install, the autonomy level and the admitted tool surface. Every session on the install shares these bytes. Covers identity through tool-contract in `v1`, and identity through operator in `v2`.
- Session: captured once per session and stable across its turns and its resumes. Covers harness-awareness (in `v1`), retrieval hints, project context, runtime, memory and the session-scoped dynamic fragments below.
- Turn: may change between turns. Covers the fleet inventory.

| Section or fragment id | Content | Layer | Source and caching |
| --- | --- | --- | --- |
| `project-context` | Under a `# Project` heading, a `Declared checks (verify):` line naming up to 12 of the project's declared check ids when `verify` is reachable, then the project handbook text. | session | Captured in the session source snapshot and sized by `selectProjectPreload`. |
| `memory` | The task-scored memory section. | session | Selected at each prepared turn but frozen into the compiled prompt until a completed compaction, a session switch or a recompile that another input forces. The `promptRecompiled` ledger entry records the frozen section, so a resumed process (`run --session`, ACP `session/load`, `/resume`) compiles the same bytes. Later changes arrive as a `# Memory update` block in the turn's reminder. See [Memory in the prompt](#memory-in-the-prompt). |
| `runtime` | Provider, model, the `Routes:` line, the context window, thinking guidance, the `model.anthropic-5-5` notes for a Claude 5.5 model, the `model.copilot-claude` route note for a Claude model on the Copilot runtime, the `operating.full-window` notes on a full window, and `operating.reply-language` when `chat.replyLanguage` is set. | session | Rendered on every compile. The `Routes:` line is frozen per route identity. |
| `context.workspace-root` | Absolute workspace root, local OS account and hostname. | session | Snapshot. The workspace facts stay pinned for the session while the process lives, even when another source is recaptured. Per-session facts are not in this fragment; see [Session context](#session-context). |
| `context.fleet` | Observed SSH host readiness and capacity. | turn | Rendered per compile when `fleet.hosts` is non-empty and `dispatch` is attached; its hash is part of `inputEpoch()`. |
| `context.pancode-repo-awareness` | The note that the workspace is PanCode's own source tree, and whether the running build came from that tree or from another one. | session | Snapshot. |
| `context.catalogs` | Installed ambient skills, agents and playbooks by name and a short purpose, plus user-scope MCP server ids. Each list is capped at 60 entries. Skills supplied via explicit CLI `--skill` paths stay out of `context.catalogs` and `readySkillCount` and ride in the turn reminder as `[Explicit skills]` (cleared once when a resumed invocation omits `--skill`), so resuming with or without `--skill` keeps the compiled prompt byte-identical. | session | Snapshot. Grants nothing. |
| `context.project-rules` | Unconditional `.pancode/rules`. | session | Rules load into the snapshot. A path-scoped rule a working-context file activates is not compiled: it rides that turn's reminder under `# Project rules for files in working context`, again only when no message in context carries it. |
| `context.operator-profile` | The capped operator profile. | session | Snapshot. |

### Session context

Facts that differ between two sessions on an unchanged tree are not compiled into the system prompt, so two sessions in one workspace share the whole prompt as a cache prefix. The prompts extension renders them as a `<session-context>` block (`renderSessionContext` in `src/domains/prompts/extension.ts`), bounded at 400 characters before the lines named last here: git branch and tree state, the last recorded session in this workspace that a model answered in, the last commit, and a `Rigor: high` line when the project or `PANCODE_RIGOR` declares it. Outside that bound follow a line naming a missing bash or git, the task, runtime and notes of the validation contract at high rigor, each with a bound of its own, and the time the project orientation snapshot was recorded. The block rides in the reminder of the session's first user message, beside the task scope. It is sent again only when no message still in context carries it, as after a compaction that summarized the first turn away. It is captured once per session and pinned with the workspace facts.

### Local clock

The operator's local date, time and zone stay out of the compiled system prompt so midnight does not invalidate the cached prefix. At every main-turn start, continuations included, the `observer.local-clock` middleware reads `operatorCalendar` ([format-time.ts](../../src/core/format-time.ts)) and puts the local date, weekday, `HH:MM` time, IANA zone with its UTC offset, and the date-grounding rule (any date written in an id, record or prose comes from this date) in the turn's reminder ([local-clock-reminder.ts](../../src/domains/middleware/local-clock-reminder.ts)). If the local date changes while a turn is running, the first tool result after the change carries one `[Clock]` annotation with the new date and the same date-grounding rule. A nested gateway capability is not announced a second time.

### Promoted extension tools

An extension tool promoted by `runtime.promote` is part of the same typed tool-surface input as a builtin direct tool ([compiler.ts](../../src/domains/prompts/compiler.ts), [extension-runtime-tools.ts](../../src/tools/extension-runtime-tools.ts)). The compiler names it on the `Direct tools` line, and its exact attached schema is part of the cache identity. Promotion belongs to the installed extension, not to a turn or a template.

### Route provenance

The runtime block carries one line, `Routes: main <source>, side <source>, agents <source>...`, built from `routeSourcesFor` in [chat.ts](../../src/entry/boot/chat.ts) (which also appends any session-scoped keys such as `use session`, role overrides, or `task.<job> session`). Each source is the winning scope (`call`, `session`, `team`, `thread`, `project.local`, `project`, `user`, `default`), `off`, or `unrouted`. A `session` source means an override that lives in process memory, including a CLI flag. The orchestrator reads the sources from live settings state, so a compaction summary that drops a session route cannot decide what PanCode says about it. It freezes them per route identity (connection, runtime and wire model), so a thinking-only override does not rewrite the line, and it reads them again after a completed compaction or a session switch. Only attended sessions pass route sources, and they are part of the session inputs that the cache identity hashes, so a changed source recompiles the prompt.

### Task scope

The turn's scope (mode, delegation, skills, read-only, allowed tools and delegated tools) renders as a `# Current task scope` block from `turnScopeGuidance` in `src/core/turn-constraints.ts`. It is not part of the compiled system prompt. A main turn carries it in the `<system-reminder>` of that turn's user message, kept verbatim in history and repeated on continuations. A dispatched worker receives it as a task message. Only the session's standing tool limits, such as an operator flag or an ACP ceiling, enter compilation, so a scope change between turns does not recompile the prompt. Admission still enforces the scope.

### Memory in the prompt

The compiled `# Memory` section stays in the prompt until a completed compaction, a session switch or a recompile forced by another input. A resumed process restores it from the session's last `promptRecompiled` entry rather than selecting afresh. A record approved or revised later reaches the model in the next turn's reminder as a `# Memory update` block, and a record rejected or deleted since arrives as a withdrawn line. A record that only dropped out of the ranking is not withdrawn. Operator-stated records are carried first and bypass the turn's relevance gate, and statements the operator pinned to this session join the same section as `[note-…]` entries, tracked by the update block like stored records. See [Evidence and Memory](evidence-and-memory.md#operator-stated-memory).

### Mid-session autonomy changes

A change of autonomy level during a session does not recompile the prompt. The host appends a durable policy message, built by `renderSessionPostureUpdate`, that supersedes the compiled safety posture and the posture-dependent turn-ending and settings-change guidance. The session ledger records it as a `pancode_posture_update` entry under the generation recorded by `pancode_posture_generation` (`src/session-control/posture-policy.ts`).

### Project context

The prompts extension captures the project handbook once per session through the context domain. `selectProjectPreload` renders it in full when it fits 200,000 UTF-16 code units. Otherwise it renders the largest safe prefix of each handbook, nearest handbook first, under a `<project-preload>` notice that lists the included and omitted physical line ranges and how to read the rest. The result is classified as `full`, `partial` or `none` and recorded on the compiled prompt as `projectPreload`. The class follows the handbook sources, so with no handbook loaded it is `none` (reason `no-pancode-md`) even though the support fragments still put text under `# Project` ([preload.ts](../../src/domains/context/preload.ts)). `--no-context-files` (`-nc`) suppresses project context entirely. Handbook selection and discovery are in [Project Context](project-context.md).

### Operator notes

Operator notes are not part of the compiled system prompt. They live in the compaction summary, as an `<operator-notes>` block. It carries the operator sentences that begin with `remember`, `keep in mind` or `don't forget` (the latest 30, each cut at 400 characters) and the text of any `/compact` instruction, cut at 8,000 characters. A `/compact` instruction also reaches the summarizer through an `<operator-instructions>` block. Compaction mechanics are in [Context Continuity](../guide/context-continuity.md).

## Hashing and caching

- Every compile returns `systemPrompt`, its SHA-256 `systemPromptHash`, a token estimate, a per-section token breakdown, and a `fragmentManifest` of `{id, relPath, contentHash, dynamic}` for each fragment that rendered. Inline dynamic fragments use `relPath` values under `inline/` and `dynamic: true`.
- `stablePrefix` is the byte count and SHA-256 of the trimmed identity section and operating-contract section plus their separators. Workers expose the same measurement over their own identity and contract.
- The chat reuses the compiled prompt byte-for-byte while `mainPromptCacheIdentity` is unchanged. That identity is version 2 and hashes the connection, runtime and wire model ids, autonomy, session id, working directory, sorted working-context paths, the context-window source, `inputEpoch()`, the full session inputs (which include route sources, the session's standing tool limits, ready-skill count, the frozen memory section, `headless` and `liveSteering`), and the exact attached tool-schema bytes.
- `inputEpoch()` joins the fragment epoch, the agent-catalog revision, the session-source epoch and the hash of the fleet inventory.
- The session source snapshot freezes project context, rules, the operator profile, the workspace facts, repo awareness and catalogs. A context operation in the workspace or an ancestor, and a config hot-reload, invalidate it, and the next compile captures them again. The workspace root, the session-context block and the capture time are carried over from the invalidated snapshot, so git state that changed mid-session rewrites neither. A new session captures its own. The first prompt of a fresh session compiles before the session exists, under an empty id; that capture is parked and adopted by the session created after it, so turns one and two stay byte-identical.
- A recompile that changes the text appends a `promptRecompiled` ledger entry (previous hash, new hash, token estimate). Each distinct prompt structure is journaled once as a `prompt.compiled` record whose `prompt-structure` object holds the section and fragment breakdown.
- Workers have no snapshot. `compileWorkerPrompt` loads rules and the operator profile for the run's working-context paths on each compile and returns `rulesApplied` and `operatorProfileApplied` for the run's provenance.
