# Prompt Envelope and Tools

PanCode keeps the model-facing envelope stable and moves enforcement into the runtime registry and safety policy.

Main sessions attach a small coordinator surface (read, bash, edit, write,
grep, code_nav, verify, context, ask_user, finish, gateway and dispatch, with monitor, steer and tasks when they register, plus terminal and decide directly on the terminal UI coordinator, page_operator while a TUI attach host is open at pair or approver ceiling, consult
when `routes.decide` resolves a target at startup, and memory_note when the agent keeps lessons) and discover other tools, agents, and
playbooks progressively through the gateway. Workers keep their recipe execution surfaces. The compiler receives registered
builtin presence separately from attached schemas so it can teach reachable
gateway capabilities without claiming those tools are attached. Lazy MCP tool
registration does not change this builtin presence input or the stable prefix.

Which fragments each prompt tier carries, and how they are selected, is in [Prompt Compilation](prompt-compilation.md). This page covers the envelope around the compiled text: cache identity, section order, tool delivery and bounded results.

Source of truth: [tool-names.ts](../../src/core/tool-names.ts), [agent-tools.ts](../../src/tools/agent-tools.ts), [bootstrap.ts](../../src/tools/bootstrap.ts), [policy.ts](../../src/tools/policy.ts), [observation.ts](../../src/tools/observation.ts), [ignore-policy.ts](../../src/tools/ignore-policy.ts), and the per-tool modules under `src/tools/**`.

## Typed composition and cache identity

The chat loop compiles a provider-facing system prompt from typed inputs. The
version-2 compile identity hashes the connection id, runtime id, wire model id,
autonomy, session id, working directory, sorted working-context paths, context
window source, prompt-input epoch, resolved session inputs, and the exact
attached tool-schema bytes. `mainPromptCacheIdentity` in
[prompt-cache-identity.ts](../../src/session-control/prompt-cache-identity.ts) owns that list.

The compiled prompt is reused byte-for-byte when the complete identity is unchanged. The session's standing tool limits (an operator flag or an ACP ceiling) and ready-skill counts are part of the resolved session inputs, so changing them recompiles the appropriate conditional sections. A turn's own scope is not an input: it rides in that turn's reminder, so a scope that changes between turns leaves the compiled bytes alone. The compiled memory section stays frozen until a completed compaction or a session switch, a resumed process included (the `promptRecompiled` entry records it), and the `Routes:` line stays frozen per route identity (connection, runtime and wire model) until one of those events. Memory approved in between reaches the model in the turn's reminder as a `# Memory update` block. Handbook source bytes and prompt inputs are captured per session, so ordinary recompilation does not silently reload edited files. Init, refresh, and reset invalidate the session snapshot and prompt cache, including partial-write failure paths; config hot-reload also invalidates inputs. Path-scoped rules never enter the compiled prompt: a rule a matching file activates rides that turn's reminder once. When recompilation changes the text, the ledger records `promptRecompiled` with previous hash, new hash, token estimate and the frozen memory section. The bounded handbook preload retains exact safe prefixes; captured-source hashes belong to its accounting/manifest metadata. Model-facing omission notices identify source paths and line ranges, and later filesystem retrieval reads current bytes.

## Section order: stable prefix first

The immutable prefix contains identity and the constitutional operating contract. Its `stablePrefix` metadata records the exact UTF-8 byte count and SHA-256, including the following section separator. Machine paths and tool-dependent documentation routing live in a separate harness-awareness section that precedes captured project context, so changing gateway access or installation paths cannot disturb the constitution. Worker prompts expose the same measurement for their own identity and shared/assigned-task contracts.

The remaining layers follow `SESSION_PROMPT_SECTION_ORDER` in [compiler.ts](../../src/domains/prompts/compiler.ts): delegation, skills, safety, tool contract, harness-awareness, retrieval hints, project context, and runtime. Additional fragments and then memory render last. The runtime layer names the provider, the model, the `Routes:` line, and the context window; the operator's local date, time, zone and date-grounding rule ride in the uncached turn reminder (`observer.local-clock`) rather than the compiled prompt, so midnight does not recompile it. The current task scope is not a compiled section, and neither are the per-session facts (git state, the last recorded session, the orientation time), which ride in the session's first user message ([Session context](prompt-compilation.md#session-context)), nor the operator's recent context-operation results, which ride in the next turn's reminder. In `v1`, everything through tool-contract depends only on the install, autonomy and tool surface, and the compiler records `pinnedPrefix` before `harness-awareness` (which embeds per-home XDG paths); in `v2`, those paths sit in `runtime` and `pinnedPrefix` ends after `operator` at the empty `harness-awareness` slot, so a provider can place a cache breakpoint there. Memory and effective-context-window changes preserve the preceding bytes. A changed tool surface or conditional role layer invalidates from its first changed byte; a stable-prefix hash is a reuse candidate, not a claim that the backend actually reused KV state.

`TurnConstraints` comes from [turn-constraints.ts](../../src/core/turn-constraints.ts); the compiler shares `turnAllowsTool` with admission. `mode` is an explicit host workflow switch (`answer`, `proposal`, or `change`), never inferred from English and never an authorization grant. `turnScopeGuidance` renders the mode, delegation, skills, read-only, allowed-tool, delegated-tool and denied-tool constraints as a `# Current task scope` block. A main turn carries that block in its `<system-reminder>` and a dispatched worker receives it as a task message, so it never enters a compiled prompt. Admission still enforces the scope. Where a standing tool limit reaches the compiler, an allowlist suppresses forbidden capability guidance, including secondary gateway calls, and the Direct tools line still describes the actual attached schemas. Unknown inputs retain the ordinary policy. This is a typed compiler, with a few fragment substitutions, not a general template language.

The composition root snapshots ready skills by workspace, prompt-source epoch, trust/discovery settings and explicit skill paths. The compiled prompt's ready-skill count and catalog count only ambient skills, so ready-skill count zero omits system-prompt activation instructions; explicit CLI `--skill` paths ride in the turn reminder as `[Explicit skills]` (and clear once on resume without `--skill`) without recompiling the prefix. Main turns on attended and headless surfaces receive task-ranked advice from [skills-reminder.ts](../../src/domains/middleware/skills-reminder.ts): up to five likely skills with the surface's load call, plus up to three admitted gateway capabilities. A skill that declares `triggers` is suggested only when the message names it or reaches two thirds of one trigger's terms, so a lone installed skill is not offered on one shared word. The registration can refine the advice at `before_tool`, with at most two distinct advice emissions per turn. Greetings, answer/proposal modes and explicit pending skill requests suppress ranked advice. Disabled skills and context-tool restrictions suppress skill suggestions; admitted gateway capability advice can still render. The advice is model-only message text. Explicit skill requests use the activation/admission channel.

Warming and actual requests compare their effective prompt and ordered schema identities after public transforms and payload hooks. Task ranking changes reminder text, not the session tool schema set. Explicit turn constraints can narrow the surface and therefore change its cache identity.

`Context window: N` is the window PanCode budgets this turn against. It is a
resolved figure, not proof of backend capacity: `contextWindowSource`
([runtime-resolution.ts](../../src/domains/providers/runtime-resolution.ts)) records which layer answered, and
the answer may be `loaded`, `probe`, `connection-override`, `catalog`, `model-hint`,
`descriptor-default`, or `unknown`. Only the first two rest on anything observed.

The resolver combines requested, configured, observed, and saved limits rather
than treating them as interchangeable. See [the context engine](context-engine.md) for the precedence and
capacity safeguards of context window resolution.

Each `prompt.compiled` record in the session's telemetry journal carries that window and the layer that answered it
(`contextWindow`, `contextWindowSource`) alongside a `layoutVersion` for the prompt
layout itself, so a recompile whose only cause was the window moving is explained
by the record rather than inferred.

`PROMPT_MANIFEST_VERSION` ([prompt-manifest.ts](../../src/domains/session/prompt-manifest.ts)) is `4`. The version 4 layout has typed layers, a separate harness-awareness section, a final task-scope layer and restart-stable orientation with a durable prior-session cutoff. The version is recorded as `layoutVersion` on `prompt.compiled` and is independent of the journal format. The field tracks the layout rather than the inputs. Bump it when the compiled text moves for a reason other than a changed fragment, a changed tool surface, or a changed setting, so that a resumed session has the version in hand to explain the single `promptRecompiled` entry its first compile writes.

### What not to add to the prefix

Keep task-specific and volatile facts out of the immutable identity and
constitutional prefix. Put current state in the appropriate changing layer,
user message, or tool result. The runtime layer precedes customization.

Stable effective prompt and tool-schema bytes make prefix reuse possible on
backends that support it. They do not guarantee a cache hit: serving policy,
residency, and the backend's cache implementation also matter. Use reported
cache evidence to assess reuse, rather than assuming a fixed latency saving.

Bound tool results with the existing envelope caps. Treat any proposed limit on
model narration as a behavior change to evaluate, not an established quality or
cost improvement.

The disk fragments under `src/domains/prompts/fragments/` are layered by who
reads them: shared, attended-only, headless-only and worker-only. [Prompt Compilation](prompt-compilation.md) lists every fragment with its tier and render condition. The governing rule is that a fragment which teaches a tool is absent
when the tool is, the same rule the Fleet block follows.

Tool hints cannot establish tool availability. The Tool Contract's
`pancode_hub` entry independently points at agent, prompt, playbook, and
pack discovery when `gateway` and that capability are admitted and the scope
permits workflow discovery, so disabling skill discovery alone does not hide
the rest of the hub. Catalog reads activate and install nothing.

The prompts extension adds dynamic fragments for the workspace root, project rules, the operator profile, catalogs and PanCode source-tree awareness; see [dynamic sections](prompt-compilation.md#dynamic-sections). Pending skill requests and middleware reminders are visible text in the user message, not hidden prompt machinery.

### Promoted extension tools

An api 2 extension tool named by `runtime.promote` is attached under its qualified `extension_<id>__<tool>` schema like any other direct tool. Its spec is built the same way whether it is promoted or behind the gateway, and differs only in placement, so admission, hooks, approvals and loop-guard facts do not depend on placement. The gateway refuses a promoted name, which leaves one route to the tool. The promoted set belongs to the installed extension, so its schemas are the same bytes on every turn, and a reload that changes them changes the session's tool signature. An extension promotes at most four tools, each tool's description and input schema together stay within 2,048 bytes, and a session attaches at most eight promoted tools across all extensions; the rest stay behind the gateway, and the reload logs which ones. Dispatched workers never receive promoted tools. [Promoted tools](../guide/harness-extensions.md#promoted-tools) gives the manifest fields and operator review.

### Pinned context

An api 2 extension hook can set one block of durable state for the session's model with the `pin_context` effect, at most 8 KiB of UTF-8 per extension ([pinned-context.ts](../../src/domains/extensions/pinned-context.ts)). A new value replaces the old one and empty text clears it. The block rides host-framed text in the message tail, never the system prompt. It is sent at the head of the next request's new messages, and again only when the context no longer carries its current value: after the value changed, or after a compaction summarized away the message that carried it. An unchanged block therefore costs nothing, and a changed one is new tail text rather than a rewrite of the cached prefix. A main session's blocks persist with the session, so a resumed session has them on its first request, a fork starts with its parent's blocks, and a reload that removes the extension clears its block. Dispatched workers never receive pinned context.

## Prompt template expansion

Ordinary prompt templates expand into the operator's user message before submission. They do not alter the compiled system prompt or bypass the trust check on project-scope compatibility roots. As an explicit exception, display-only templates (`display-only: true`) render directly to the transcript as local operator cards without consuming tokens or being sent to the model. The prompt-root locations, frontmatter fields, and trust rules are documented in [extensions-and-sharing.md](../guide/extensions-and-sharing.md).

The first whitespace character after `/template-name` is the command delimiter; CRLF counts as one delimiter. Leading whitespace before the slash is also command framing. Every byte after that delimiter is the argument payload, including leading or trailing whitespace, repeated spaces, tabs, quotes, and line breaks.

Argument parsing and substitution follow pi-coding-agent 1.0 semantics ([prompt-templates.ts](../../src/engine/prompt-templates.ts)). Unquoted whitespace of any kind, including newlines, separates arguments. Single or double quotes preserve whitespace inside an argument and are removed from it. There are no escape sequences, an unterminated quote runs to the end of the payload, and an empty quoted argument is dropped. Joining parsed arguments therefore loses unquoted line breaks; use `$ARGUMENTS` to preserve the full payload.

| Placeholder | Expands to |
| --- | --- |
| `$ARGUMENTS` | The raw payload, byte-for-byte. |
| `$1`, `$2`, and other digits | The parsed argument at that one-based position, or an empty string when absent. |
| `$@` | All parsed arguments joined with single spaces. |
| `${N:-default}` | Argument `N`, or `default` when it is missing or empty. |
| `${@:-default}` | All parsed arguments joined, or `default` when that is empty. |
| `${ARGUMENTS:-default}` | The raw payload when at least one parsed argument exists, otherwise `default`. A whitespace-only payload has no parsed arguments. |
| `${@:N}` | Parsed arguments from position `N` onward, joined with single spaces. A position below 1 counts as 1. |
| `${@:N:L}` | `L` parsed arguments starting at position `N`, joined with single spaces. |

A default is the literal text up to the next `}`. Substitution is one pass over the template, so inserted text that looks like a placeholder, such as `$1` inside an argument, stays data. Braced forms are scanned only up to the last `}` in the template, because no braced placeholder can start after it; the tail takes the unbraced forms alone. That keeps scanning linear in template size, so a template of unterminated `${N:-` openers does not trigger repeated rescans. Template names that collide with a built-in slash command are ignored with a collision diagnostic.

## Directory-scoped handbook overrides

In addition to project root `PANCODE.md` handbooks, PanCode supports directory-scoped `PANCODE.override.md` files:
- An override handbook replaces inherited project instructions for its containing directory and all descendants.
- Sibling directories outside the subtree continue to inherit from the root handbook or their own local overrides.
- Deeper subtrees within the directory may add further localized guidance.
- Prompt blocks preserve explicit source paths for attribution and debugging.
- Empty or unreadable selected overrides fail closed. Ordinary authored Markdown is accepted without a structured project identity, and context resets never delete override files.

## Tool Contract rendering

The coordinator Tool Contract names the actual attached schemas on a `Direct tools` line and teaches
task-shaped discovery. It carries three parts, each rendered only for what the surface reaches:

- A capability map that lists every reachable builtin once, by name with its registry objective, grouped Inspect, Change, Run, Coordinate and Operator by plane. A builtin behind the gateway is marked `(gateway)` and carries its required arguments; a direct one may carry a starter example. Argument cues and examples share a 1,400-byte budget across the map. The registry's one-sentence usage note for a builtin rides on the same line as its entry. The `verify` example names the project's first declared check.
- One calling rule ahead of the entries: how to `call` a `(gateway)` entry, `describe` first when no arguments are shown, and `find` for what is not listed.
- The turn-ending contract, only where an operator can answer an `ask_user` interview.

The fleet roster is not preloaded. `dispatch(list=true)` and describe deliver per-agent and per-capability detail at their step, and the SSH host inventory appears only as a dynamic fragment when hosts are configured. A headless prompt leaves eight operator-facing capabilities out of the map; see [Prompt Compilation](prompt-compilation.md#headless-main-prompt).

Worker prompts render the Tool Contract as base lines plus one optional guidance sentence per admitted tool, sourced from the tool registry (`ToolMetadata.promptHint` in [tool-spec.ts](../../src/tools/tool-spec.ts), assigned in [builtin-tool-catalog.ts](../../src/tools/builtin-tool-catalog.ts) and [core-bootstrap.ts](../../src/tools/core-bootstrap.ts)). The base lines state that the attached schemas are the worker's complete tool surface, list the admitted canonical tools, and say that persona and bound-skill instructions never add tools. A hint carries only a decision-local call shape that the tool's own description cannot. Hints are deduplicated, sorted, and render only for tools on the admitted surface, so a hint can never manufacture a tool. Removing a tool from the surface removes its hint with no compiler change. Adding a hint is a deliberate prompt-text change.

## One tool surface per session

For tool-capable providers, PanCode attaches only the admitted direct registry projection as the session tool surface. Gateway capabilities remain registered but carry schemas only in discovery results. The list is deterministic and sorted through the worker-tool resolver (`resolveAgentTools` in [agent-tools.ts](../../src/tools/agent-tools.ts)), so the serialized schemas stay byte-identical on every submit. The schema handed to the agent loop is `wireParameterSchema(spec.modelParameters ?? spec.parameters)`: a copy with every `~`-prefixed key removed, because TypeBox 1.x stamps string-keyed markers such as `~unsafe` and `~optional` on the schemas it builds and, unlike the older symbol keys, those survive JSON serialization and reach the model as properties. Validation is unaffected (`Value.Check` answers identically with and without them) and the registry keeps the original object. `src/tools/agent-tools.ts` is the single agent-tool adapter across the codebase. Both the orchestrator session and worker subprocesses resolve their tool set through the same `effectiveToolNames` narrowing function, ensuring that the attested signature and runtime surface cannot diverge.

Tools are keyed strictly by the canonical `ToolName` union defined in [tool-names.ts](../../src/core/tool-names.ts) with no alias table. Pure and idempotent `prepareArguments` normalizers defined on `ToolSpec` serve as the sole leniency layer for coercing alternate or weak-model parameter formats.

Tool visibility is not a per-turn hinting system. Pending-skill policy, ask-user policy, Bash policy, path policy, protected artifacts, dispatch admission, middleware, and the autonomy mapping are enforced when a tool is invoked. The `autonomy` level is applied at registry admission after the safety net passes a call; the safety prompt fragment mirrors that enforced matrix as guidance to the model. Prompt text and provider schemas do not bypass the registry.

When a mutating call fails, the agent loop holds the later mutating calls of the same response and returns `held: an earlier change in this response failed` for each ([mutation-hold.ts](../../src/engine/mutation-hold.ts)). A Claude SDK worker applies the same hold across its built-in tools and PanCode's bridged tools, and a Copilot SDK route runs its tools through the agent loop. Reads, pure check commands, `verify`, `ledger`, `tasks`, `finish` and a `steer` cancel are not mutating, so they still run. A failure that carries a structured refusal (`details.refusal.kind`, as a refused dispatch admission does) or that a hook blocked changed nothing and arms no hold.

Providers that cannot call tools receive no schemas, and the prompt tells the model to proceed without tool calls.

## Canonical worker harness

Native and mediated dispatch workers use a separate prompts-domain compiler over the shared fragment table. The stable system prompt contains identity-lite, the constitutional operating and assigned-task contracts, steering guidance unless the worker has no steer channel, the final toolkit contract, effective safety and permission routing, one final persona, and any scoped project rules and operator profile. The exact order is in [Prompt Compilation](prompt-compilation.md#worker-prompt). A request persona replaces the recipe body; eligible bound-skill instructions remain inside the final persona without widening tools. Authored handbook context travels separately in a bounded dynamic message, not in this stable system prompt.

The operator-editable system layer uses `additionalFragments`. The operator profile renders unconditionally within its cap, while project rules are selected through real glob matches against the run's working-context paths: the declared intent paths (`read_roots`, `write_roots`, `relevant_paths`), or, for a request without typed intent, the request's `writeRoots` and path-like tokens in the task and briefing. The separate handbook message follows the effective project-context tier: native defaults depend on capability class and recipe, with workers using the `coder` recipe and verification workers bounded and Scout none; ACP defaults to none and requires `projectContext: "bounded"` in its configuration. A bounded run compiles the captured authored Markdown into rule units and receives the invariants, the units scoped to its dispatch paths and its role's unscoped units within 6,000 UTF-16 units (`selectWorkerHandbook` in `src/domains/context/handbook-units.ts`). A handbook with no H2 rule sections keeps the shared exact-prefix selector within 1,500 UTF-16 units including source wrappers and omission notices. The raw authored branch does not inject a second structured projection of conventions, invariants, or verification. A caller that supplies only structured project context receives the project name, conventions, and invariants; their derived verification supplement is limited to verification-class workers.

The worker compiler runs after connection capability and tool-profile admission. Canonical names match `WorkerSpec.allowedTools` and attached schemas: a worker's tools depend on its recipe and profile, never on its task wording, so workers of one recipe share a cached prefix (a non-Scout worker whose task names no source path or navigation work gets one sentence at the end of its task message preferring `read` and `grep` over `code_nav`), narrow profiles remove excluded schemas and guidance, and tool-incapable native connections receive a no-tools contract. Turn-level `--deny-tools` (without `--delegate-tools`) withholds matching optional or synthesized tools from the worker envelope (including `gateway` and ceiling-admitted gateway tools when `gateway` is denied) instead of refusing recipes that list them as optional; required tools and explicit allow or delegation ceilings still refuse when exceeded. Claude SDK aliases are filtered from the same set. For omitted handbook text, native workers without admitted read capability are told retrieval is unavailable; unknown native capability makes the read instruction conditional. ACP and subprocess runtimes have unknown external tool inventories, so their notices refer conditionally to their own file-reading tools without promising a native PanCode read schema. ACP bounded-role admission continues to validate its raw persona rather than claiming a complete native toolkit. Retrieval reads current filesystem content, which may differ from the captured source identified by accounting/manifest hashes.

Project context, memory, bounded dispatch briefing, pipeline input, the assigned task, and the per-run safety-posture reminder remain dynamic user messages. A briefing is a separately delimited message labeled as untrusted task context/data; it is never concatenated into the task or stable system prompt. Dynamic ordering places shared project orientation and project context before per-run workspace (and approved external read roots), followed by safety posture, read-only and turn-scope messages, memory, briefing, the agent board, then predecessor handoffs and pipeline input, with pipeline input last. The board follows everything a batch's members share because its roster lists the members admitted so far, so it differs per member; `sharedPrefixSignature` groups non-fork members by the system prompt plus the contiguous dynamic prefix before the board, and fork members by the system prompt plus their inherited fork seed. These messages do not affect the stable composition hash. Persona, effective autonomy, connection tool capability, or final toolkit changes do affect it.

## Eight planes, forty-seven builtin tools

The canonical builtin catalog contains 47 tools organized in eight planes. A
particular session or worker receives the subset whose dependencies and policy
allow it to register. The policy table records each tool's plane, action class, size posture, and concurrency rule; tools within a plane can differ.
[policy.ts](../../src/tools/policy.ts) asserts these invariants at bootstrap, so drift between
the plane design, the safety classifier, and the registered specs fails loudly
instead of shipping a surface that behaves differently from what the policy
engine assumes.

`validateBuiltinToolPolicy` in [policy.ts](../../src/tools/policy.ts) runs when the core tools register,
so a tool whose declared action class disagrees with its plane or with the safety classifier fails at boot.

| Plane | Tools | Action class | Concurrency |
| --- | --- | --- | --- |
| OBSERVE | `read`, `grep`, `find`, `ls`, `count`, `code_nav`, `context`, `credential_present`, `pancode_docs`, `pancode_hub`, `data`, `vision`, `memory_recall`, `detail` | read | parallel |
| OBSERVE | `evidence`, `store` | read | sequential |
| MUTATE | `write`, `edit` | write | sequential |
| EXECUTE | `bash`, `verify`, `run_script` | execute | sequential |
| EXECUTE | `browser`, `fleet_transfer` | execute | sequential |
| EXECUTE | `git` | read | sequential |
| ORCHESTRATE | `dispatch`, `steer`, `job`, `agents` | dispatch | sequential |
| ORCHESTRATE | `monitor` | read | parallel |
| ORCHESTRATE | `tasks`, `ledger`, `terminal` | read | sequential |
| ORCHESTRATE | `limitation`, `consult` | read | parallel |
| ORCHESTRATE | `decide`, `finish`, `memory_note`, `self_compact` | read | sequential |
| RETRIEVE | `web_read`, `web_fetch` | read | parallel |
| INTERACT | `ask_user`, `page_operator`, `report` | read | sequential |
| INTERACT | `configure_pancode`, `restart_session` | write | sequential |
| ARTIFACT | `artifact` | write | sequential |
| GATEWAY | `gateway` | read (inner call retains its class) | sequential |

Several tools sit in a plane for containment rather than class:

| Tool | Placement | Why |
| --- | --- | --- |
| `git` | EXECUTE plane, read class, sequential | Fixed-argv git on the safe-exec spine. The inspection ops (`status`, `diff`, `log`, `show`) are reads. `add` and `commit` project their exact argv to a bash effect, so the safety net and the Git classifier judge them as mutations. Sequential so two calls never race the index. |
| `monitor` | ORCHESTRATE plane, read class, parallel | It never mutates a run. |
| `tasks` | Read class, sequential | It orchestrates the agent's own work rather than workers. Sequential so two board mutations in one batch cannot interleave. |
| `ledger` | Read class | A post is a proposal the host admits or refuses into the agent ledger and a read answers from a local mirror, so it touches no workspace. Reviewers and judges have a read-only dispatch restriction, where a write class would block the peer review the board exists for. |
| `terminal` | ORCHESTRATE plane, read class, sequential | Arranges PanTerm tabs, splits, and floats by name (`list`, `open`, `move`, `focus`, `show`, `hide`, `title`, `resize`, `close`, `send`, `reorder`, `group`, `fold`, `pin`, `color`, `mark`, `stack`, `zoom`, `swap`, `layout`, `next-waiting`) and touches no workspace. Every mutation waits for watch-stream confirmation and returns the same surface row shape as `list` (`details.changed`, `details.removed`). Starting a command or typing keys projects to unsandboxed bash for safety evaluation, and touching a surface this session did not open asks the operator under `terminal-surface`. Sequential so two opens never race the owned-surface cap. |
| `agents` | ORCHESTRATE plane, dispatch class, sequential, gateway-placed | Messages, assigns tasks to, and inspects receipts from sessions one hop away in the creation tree and workers this session dispatched. Sequential so sends reach receivers in order. |
| `page_operator` | INTERACT plane, read class, sequential, direct when attach host is open at `pair` or `approver` | Sends one short spoken push alert (at most 200 characters, one page per run) through this TUI session's open attach v2 host; never touches workspace files, and is absent in headless runs, ACP sessions, and workers. |
| `evidence` | OBSERVE plane, sequential | It only reads canonical evidence, trust status, gate decisions, and findings, but `run` mode may materialize a bundle under PanCode's data directory. |
| `store` | OBSERVE plane, read class, sequential | Its base class is read, and the classifier judges each call by its op: `tags`, `list`, `stat` and `get` are reads, `create`, `put` and `note` are writes judged at their target in PanCode's data directory, and `remove` or a `put` that would replace a blob asks. Sequential because those writes share one store. A worker's registry leaves the store read-only unless its dispatch granted tags. |
| `report` | INTERACT plane, read class, sequential | It drafts or offers a report about PanCode and never sends one; it writes only PanCode's own report store. Only the main session's registry registers it. |
| `restart_session` | INTERACT plane, write class, sequential | It only records a restart request. The operator approves it on a card and the interactive host runs it when the turn ends. It is refused at `yolo`. |
| `limitation` | ORCHESTRATE plane, read class, parallel | It appends one typed receipt to the session ledger and touches nothing else. The call is pure. |
| `finish` | ORCHESTRATE plane, read class, sequential, direct on the main registry only | It declares how the turn ended; the call and its result are its whole effect. The result ends the turn only when the model wrote a reply beside `finish` or earlier in the turn. A bare `finish` returns a request for the reply, and the next text-only response closes the declaration and the turn; a turn that still ends on a bare `finish` is a no-answer ending (`finish_without_reply`). A `finish` beside other calls is refused, so the declaration always comes after their results. |
| `decide` | ORCHESTRATE plane, read class, sequential | It appends one decision-board entry and touches nothing else. Sequential so two decisions in one batch cannot race the supersede lookup. |
| `consult` | ORCHESTRATE plane, read class, parallel, direct when bound | It filters up to 256 items the agent does not hold, returning only ids and scores, or sends up to four typed questions over a small state and up to eight workspace files (read under the read tool's containment and redacted) to the targets `routes.decide` resolves. It returns a hint, never a chosen option, and changes nothing. Only the session registers it, and only when a `routes.decide` target is bound at startup, so an unbound session's registry, gateway listing and prompt are unchanged, and dispatch never admits it for a worker. |
| `self_compact` | ORCHESTRATE plane, read class, sequential | It saves the agent's handoff note and asks the host to compact the agent's own context, touching no workspace. Only the native interactive host supplies the continuity port it needs, so bootstrap never requires it and an external agent loop never receives it. |

For `tasks`, board mutations append session task-ledger snapshots, and calls can
reconcile the project-local `.pancode/user-tasks.json` inbox while `pick` and
linked `done` update its durable correlation. These PanCode-owned bookkeeping
effects retain read class without granting source-workspace mutation authority.

Registration is conditional on wiring: `context` answers its workspace scope
from the bound session contract, or in a worker from a fresh probe of the
worker's own cwd that is never saved into the dispatching session, `dispatch`/`monitor`/`steer` register only
with a dispatch contract, `ask_user` registers only when an interactive or `--answers` handler
exists, `configure_pancode` registers with apply/rollback on an attended interactive session and
preview-only on a headless main session (including `--answers`), `restart_session` registers on an attended interactive session only when the working directory is PanCode's own source tree and the session runs from that build, `report` registers only on the main session's registry when its report host is bound, `terminal` registers when a terminal host is supplied (attached directly only on the terminal UI coordinator, while run and ACP hosts keep it behind the gateway and report unavailable), `agents` registers behind the gateway on coordinator sessions without a worker agent ledger, `page_operator` registers only while a TUI session has an attach host open with ceiling `pair` or `approver`, `ledger` registers for a worker that bound its
dispatch's agent-ledger port and for a session that has a dispatch contract
(there it is gateway-placed and adds no startup prompt entry). `web_read` and `web_fetch` are omitted when
`PANCODE_DISABLE_RETRIEVE_TOOLS=1`. Dispatch tool profiles narrow the surface for workers:
`minimal-local` is `read`, `grep`, `find`, `ls`, `git`, `context`, `code_nav`,
and `ledger`; `science-local` adds `verify`; `council-read-only` is `read`, `grep`, `find`, `ls`, `git`, `code_nav` and `context`; `full-agent` keeps everything that
the runtime registered and the recipe allows.

The session prompt's turn-ending section tells the model that an explicit, specific operator instruction is its own consent and is carried out without an `ask_user` re-confirmation, because the approval cards gate the risky commands. It asks only when the target is ambiguous or lies outside the workspace. At `yolo`, the turn-ending section keeps the same two-state structure and plan card while omitting approval-card wording on explicit instructions; the attended `yolo` safety section reserves `ask_user` for a decision only the operator can make, a requested interview, or the close of a requested plan, settling other open choices with reasonable defaults stated as assumptions.

`ask_user` keeps its typed `exposure: local | outward` admission fact separate from caller prose. The registry uses exposure only in the enforced autonomy mapping. After admission, the host carries the normalized fact into the shared decision-presentation classifier; question text, headers, options, summaries, and requested color or severity words cannot select a consequence tier. The resulting presentation object contains no admission disposition and cannot grant authority.

### Consolidated call shapes

Several tools cover a family of operations through one schema:

- `find(pattern, path?, order?, limit?, include_ignored?)` locates paths by glob pattern (`*`, `**`, `?`, `[abc]`), default limit 500. `order="path"` (default) returns fd's native order; `order="mtime"` returns newest first from a bounded candidate set instead of statting the whole tree, and reports `details.candidates` when the candidate cap made the ordering approximate.
- `grep(pattern, path?, mode?, glob?, ignore_case?, literal?, context?, limit?, include_ignored?)` searches file contents with ripgrep, degrading to a bounded pure-Node search when rg is absent. `mode=content` (default) returns line-referenced matches, `mode=files` returns matching paths, `mode=count` returns per-file counts. Context lines are consumed from rg's `--json` stream.
- `context(scope="workspace"|"settings"|"plan"|"review"|"keys"|"skills"|"recall"|"budget"|"semantic")` observes the session workspace snapshot, explains effective settings, routes and inventory through an allowlisted read-only projection, shows the computed default route plan (`plan`), lists route and connection findings with fixes (`review`), inspects the effective keymap (`keys`), activates installed skills, retrieves persisted historical results, reports the live request budget of the native main session, or searches the opt-in [semantic index](../guide/semantic-context.md), a scope offered only when that index is configured. Settings reads use the session settings getter, support query/limit/offset pages, omit credentials and arbitrary command configuration, and return an unavailable error when no authoritative getter is bound. Recall accepts `ref` for exact retrieval or `query`, `limit`, and `offset` for discovery. Bundled docs and recipe browsing use gateway capabilities `pancode_docs` and `pancode_hub`.
- `verify(check?, path?, args?, browser?, cwd?, timeout_ms?, max_output_bytes?)` runs declared verification. `verify()` lists package.json verification scripts and strict version-1 or version-2 `.pancode/verifiers.yaml` entries through the same `{id, description, command, cwd, timeoutMs, tags, source}` projection. Version 1 supports command checks; version 2 also supports `numeric-compare`, `perf-budget` and `reproduce` judgements. New catalogs use version 2; see the [project verifier contract](../guide/tool-usage.md#project-verifier-catalog). A version-2 check that declares a `runs` directory judges one sweep run per call, named as `check="<id>/<run>"`. `verify(check="<id>")` runs a package script, the catalog's exact argv/cwd/timeout, or a check derived from the repository's Python, Cargo, Go, CMake, Makefile, justfile or CI files through safe-exec with no shell ([derived checks](../guide/tool-usage.md#derived-checks)). Model `args`, cwd, timeout, output-cap, and environment fields cannot mutate a project entry. `verify(check="frontend", path=...)` validates an HTML/CSS/JS artifact without granting shell access.
- `gateway(op="call", capability="artifact", args={kind: "plan"|"review"|"report", content: ...})` writes named artifacts: Markdown documents (default `.pancode/artifacts/PLAN.md`/`REVIEW.md`/`REPORT.md`; `path` may override inside the workspace) and leaves the turn open so the model writes a reply. Skills are not artifacts; a `SKILL.md` is authored outside protected active skill roots with the ordinary write tool and validated by the hub validator (`pancode hub validate`) before operator installation.
- `dispatch(task?, tasks?, mode?, ...)` supports a first-class singular assignment (`task`) and a batch (`tasks`). When both arrive the batch wins: each item is its own assignment and the top-level `task` is ignored, as its schema description says. `task` is worker instructions; `briefing` is optional bounded parent context/data and cannot replace it. Briefing stays a separate dynamic message with its own provenance on the run ledger row, never part of the recorded task. A shared top-level briefing applies to strings and objects without an override; an object-level briefing wins. Blank values are omitted, the cap is 12,000 UTF-8 bytes, and approval pins the exact canonical value. Ordinary handles enter one registered event consumer immediately. Synchronous calls auto-wait until the stream ends and the run settles; `detach:true` returns ids after durable batch registration while the same consumer continues. Review and compete retain gate-sensitive direct drains. Task objects may include `persona`, `tool_profile`, and a typed `budget: {toolCalls, retryRevision?}`. Admission does not range-check the budget against the recipe maximum or `fleet.limits.toolCallsPerRun`; in advisory mode a native worker's hard tool-call ceiling is never below the requested `toolCalls`. `retryRevision` is the only authority for a later retry or review revision to grow its phase. Pipeline output is threaded as bounded data. A successful native or ACP run requires a nonempty final output in its settled run record; exit zero without one fails as `worker_final_output_missing`, with unfinished text retained only as partial diagnostics. Without `max_output_bytes` each run comes back compact: its key facts, its trust or verdict line, its evidence notices and an answer excerpt of at most 2,000 bytes that names `monitor(mode="record", run_id=...)` for the rest. Setting `max_output_bytes` returns each run's full answer within that many bytes in total (default 20,000). A `verifier-report` whose own fail verdict no executed check produced reads `review verdict: fail (N findings)`, not a failed validation. Checks the operator named in the turn are attached as verification intent except for piped, redirected or `--`-argument script commands, and read-only Scouts, external Scouts, read-only shadow recipes and explicitly read-only verification runs do not inherit them. `dispatch(list=true)` renders the catalog. The main session attaches a compact schema, and `gateway(op="describe", capability="dispatch")` returns that schema plus an `advanced` block with the canonical fields it omits; see [dispatch](../guide/tool-usage.md#dispatch-run-bounded-tasks-on-fleet-agents).
- `monitor(run_id?, mode?)` is read-only visibility into known synchronous and detached runs: `list` enumerates, `status` reports one, `peek` returns the in-process event tail, `record` returns the run's answer as plain text (up to 12,000 bytes) followed by its settled record and seal verdict as JSON, where `output.text` reads `[the answer above]`, all within 14 KiB; the answer is shown only when the seal verifies, `tools` lists the tool calls a run made, and `wait` observes one run without collecting or canceling it. `collect` is the authoritative terminal batch operation over a detached batch or run-id list; it blocks while its runs are in flight, up to its timeout, returns each run in the same compact form as `dispatch`, and is required before final synthesis. Completed output carries the run's seal verdict, evidence verification, briefing provenance, and bounded project-context provenance as distinct detail fields. Successful typed internal-helper results use compact text and `details.runs[].helperResult`; the full settled record remains available through `monitor(mode="record")`. The coordinator uses grounded helper results for navigation without routinely repeating their investigation.
- `steer(run_id, action, message?, request_id?)` controls a running worker: `guide` writes a canonical trimmed steering message to an HTTP or SDK worker, `cancel` terminates it, and `approve` or `deny` answers one worker permission request raised to the main agent. Successfully written steers gain ordered byte/hash/timestamp provenance; after the runtime accepts the guidance, `pancode_steer_received` acknowledges the exact matching sequence, and prose is never stored in the ledger or the run's telemetry. Single-shot subprocess runtimes and ACP remain non-steerable. Interactive operators can steer synchronous live-input runs; parent-model steering requires detached ids because model tools are sequential.
- `gateway(op="call", capability="store", args={op: "tags"|"create"|"list"|"stat"|"get"|"put"|"note"|"remove", tag?, blob?, path?, ...})` reaches the project store, which lives outside the working tree and is shared by the main session and every worker of the project. `put` copies a workspace file into a tag, `stat` reports what PanCode recorded and whether the bytes drifted, and `get` returns a readable path to pass unchanged to `data`, `read` or `run_script`. See [the store guide](../guide/panstore.md).
- `gateway(op="call", capability="job", args={action: "create"|"pause"|"resume"|"stop"|"cancel", runner?, ...})` creates and controls session-owned interval jobs. A `main` job repeats a prompt, a `command` job polls an exact argv without a shell, and an `mcp_event` job subscribes to one MCP event and starts on its arrivals. `until` ends a command job when its stdout JSON matches, `also` adds further `{argv, until}` conditions that the host checks on every poll so the job matches only when all hold, and `until_stopped: true` runs the job until the operator stops it, with no `count` or `for_ms`.
- `gateway(op="call", capability="report", args={action: "draft"|"offer", ...})` drafts a report about PanCode itself for the operator to review, or asks once whether to. It never sends one.

### One ignore policy for path walkers

`grep`, `find`, and their pure-Node fallbacks answer "which parts of the tree are visible" from one shared policy in [ignore-policy.ts](../../src/tools/ignore-policy.ts). Three layers apply: `.pancode`, `.fallow`, and `.git` are always excluded; `.gitignore` is honored natively by rg/fd; and one generated-dirs list (`node_modules`, `dist`, `build`, `coverage`, `.venv`, and similar) is force-excluded even when a project forgot to gitignore it. `include_ignored: true` lifts the gitignore and generated-dirs layers together. Fallbacks do not parse `.gitignore`; they disclose their generated-directory-only ignore behavior. The pancode-internal layer always stands, except that pointing a tool directly at one of those directories means the caller wants those paths.

## The observation envelope

The content-returning OBSERVE tools (`read`, `grep`, `find`, `ls`, `code_nav`, `context`, `pancode_docs`, `pancode_hub`, `data`, `store`) and gateway find listings close every result through one shared envelope in [observation.ts](../../src/tools/observation.ts). `credential_present` sits in the OBSERVE plane but returns a typed boolean and carries no envelope cap, and `evidence` returns bounded JSON under its own 16KB summary policy. The envelope owns four guarantees.

**One notice line, one format.** A truncated text result appends exactly one notice:

```text
[<tool>: <shown>/<total> <unit> shown (<shownSize> of <totalSize>) | full: <offloadPath> | next: <exact-call>]
```

Unknown segments are omitted. `<total>` renders as `N+` when the search was killed early at its limit, meaning matches beyond it exist but were never counted. `next` is always an exact continuation call fragment such as `limit=200` or `offset=451`, never prose. Untruncated results get no notice. Empty results are standardized: `grep` returns `No matches found`, `find` returns `No visible files found matching pattern`, `ls` returns `(empty directory)`, and the JSON-format tools return valid JSON with empty arrays and `next` populated.

**Offload on truncation.** When a byte cap cuts collected content, the tool spills its full rendering to the per-session scratch file (`<stateDir>/scratch/<sessionId>/<sha256 of the captured text>.txt`) and reports the path in the notice, so no collected match, path, or line is ever unrecoverable. Two deliberate exceptions exist: `read` never offloads because the source file is directly re-addressable via `next: offset=N`, and a bare item-limit truncation without a byte cut continues via `next` alone, since an offload would only duplicate the body.

**Always-valid JSON.** `code_nav` and the JSON scopes of `context` declare `format: "json"`. A JSON payload must parse or be replaced whole; it is never cut mid-document. An oversize payload is offloaded and the body is replaced by the parseable stub:

```json
{"error":"result exceeded <cap>","offloadPath":"...","next":"..."}
```

**One turn budget.** All envelope tools draw from a single per-turn pool keyed `sessionId:turnId` and configured by `safety.limits.observationBytesPerTurn`; a dispatched worker uses its own per-run pool (`run:<runId>`) first, derived from its usable window work share and floored at 1,024 bytes. At the default of 192 KiB the turn pool scales with the effective context window at 1.5 bytes per window token (and with a wide-parallel route's measured batch width), with 192 KiB as the floor and 1 MiB as the ceiling (`src/tools/observation.ts`); any other configured value disables automatic scaling, except that values below 1,024 bytes still grant at least one 1,024-byte slice (`MIN_BUDGET_SLICE_BYTES`) and PanCode warns. Each call reserves the minimum of its self cap and the remaining budget before doing the work. When fewer than 1,024 bytes remain, the pool short-circuits with an `[observation budget exhausted ...]` notice naming the tool, the subject, and the used/limit sizes, instead of paying for a search whose output could not be returned. In a pool that does not roll, parallel siblings in one model response share one batch increment: after three consecutive exhausted batches (or individual unbatched calls, reset on any granted slice) the next exhausted call fails as an error, and within a single batch a fifth sibling refusal fails as an error after four notices; a call whose cap was reduced by the pool appends a budget note telling the model to narrow its arguments or continue in a follow-up turn.

The last eighth of any pool of 8KB or more is kept for reads of workspace source and test files: 24KB of the 192KB floor, and worker run pools and template pools keep theirs too. A `read` draws on it when it asks for at most 16KB of a regular file whose real path lies inside the workspace, outside the excluded directories, and that the codewiki indexes as source or build configuration or that names a test ([read.ts](../../src/tools/read.ts) `isWorkspaceSourceFile`). Every other call sees the pool end that eighth early, a reservation that grows after the read's stat never draws on it, and the notices of such a call name the reserve (`; the last 24.0KB is kept for reads of workspace source and test files`).

Two kinds of turn roll the pool instead. In a headless run the spent pool refills at the run's next tool batch, and in a yolo turn that continues past its budgets a refused call rolls the turn at the batch boundary. There the refusal says `The turn continues automatically after this batch with a fresh budget: make this call again there`, and a refusal never escalates to an error. In a headless run the limited note and the JSON stub say the same and ask for narrower arguments in the next batch; a continued yolo turn keeps the follow-up wording on those.

Per-call self caps: `read` 50KB (`safety.limits.readBytesPerCall`), `grep` 16KB for `mode=content` and 8KB for `files`/`count`, `find` 8KB, `ls` 8KB, `code_nav` 16KB, `context` 50KB for skills/workspace, `pancode_docs`/`pancode_hub` 16KB, `data` 32KiB, `store` 32KiB, and gateway find 32KiB. The registry backstop cap for each envelope tool is its self cap plus 2KB slack, so a tool's own notice with its exact continuation call survives shaping instead of being cut again and replaced by a generic hint; the bootstrap policy assertion fails loudly if a cap ever drops below that.

Every envelope result carries `details.observation` (`{tool, unit, shownCount, totalCount, shownBytes, totalBytes, truncated, format, next?, offloadPath?, budget?}`) for the TUI ledger, session turns, and observers.

### Compact extension results and detail references

An api 2 runtime tool may return a `summary` beside its full result. When the session has a saved store, the model receives the summary plus `detail_ref: xd_<16 hex digits>` and the byte count, and the full result is stored under the session's `details/` directory ([tool-details.ts](../../src/domains/session/tool-details.ts)). `gateway(op="call", capability="detail", args={ref: ..., offset: ...})` returns the stored result in pages and names the next offset ([detail.ts](../../src/tools/detail.ts)). `detail` is its own read-class capability, separate from the `ledger` tool. A ref resolves through up to eight fork ancestors, so a fork reads the details its parent stored. Details survive compaction, resume and removal of the extension, and go when the session is deleted. Without a session store there is nowhere to keep a detail, so the model gets the full result and no reference.

A session registers `detail` behind the gateway, with no startup prompt entry, once an extension generation serves a runtime tool, or when a resumed session's store already holds details ([extension-runtime-tools.ts](../../src/tools/extension-runtime-tools.ts)), and keeps it across reloads so a reference an earlier generation produced stays readable. The gateway placement adds no schema or prompt bytes. These references are distinct from the observation offload pointers above.

## Description tiering

Tool descriptions are tiered by how much a wrong call costs. The hot tools the model calls constantly (`read`, `grep`, `find`, `dispatch`) embed their operational contract in the description: caps, modes, ignore semantics, and how truncated results continue. Every other tool carries a one-to-two-sentence statement of what it does, and deep usage guidance lives in the bundled docs corpus ([tool-usage.md](../guide/tool-usage.md)) rather than the prompt prefix, retrievable on demand through `gateway(op="call", capability="pancode_docs", args={query: ...})`. This keeps the serialized schema block small and byte-stable while still giving the model a path to depth when it needs one.

## Direct placement and the capability gateway

[tool-surface.ts](../../src/core/tool-surface.ts) owns placement independently of policy planes. A registered spec's explicit `placement` declaration wins. Otherwise a surface rule applies: `find`, `ls` and `count` are gateway-placed on any surface that admits `bash` (`SHELL_COVERED_TOOLS`), because bash already runs `find`, `ls` and `wc` as recognized commands on workspace paths and their schemas would cost every request; a surface without `bash` keeps them attached. Otherwise `TOOL_PLACEMENT` decides.

`TOOL_PLACEMENT` makes these builtins direct: `read`, `write`, `edit`, `bash`, `grep`, `find`, `ls`, `count`, `context`, `code_nav`, `self_compact`, `verify`, `run_script`, `gateway`, `dispatch`, `monitor`, `steer`, `tasks`, `ledger`, `terminal`, `limitation`, `finish`, `decide`, `consult`, `memory_note`, `ask_user`, and `page_operator`, each when its dependencies are bound. Gateway capabilities are `artifact`, `agents`, `web_read`, `web_fetch`, `browser`, `fleet_transfer`, `git`, `evidence`, `credential_present`, `pancode_docs`, `pancode_hub`, `data`, `store`, `memory_recall`, `detail`, `job`, `vision`, `configure_pancode`, `restart_session`, `report`, extension commands (`extension_<id>__<name>`), and trusted local MCP tools (`mcp_<id>__<tool>`).

The main session registry overrides that table: `registerAllTools` in [bootstrap.ts](../../src/tools/bootstrap.ts) applies `coordinatorToolPlacement(name, tui)` to every spec, so `COORDINATOR_DIRECT_TOOLS` carry an attached schema: `read`, `bash`, `edit`, `write`, `grep`, `code_nav`, `context`, `gateway`, `dispatch`, `monitor`, `steer`, `tasks`, `verify`, `ask_user`, `finish`, `page_operator` while a TUI attach host is open with ceiling `pair` or `approver`, `consult` when a `routes.decide` target is bound at startup, and `memory_note` when the session starts with memory on and `context.memory.surfaces.lessons: agent` or `side` (both defaults). On the terminal UI coordinator (`tui = true`), `TUI_COORDINATOR_DIRECT_TOOLS` (`terminal` and `decide`) are also attached directly so a lead can open peer tabs and record decisions without a gateway round-trip, while headless runs and ACP sessions keep both behind the gateway. `grep` and `code_nav` are attached so that finding code never goes through the shell, and `finish` registers only on this main registry. Everything else, `find`, `ls`, `count`, and `agents` included, is reached through the gateway. A promoted extension tool is the one addition: it is attached beside these. Workers keep the table placement plus the shell rule on their admitted surface. The permanent context schema retains workspace, settings, plan, review, keys, skills, recall, and budget (plus semantic when configured).

`gateway(op="find"|"describe"|"call"|"chain", capability?, query?, args?, steps?)` is read class and sequential. Its inner call runs through canonical registry admission with the capability's own class, skill restrictions, approvals, and cancellation. `op="chain"` runs up to 16 steps, each an inner call ordered by its `after` dependencies; `gateway`, `self_compact` and `finish` are never chain steps ([chain.ts](../../src/tools/gateway/chain.ts)). Nested accounting counts the model call once. `effectiveToolCall` restores capability identity for artifact folding, mutation observers, path indexing, exported evidence, and transcripts. Terminal artifact results, images, and details survive routing. Gateway placement changes schema attachment, not authority or evidence.

Native worker recipes continue to name capabilities such as `git`; `effectiveToolNames` adds `gateway` to the attached and attested direct projection while preserving the admitted capability allowlist for inner calls. Find and describe use that allowlist too. Native worker recipes can name exact `mcp_<id>__<tool>` capabilities. [worker-mcp.ts](../../src/domains/dispatch/worker-mcp.ts) resolves trusted declarations and action classes without launching servers, binds their digests into the worker permit, and refuses drift before worker calls. [worker-runtime.ts](../../src/engine/worker-runtime.ts) creates a worker-local MCP source lazily for that attested allowlist. A read-only worker requires a read class established by PanCode or the operator; a server's own `readOnlyHint` cannot grant it.

## Context protection

PanCode uses two context-protection mechanisms.

1. Tool results are capped at the source and again at the registry boundary. The effective registry cap is the smaller of the tool's own policy and `context.toolResultMaxBytes` (default 65,536, minimum 4,096). Strict final fitting of model-visible UTF-8 bytes, including headers, notices and framing, applies to scoped Bash and MCP results (as well as collected background shells and single `gateway(op="call")` invocations carrying them); other tools may still append a truncation notice past their cap. A tool with no policy uses that 65,536-byte default. OBSERVE tools use the envelope caps above. Exact mutation tools (`write`, `edit`, `artifact`) use 8KB, as do `tasks`, `terminal`, `agents`, `consult` and `configure_pancode`; `steer`, `credential_present`, `limitation`, `decide`, `memory_note`, `fleet_transfer` and `report` use 4KB; `self_compact` and `restart_session` use 2KB; `count`, `finish` and `page_operator` use 1KB; `ledger` and `browser` use 16KB; `run_script`, `vision` and `memory_recall` use 32KB; and `ask_user` has a 20KB policy. Summary-kind tools (`git`, `verify`, `job`, `evidence`) use 16KB at the registry boundary, while batch summary tools (`dispatch` and `monitor`) use a 26,048-byte policy (24,000-byte batch fit plus 2,048 bytes of observation policy slack), except that completed background shell results collected through `monitor(mode="collect")` carry a trusted shell projection bound from the collecting invocation's `context.toolResultMaxBytes` (header included) rather than monitor's 26,048-byte batch policy. `gateway` keeps its 600,000-byte policy on ordinary wrapper operations (`find`, `describe`, refusals, `chain` aggregates and other capabilities), while a single admitted `gateway(op="call")` for an opted-in Bash, MCP or collected-shell child carries that child's resolved sizing policy through delivery so the outer wrapper neither re-cuts a higher opted-in bound nor widens a tighter child bound. `web_read` and `web_fetch` are bounded at 16KB after shaping and may read more before it: `max_bytes` defaults to 600,000 bytes and is hard-capped at 5,000,000 bytes. MCP capability results (tool calls, resource listings and resource reads) are bounded in model context by `context.toolResultMaxBytes` (with source block rendering bounded at 1 MiB in `src/domains/mcp/tool-results.ts`), offloading larger retained text to disk artifacts with preview and reference; results carrying images also share the turn's observation pool reservation across text, notices and base64 bytes, and binary blocks offload whole up to 10 MiB of base64. Bash follows `context.toolResultMaxBytes` (up to its 16 MiB capture hard cap) for model context in both foreground and collected background runs, and adds a per-call `output_policy` that selects what returns to model context while the operator display stays a folded, tail-biased 16 KiB. The default `bounded` policy keeps the head and the tail of the output within `context.toolResultMaxBytes`, header and notices included; the dispositions and limits are in [bash](../guide/tool-usage.md#bash-run-a-shell-command). When a command runs, the result's `facts=` metadata projects its settled confinement (`confinement`: `"sandboxed: <backend>"`, `"unconfined"`, or `"host"`) from `details.sandbox` ([result-disposition.ts](../../src/tools/result-disposition.ts)). Over-cap results are shown briefly and, when possible, saved under `<stateDir>/scratch/<sessionId>/<sha256 of the captured text>.txt` with an `offloadPath` detail and a fixed 10 MiB per-file scratch cap (16 MiB for bash) with 14-day cleanup, independent of prompt size.
2. Auto-compaction uses one pressure threshold. The default threshold is 0.8. When pressure crosses the threshold, PanCode first applies a non-destructive working-set eviction and records the evicted items in the session ledger. If pressure remains above the threshold, it runs the LLM summary compaction path and replays from the compacted session view.

Manual `/context compact`, `PANCODE_FORCE_COMPACT=1`, and overflow recovery force the LLM summary path directly.

Compaction changes projected model replay while retaining the raw ledger, so the next turn on a local single-slot backend is expected to lose prefix-cache alignment. PanCode records `expectedColdReasons` and shows one dim notice for that turn.

## Inspecting a session

Timing and cache behavior are persisted per API call, so a finished session can be inspected from its stored artifacts alone. Each assistant entry in the session ledger (`current.jsonl`, under the directory reported by `pancode paths`) carries `timing { ttftMs, apiMs }` and `promptCache { input, cacheRead, cacheWrite, backendVerdict }`, and the run's first persisted call also carries `expectedColdReasons`. Cache verdicts are `hot`, `partial`, `cold`, or `small`.

Native session timing uses a monotonic clock from each stream invocation, before the provider's response-header wait, to its first observed output (`ttftMs`) and completion (`apiMs`). A tool-loop continuation starts a new clock; no output leaves TTFT null, and a genuine rounded zero remains zero. Recorded values are never rewritten, so a journal record may omit the pre-header wait. A reader that times calls from the event stream instead starts at the provider's `message_start` event, which can arrive after headers, so such spans are not complete request latency and must not be compared with these durable records.

For aggregate cost and token facts across sessions, use `pancode usage report --days <n>`. Inside the TUI, `/usage` shows session totals and `/context` opens the context-window ledger overlay.

## Self-documentation retrieval

`gateway(op="call", capability="pancode_docs", args={query: ...})` retrieves PanCode’s bundled Markdown reference for agents. Human readers can open the installed `docs/` files in an editor or read public user guides at <https://pancode.dev/docs.html>. The installed product corpus is declared in `docs/corpus.json`: `docs/README.md`, `docs/guide/` and `docs/architecture/`, with the package root's `README.md` and `CHANGELOG.md` when present. A project's `PANCODE.md` is workspace handbook context, not part of the corpus. The [docs-engine.ts](../../src/tools/context/docs-engine.ts) walker scans Markdown under `docs/` in both source checkouts and installed packages. It is deterministic and offline: no embeddings service, network call, or filesystem write is needed.

The search index splits Markdown into heading-delimited sections, records heading breadcrumbs and line ranges, and ranks results with light stemming, controlled PanCode vocabulary aliases, phrase boosts, and BM25-style body scoring. `limit` defaults to 5 sections and caps at 12. A hit carries a ready-to-use `read` call for exactly its cited section, and the result carries retrieval guidance such as `operating.support-guidance`. The field list is in [pancode_docs](../guide/tool-usage.md#pancodedocs-retrieve-bundled-documentation-through-the-gateway). Even an empty result is valid JSON with empty arrays and a populated `next` continuation. Narrow a search with more specific query terms; there is no per-file filter.

A `read` of a bundled `docs/*.md` file with no `offset`, `limit` or `tail` returns an 80-line head plus a section index of start and end lines, so a narrow question reads one section instead of a whole guide. An explicit `offset=1` without `limit` reads the file within the ordinary per-call caps.

## Edit matching safety

Files over 1 MiB use exact matching only. Mixed or bare-CR endings, NUL bytes, and invalid UTF-8 are refused. Publication is atomic through the shared real-target publisher; file identities do not lock external writers. Diffs are skipped when either version exceeds 1 MiB.

The `edit` tool first attempts exact matching. If the model's old text differs
only by normalized quote, dash, whitespace, or indentation details, PanCode maps
the normalized match back to the original line span and splices only the
intended replacement. Unchanged spans keep their original bytes, including
smart punctuation and CRLF line endings. Ambiguous duplicate matches,
overlapping hunks, empty changes, and no-op edits are rejected instead of
guessing.

## Execution-environment awareness

The main session workspace fragment includes the current OS account and machine
hostname alongside the workspace root. These values come from the same local
identity detector used for run records, are quoted as data, and are captured in
the session prompt snapshot. They identify the process environment, not a verified
person or the remote inference server. They are sent to the selected model as
prompt context; configure does not persist a new personal profile or machine field.
A new session on another machine captures that machine’s identity.

When the working directory or its project root is a Python project, the same
fragment, and a worker's `# Workspace` message ahead of its top-level listing,
carries one line naming how to run Python there ([project-python.ts](../../src/core/project-python.ts)):
`uv run python ...` and `uv run <tool>` when `pyproject.toml` and `uv.lock` are
present, else the project's `.venv` interpreter (`.venv/bin/python`, or
`.venv\Scripts\python.exe` on Windows) as a path relative to the working
directory. The working directory is checked first, then the project root, so a
session started in a subfolder finds the project's environment. Bare `python3` and `pip install`
miss the project's packages, so the model is told before it reaches for them.
Neither case adds a line to a directory without a project environment.
