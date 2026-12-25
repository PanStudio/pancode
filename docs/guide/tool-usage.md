# Tool Usage Reference

Operational reference for agents and operators. Sections summarize each tool's arguments, boundaries, outputs, and core workflow; schemas and implementation live in `src/tools/` and linked source files. Retrieve a section through `gateway(op="call", capability="pancode_docs", args={query: ...})`.

## Quick start

You never call these tools yourself. Ask in plain words, and the agent picks
the tool:

- A main session starts with `read`, `bash`, `edit`, `write`, `grep`,
  `code_nav`, `context`, `gateway`, `verify`, `ask_user`, `finish`, `tasks`,
  `dispatch`, `monitor` and `steer` attached (when dispatch is wired), plus
  `terminal` and `decide` in an interactive terminal session, `page_operator`
  while `/attach` admits `approver` or `pair`, `consult` when `routes.decide`
  is bound at startup, and `memory_note` when the session starts with
  `context.memory.surfaces.lessons` set to `agent` or `side` (the default).
  Everything else is one `gateway` call away.
- To limit what the agent may use, start it with
  `pancode --allow-tools read,grep,find,ls`; `--delegate-tools` limits its
  workers. See
  [Operator tool allowlists](commands-and-modes.md#operator-tool-allowlists-in-interactive-sessions).
- A cut result ends with one notice that says how much was shown and how to
  read the next part.
- `/views` browses what the tools produced: the transcript, tool output, finished
  runs and evidence. A cut result stays readable there in full.
- What a call may do without asking is in
  [Sandbox and safety](sandbox-and-safety.md).

## The tool surface at a glance

| Purpose | Tools |
| --- | --- |
| Read and search the workspace | [`read`](#read-page-through-a-file-with-offset-limit-and-tail), [`grep`](#grep-search-file-contents-with-ripgrep), [`find`](#find-locate-files-and-directories-by-glob-pattern), [`ls`](#ls-list-one-directory), [`count`](#count-words-lines-and-bytes-of-one-file), [`code_nav`](#codenav-navigate-the-codemap) |
| Change the workspace | [`edit`](#edit-exact-text-replacements-in-one-file), [`write`](#write-create-or-overwrite-a-whole-file), [`bash`](#bash-run-a-shell-command), [`run_script`](#runscript-stream-a-scientific-processing-step-to-disk), [`store`](#store-keep-results-and-datasets-outside-the-working-tree) |
| Prove something works | [`verify`](#verify-run-declared-verification-checks), [`evidence`](#evidence-inspect-canonical-evidence-and-trust-status), [`limitation`](#limitation-record-what-a-turn-could-not-verify), [`finish`](#finish-declare-how-the-turn-ended) |
| Delegate and supervise work | [`dispatch`](#dispatch-run-bounded-tasks-on-fleet-agents), [`monitor`](#monitor-inspect-dispatched-runs), [`steer`](#steer-guide-cancel-or-approve-a-running-worker), [`ledger`](#ledger-coordinate-peer-workers-through-typed-entries), [`agents`](#agents-one-hop-cross-session-agent-mail), [`terminal`](#terminal-manage-window-tabs-and-panes-by-name) |
| Track and record decisions | [`tasks`](#tasks-the-session-task-board), [`decide`](#decide-record-a-design-decision), [`artifact`](#artifact-plans-reviews-and-reports), [`memory_note`](#memorynote-keep-a-note-for-later-sessions) |
| Look things up | [`gateway`](#gateway-discover-and-call-secondary-capabilities), [`pancode_docs`](#pancodedocs-retrieve-bundled-documentation-through-the-gateway), [`pancode_hub`](#pancodehub-inspect-the-component-catalog-through-the-gateway), [`context`](#context-workspace-skill-activation-and-recall), [`git`](#git-typed-inspection-staging-and-commits), [`data`](#data-inspect-structured-files-through-the-gateway) |
| Reach outside the machine | [`web_read` and `web_fetch`](#webread-and-webfetch-read-web-pages-or-make-full-http-requests), [`credential_present`](#credentialpresent-check-environment-or-file-for-a-credential-key), [`fleet_transfer`](#fleettransfer-copy-files-between-fleet-hosts) |
| Talk to the operator | [`ask_user`](#askuser-host-owned-operator-interviews), [`page_operator`](#pageoperator-push-a-short-alert-to-attached-operators), [`report`](#report-draft-a-pancode-report-for-the-operator) |
| Configure and manage the session | [`configure_pancode`](#configurepancode-propose-pancode-settings-and-connections-with-an-approved-diff), [`restart_session`](#restartsession-restart-onto-a-rebuilt-pancode-checkout), [`self_compact`](#selfcompact-save-a-handoff-note-and-compact-context), [`vision`](#vision-ask-the-configured-vision-model-about-an-image), [`consult`](#consult-ask-a-fast-decision-model) |

Cross-cutting behavior that applies to every tool is in
[Observation envelope](#observation-envelope-truncation-notices-offload-next-hints-and-the-turn-budget),
[Search scope](#search-scope-read-ls-grep-and-find-outside-the-workspace) and
[Placement, plane and policy per tool](#placement-plane-and-policy-per-tool).

Tool registration and argument normalization are owned by [agent-tools.ts](../../src/tools/agent-tools.ts) and each tool's `ToolSpec`.

## gateway: discover and call secondary capabilities

Main PanCode sessions attach a compact coordinator surface: `read`, `bash`, `edit`,
`write`, `grep`, `code_nav`, `context`, `gateway`, `verify`, `ask_user`, `finish`
and `tasks`, plus `dispatch`, `monitor` and `steer` when delegation is wired,
`terminal` and `decide` in an interactive terminal session, `page_operator`
while an attach host admits `approver` or `pair`, `consult` when `routes.decide`
is bound at startup, and `memory_note` when the session starts with
`context.memory.surfaces.lessons` set to `agent` or `side`. The gateway supplies every other capability on demand. Workers keep their admitted recipe surfaces, including direct
execution and observation tools. Ordinary dispatch has a compact attached
schema; `gateway(op="describe", capability="dispatch")` returns the full
canonical schema in `parameters`, including the top-level fields the compact
attached schema omits, such as `candidates`, `judge`, `members` and `review`,
with an authority note confirming that every listed field is a top-level
argument of the direct dispatch call.
The attached schema accepts `tasks` arrays with
string assignments, task objects, or both; canonical validation still checks every
call. PanCode handles trivial local changes directly when delegation adds no value and
delegates substantial work or explicit delegation requests.

One gateway provides `find`, `describe`, `call`, and `chain`. Source: [index.ts](../../src/tools/gateway/index.ts).

| Argument | Contract |
| --- | --- |
| `op` | Required: `find`, `describe`, `call`, or `chain`. |
| `query` | Optional task vocabulary or exact capability name for find; matches rank by relevance. |
| `limit`, `offset` | Find pages: default 12 entries, maximum 300; follow `nextOffset`. |
| `capability` | Required for describe/call; capability name. |
| `args` | Validated inner-tool arguments for call. |
| `server` | Find one MCP server. |
| `refresh` | Find only; explicitly connect and refresh the named server. |
| `steps` | Chain: 1–16 operations, each with `capability`, `args` (an object or a JSON-object string), and optional `id` and `after:[ids]`. Ids must be unique. Only a step that another step names in `after` or a `$from` reference needs an `id`; every other step may omit it and gets a positional id, `s1`, `s2`, ... by its place in the list, or `s<n>_2` when an explicit id or a reference already uses `s<n>`. A positional id cannot be referenced: an `after` or `$from` naming an id no step declares is refused as `steps[i] depends on unknown step id "<id>"`. A shape error names the field as `steps[i].<field>`. |

`find` returns bounded pages within 32 KiB, including required argument names and bounded validated argument examples for registered capabilities. A first-page `find` whose query names a gateway capability exactly also returns, as `described`, what `describe` would answer, so the call needs no describe round trip; a recorded MCP catalog entry is described from the catalog without launching its server. Startup capability guidance also includes a bounded argument cue and example. `describe` returns schema, usage, and
authority notes; `call` validates against the live schema and runs under the
capability's own authority. When a rejection names unknown fields that sit beside an
object argument, it reads the capability's schema: a field the nested schema declares
is named as belonging inside that object, and any other such field gets the advice to
move it there if it belongs inside. That line comes before the echoed arguments. Direct tools are called directly, or included as
steps in a chain. Describing `gateway` returns composition syntax; describing
`dispatch` returns its full schema even though it is attached.

| Placement | Tools |
| --- | --- |
| Direct in main sessions | read, bash, edit, write, grep, code_nav, context, gateway, verify, ask_user, finish, tasks; dispatch, monitor and steer when wired; terminal and decide in an interactive terminal session; page_operator while `/attach` admits `approver` or `pair`; consult when `routes.decide` is bound; memory_note when the session starts with `context.memory.surfaces.lessons` set to `agent` or `side` |
| Gateway in main sessions | Every other wired builtin, including find, ls, count, run_script, ledger, agents, limitation, self_compact, and (in headless/ACP) terminal and decide |
| Direct in workers | The builtins that `TOOL_PLACEMENT` marks direct and the recipe admits. `find`, `ls` and `count` move behind the gateway when the worker's surface admits `bash`. See its discovered tools rather than assuming the main surface |
| Gateway when trusted/installed | `extension_<id>__<name>`, `mcp_<id>__<tool>`, and `mcp_<id>__:list_resources` and `mcp_<id>__:read_resource` for a server that declares resources. An extension tool its manifest lists in `runtime.promote` is attached directly instead, and the gateway refuses that name |

`find`, `ls` and `count` sit behind the gateway on any surface that admits `bash`, because bash already runs `find`, `ls` and `wc` as recognized commands on workspace paths (`SHELL_COVERED_TOOLS` in [tool-surface.ts](../../src/core/tool-surface.ts)). A surface without `bash` keeps them attached, and an explicit placement on a registered spec wins over that rule.

Capabilities that the gateway directory implements itself, and the other gateway-placed builtins:

| Capability | Arguments | Reference |
| --- | --- | --- |
| `pancode_docs` | `query` (omit to list the corpus), `limit` | [pancode_docs](#pancodedocs-retrieve-bundled-documentation-through-the-gateway) |
| `pancode_hub` | `query`, `kind`, `ref`, `limit`, `offset` | [pancode_hub](#pancodehub-inspect-the-component-catalog-through-the-gateway) |
| `data` | `op` is `inspect`, `select`, `validate` or `stats`, plus format, window, table query (`where`, `group_by`, `aggregates`, `order_by`, `date_format`, `table`) and hyperslab arguments | [data](#data-inspect-structured-files-through-the-gateway) |
| `store` | `op` is `tags`, `create`, `list`, `stat`, `get`, `put`, `note` or `remove`, with `tag`, `blob` (or `ref: "<tag>:<blob>"`), `path`, `pattern`, `offset`, `limit`, `description`, `class`, `note` and `derived_from` | [store](#store-keep-results-and-datasets-outside-the-working-tree) |
| `browser` | `op` is `open`, `attach`, `run`, `look`, `serve` or `close`, with `url`, `endpoint`, `page`, `viewport`, `allow_hosts`, `script`, `file`, `timeout_ms`, `target`, `snapshot`, `screenshot`, `full_page`, `command`, `ready`, `cwd`, `stop` and `hermetic` | [browser](#browser-drive-a-headless-browser-session) |
| `fleet_transfer` | `from` and `to`, each `<host>:<path>` | [fleet_transfer](#fleettransfer-copy-files-between-fleet-hosts) |
| `artifact`, `web_read`, `web_fetch`, `git`, `evidence`, `credential_present`, `vision`, `configure_pancode`, `report`, `job`, `memory_recall`, `agents` | Each tool's own schema | The tool's own section |
| `detail` | `ref`, optional `offset` | [Reading a stored detail](#reading-a-stored-detail) |
| `extension_<id>__<name>` | The tool's schema, from an extension command tool or an api 2 runtime tool | [Extensions](harness-extensions.md) |
| `mcp_<id>__<tool>` | The MCP server tool's schema | The MCP paragraphs below |
| `mcp_<id>__:list_resources`, `mcp_<id>__:read_resource` | `query` (optional filter); `uri` | [MCP resources and prompts](#mcp-resources-and-prompts) |

Gateway adds no authority: inner safety, skills, approvals, action class,
cancellation, shaping, and evidence still apply. An ordinary gateway call counts
once; a chain counts its wrapper and each child attempt against the call budget.
`details.capability` identifies an ordinary call's inner tool. See
[tool-surface.ts](../../src/core/tool-surface.ts) for placement. Workers need an admitted
gateway and an allowed capability. A worker reaches only the exact
`mcp_<id>__<tool>` capabilities its recipe names, each owned by an
operator-trusted server; admission resolves them before launch, and the worker
starts a server only while its declaration digest still matches.

Chains form a dependency graph. Inside arguments,
`{"$from":"inspect","path":["json","value"]}` selects a previous step's
decoded JSON value and adds a dependency. `output` selects text; `details`
selects result metadata. References select data without evaluating code.
Independent read-class tools declaring parallel execution run up to four at
once; context, mutations, commands, unknown MCP operations, and tools with
dynamic safety projections serialize. All children pass ordinary admission.

Results are plain text: a `Chain <status>` line (`complete`, `paused`, or
`failed`) with settled and pending step ids, the boundary that stopped
scheduling, then each settled step's raw output under
`### step <id> (<capability>): <kind>`. Failure, cancellation, a loaded skill, an interview, or a terminal
result stops scheduling new work. In-flight reads finish. Do not repeat completed
writes when continuing. Skill instructions and operator answers return to the
model before dependent work. If a read reveals an unforeseen interview need,
PanCode first reasons from the evidence and formulates the interview; the chain
executor does not invent questions. `self_compact` is a standalone gateway call,
never a chain step or a sibling in a tool batch, and `finish` is never a chain step.

`details.chainResults` lists each settled step with its executed `args`, its
result and its own admission verdict. A step whose `$from` reference cannot be
resolved settles as a failure that never ran: its entry carries `bindingError`
and the unresolved `requestedArgs` instead of `args`, so receipts, run effects
and ledger expansion count nothing for it, while displays still show it as a
failed step. Every settled step is judged as the capability it ran: its reads
and grep lines ground a worker's citations, its writes and checks count as run
effects, and a step the tool-call cap refused ends a worker run as cap-exhausted,
exactly as the direct call would. A step whose output the chain cut to its share
of the aggregate grounds only the lines the model saw. The loop guard likewise
judges each step as its capability; the chain wrapper's own completion never
resets a step's stagnation or repeat history.

Use dispatch `tasks` with `mode="parallel"` or `mode="pipeline"` for agent
composition. Load each skill at its workflow step through the context capability,
then apply its instructions and restrictions. The shared composition principle
is dependency order, with a reasoning boundary wherever the next action requires
new interpretation.

MCP metadata is read from a recorded catalog; `find`/`describe` do not launch a server. Only `call` or `find(server=..., refresh=true)` connects, and refresh requires one named server; refresh/server filters are refused on restricted tool surfaces. A normal named-server find filters cached metadata. Untrusted project servers are not launched; trust with `pancode mcp trust <id>` or `/mcp trust <id>`. Trust is re-read each session and is never inferred from a catalog.

| Catalog state | Meaning |
| --- | --- |
| `live` | Listed by this session's connection; status connected. |
| `cached` | Recorded metadata; status trusted, no process running. |
| `missing` | No usable catalog; nothing launched; result gives a remedy. |

Stale/failed/untrusted servers expose no catalog. Calls validate against the live schema, so stale tools fail. Catalogs are project/declaration scoped snapshots; listings capped at 500 tools or 100 pages remain marked incomplete. A catalog is used for 24 hours. A `2026-07-28` server's smallest `ttlMs` across its discover result and `tools/list` pages, where an absent `ttlMs` counts as 0, marks the catalog stale once it passes: find, describe and `pancode mcp list` still show its tools, labelled `catalogStale` with the refresh command, and the server's next connection lists them again. A server's `instructions` (at most 2 KiB) are recorded with its catalog and shown, labelled as the server's own words, in a find naming that server, in describe of its capabilities, and in `pancode mcp test` and `pancode mcp list`; they never enter the system prompt. During a session a `tools/list_changed` notification marks the server's tools stale and the next discovery or call lists them again. For IDs containing `__`, the longest declared server prefix owns the capability name; ambiguous shorter-server tools are unregistrable.

MCP results require a content array and optional boolean `isError`; `structuredContent` may be any JSON value. When the tool's listing declared an `outputSchema`, the structured result is checked against it, and a result that does not match is withheld and reported as an error naming where it differs; a schema that references anything outside itself is not fetched, and that result is reported as uncheckable. Source block rendering is bounded at 1 MiB (`DEFAULT_RESULT_TEXT_BYTES`) with an in-band truncation marker, and what reaches the model, including notices, framing and single `gateway(op="call")` wrapping, is bounded by `context.toolResultMaxBytes` (default 65,536 bytes, minimum 4,096); results that include images also share the turn's observation pool reservation (`min(context.toolResultMaxBytes, reservation)` across text, notices and base64 image bytes). When oversize retained text is truncated, the omitted bytes are saved to a scratch file when possible with a preview and retrieval pointer; bytes omitted by the 1 MiB renderer are not retained in that file. Audio blocks and embedded binary resources up to 10 MiB of base64 are written whole to the offload directory, and larger ones are described by type and size without writing their bytes. Empty content with structured data renders bounded JSON. A call reports its server's `notifications/progress` on the operator's card while it runs, at most four times a second; the call's timeout still bounds it. Numeric source tokens are retained in evidence; values not representable by JavaScript numbers use `{"$literal":"<source token>"}` in JSON-safe structured content.

An MCP server may ask the operator for input during a call ([elicitation.ts](../../src/domains/mcp/elicitation.ts)). PanCode declares `elicitation` (`form` and `url`) only where a person answers: the attended TUI, and an ACP client that opted in with `pancode/elicitation`. `pancode run`, dispatched workers, `pancode mcp` and ACP clients without the opt-in declare nothing, so a server must not ask them. A `2026-07-28` server asks through `input_required`: each `elicitation/create` entry is put to the operator and the call is retried with `inputResponses` under the same keys and the `requestState` echoed unchanged, at most 8 rounds; the time the operator spends answering does not count against the call's timeout, and an ACP client's prompt ends at the window it negotiated (else the approval window), as an unanswered cancel. A task in `input_required` is answered with `tasks/update`, each request key once. An entry for any other method, such as `sampling/createMessage`, fails the call with a protocol error naming the server. A `2025-11-25` server's `elicitation/create` request gets the same prompt, an undeclared mode gets `-32602`, and a `-32042` URL-required error shows each link and retries the call once after Retry or the server's `notifications/elicitation/complete`; a second `-32042` is the tool error. A form names the server and its message, prefills defaults, and offers a review of every value before Accept, Decline or Cancel; values are checked against the server's schema before they are sent. A form that is not the flat shape MCP allows, or whose field names a password, token or key, is declined without asking, and the reason is sent to the server and given to the model. A link shows its full URL, its registrable domain, and a warning when the host is punycode, mixes scripts or is plain http on this machine; nothing opens before the operator consents, and the system browser opens it. After consent a call that waits shows Retry and Cancel until the operator finishes in the browser; the same link asked again in that call goes straight to that card. A declined or cancelled request is sent to the server, and the model's result starts with a line saying the operator declined or cancelled it. The result's details record the server, tool, mode and action of each request, never the values.

A failed call names its cause and the next step, in the model's tool result and on the operator's card ([mcp-capabilities.ts](../../src/tools/gateway/mcp-capabilities.ts)). A JSON-RPC error answer keeps its code and carries the server's own explanation (`data.detail` or a string `data`, redacted and clipped to 2 KiB); invalid params asks for corrected arguments; method not found, not found (`-32002`) and an invalid-params answer naming an unknown tool point to `gateway(op="find", server="<id>", refresh=true)`; a missing required client capability (`-32021`) names the capabilities the server asked for and says PanCode does not offer them; and any other refusal says the same call gets the same answer. A `2026-07-28` server that answers any request with an unsupported protocol version (`-32022`) is closed, and its next start negotiates the revision again. A server that exits mid-call reports its exit code or signal and its last stderr lines, and the next call starts it again. A timeout names the server's `timeoutMs` setting when the operator can raise it, and a protocol break says to report it rather than retry. A call to a server that is not connected names its failure and `pancode mcp test <id>`, which starts the server outside the session to show why it fails. A remote server that needs a sign-in, or whose sign-in can no longer be refreshed, is marked `needs-auth`, and the call names `pancode mcp login <id>`. A session, a headless run or a worker never starts a sign-in itself. A call refused for `insufficient_scope` names the scopes the server asked for, which the next sign-in requests ([OAuth sign-in](configuration-reference.md#sign-in-to-a-remote-mcp-server-with-oauth)).

#### MCP file arguments (experimental)

A `2026-07-28` server that offers the experimental MCP files extension (`io.modelcontextprotocol/files`) can take files from a call and return files with its result ([files.ts](../../src/domains/mcp/files.ts), [mcp-files.ts](../../src/tools/gateway/mcp-files.ts)). A tool argument whose schema is an object marked `x-mcp-file`, or an array of them, is shown to the model as a file path: a host path resolved against the session cwd, or `store:<tag>:<blob>`. A tool whose file arguments PanCode cannot fill is still listed, and its description says why PanCode sends it no files. A server that does not offer the extension is called exactly as before.

Sending a file is outward exposure. Each path, and the file it resolves to, is judged as a `read` of that path, so secret and zero-access paths are refused in every mode and a worker reads only inside its read scope. A call that names a file is judged at least `execute` even when its tool is classed `read`, the approval card adds one line per file, `sends <path> (<size>) to mcp server <id> and storage it names`, and each file's labels join the flow check against the server's destination. A file must be a regular file within its argument's `maxSize` and `accept`, at most 10 files and 100 MiB per call.

Files go inline while the call's total stays within the server's `maxInlineBytes`; the rest are sent without their bytes. When the server answers `upload_required`, PanCode uploads them to the targets it names and sends the call again once with its `requestState`. A `path` target resolves under the server's own address. A `url` target must be https on a public address, or an origin listed in the server's `fileTargets` ([configuration](configuration-reference.md#add-an-mcp-server)); an unlisted target is refused while an HTTP(S) proxy is set, and each target's origin is its own destination for the flow check. Every target is checked before any byte moves, and one refused target fails the call as not run. A redirect, `401` or `403` fails the transfer, and nothing is sent again except a `PUT` after a network error or a `5xx`, twice at most. The server's credential, its sign-in or its `headers` Authorization, goes only to targets on the server's own origin. Out-of-band uploads and downloads need the server's network grant in a fleet worker; without it a worker sends inline files only.

A result whose `_meta` offers files has each one fetched, checked against its size and digest, and saved with a random prefix and mode `0600` in `mcp-files/` of the session's scratch directory under the state directory: at most 10 files, 256 MiB and about five minutes per result. The result names each saved path and labels its content the server's. A file that fails a check is removed and listed as not downloaded. Target URLs, headers, form fields and `requestState` never reach the model, the transcript or the logs; an error names at most the storage origin. The extension has been exercised against a local server only.

#### MCP resources and prompts

A trusted server that declares the `resources` capability gets two gateway capabilities, both class `read`: `mcp_<id>__:list_resources` lists its resources and resource templates (uri, name, mime type, size; MCP Apps `ui://` views are left out; at most 500 entries, marked incomplete beyond that), with an optional `query` that filters by uri, name or title, and `mcp_<id>__:read_resource` reads one by `uri`. The `:` keeps the two names apart from every tool a server can list. Each is called like any MCP capability, `gateway(op="call", capability="mcp_<id>__:read_resource", args={"uri": "..."})`, and needs the server trusted and its tool surface approved; a worker uses them only when its recipe names them. A read that a read-only turn makes never starts an execute-class server. Large text is offloaded with a preview, binary contents with their mime type and size, and images are attached. A resource the server does not have (`-32602` or `-32002`) names the uri and the list capability. A tool result's `resource_link` block is shown with its uri and the read capability that follows it, or with why the server cannot be read.

Resources are also operator syntax. `@<id>:<uri>` in the composer, ACP and `pancode run` reads the resource and puts its text in the turn inside `<mcp_resource server="<id>" uri="<uri>">`, bounded at 64 KiB per resource and 8 mentions per message; an image under 4.5 MiB is attached. A read that fails is noted by uri in the turn, never dropped. In the composer `@<id>:` completes the server's resources and templates, and a template's `{variables}` complete through the server's `completion/complete` when it declares completions.

A server that declares `prompts` gets one slash command per prompt, `/<id>:<prompt> [args]`. The list comes from the recorded catalog, so the command is offered before the server runs; invoking it starts the server. Arguments are `name=value` or positional, and a prompt with one argument takes the whole rest of the line. The server's messages become one operator turn inside `<mcp_prompt server="<id>" name="<prompt>">` (256 KiB at most), with a transcript note naming the prompt; assistant messages are marked `[assistant]`. A prompt the server refuses or cannot give is reported and nothing is sent. A prompt template with the same name wins. Server text is never read for `@` mentions or slash commands, and names and descriptions shown in menus are single lines with framing neutralized. A recorded prompt list older than the server's `ttlMs` is still offered and labelled stale. While a server is connected its `notifications/resources/list_changed` and `notifications/prompts/list_changed` mark the lists for relisting; PanCode does not subscribe to single resources. `pancode mcp list` and `/mcp` show each server's recorded resource, template and prompt counts, and `pancode mcp test <id>` lists them live.

```text
gateway(op="find", query="data")
gateway(op="describe", capability="data")
gateway(op="call", capability="data", args={op: "inspect", path: "results.csv"})
gateway(op="find", server="analysis", refresh=true)
```

## Placement, plane and policy per tool

Every name in `ToolNames` ([tool-names.ts](../../src/core/tool-names.ts)) has one row. The placement columns come from `TOOL_PLACEMENT` and `COORDINATOR_DIRECT_TOOLS` in [tool-surface.ts](../../src/core/tool-surface.ts), and the last three from `TOOL_PLANES` in [policy.ts](../../src/tools/policy.ts). The first placement column applies to workers and any registry that does not apply the coordinator surface. The main-session column applies to the interactive, ACP, GUI and headless main registry. A tool registers only when its dependencies are wired; the conditions are in [Prompt Envelope and Tools](../architecture/prompt-envelope-and-tools.md).

| Tool | Table placement | Main session | Plane | Action class | Mode |
| --- | --- | --- | --- | --- | --- |
| `read` | direct | direct | observe | read | parallel |
| `evidence` | gateway | gateway | observe | read | sequential |
| `detail` | gateway (main session only) | gateway | observe | read | parallel |
| `grep` | direct | direct | observe | read | parallel |
| `find` | direct, or gateway with `bash` | gateway | observe | read | parallel |
| `ls` | direct, or gateway with `bash` | gateway | observe | read | parallel |
| `count` | direct, or gateway with `bash` | gateway | observe | read | parallel |
| `code_nav` | direct | direct | observe | read | parallel |
| `self_compact` | direct | gateway | orchestrate | read | sequential |
| `context` | direct | direct | observe | read | parallel |
| `credential_present` | gateway | gateway | observe | read | parallel |
| `pancode_docs` | gateway | gateway | observe | read | parallel |
| `pancode_hub` | gateway | gateway | observe | read | parallel |
| `data` | gateway | gateway | observe | read | parallel |
| `store` | gateway | gateway | observe | read; admission judges each op | sequential |
| `memory_recall` | gateway | gateway | observe | read | parallel |
| `scratchpad` | gateway (main session only) | gateway | observe | read (`set`/`retire` are write) | sequential |
| `write` | direct | direct | mutate | write | sequential |
| `edit` | direct | direct | mutate | write | sequential |
| `bash` | direct | direct | execute | execute | sequential |
| `git` | gateway | gateway | execute | read; `add` and `commit` are judged as bash | sequential |
| `verify` | direct | direct | execute | execute | sequential |
| `run_script` | direct | gateway | execute | execute | sequential |
| `browser` | gateway (main session only) | gateway | execute | execute; judged as the driver command, or as the dev server command for `serve` | sequential |
| `fleet_transfer` | gateway (main session only) | not registered | execute | execute; judged as the `rsync` or `ssh` command it amounts to | sequential |
| `dispatch` | direct | direct | orchestrate | dispatch | sequential |
| `job` | gateway | gateway | orchestrate | dispatch | sequential |
| `monitor` | direct | direct | orchestrate | read | parallel |
| `steer` | direct | direct | orchestrate | dispatch | sequential |
| `tasks` | direct | direct | orchestrate | read | sequential |
| `ledger` | direct | gateway | orchestrate | read | sequential |
| `terminal` | direct | direct in TUI; gateway in headless/ACP (available only in the PanCode window) | orchestrate | read; `command` and `send` project to unsandboxed bash | sequential |
| `agents` | gateway | gateway | orchestrate | dispatch | sequential |
| `limitation` | direct | gateway | orchestrate | read | parallel |
| `finish` | direct | direct | orchestrate | read | sequential |
| `memory_note` | direct (never offered to workers) | direct when the session starts with `context.memory.surfaces.lessons` set to `agent` or `side` | orchestrate | read | sequential |
| `decide` | direct | direct in TUI; gateway in headless/ACP | orchestrate | read | sequential |
| `consult` | direct | direct | orchestrate | read | parallel |
| `vision` | gateway | gateway | observe | read | parallel |
| `web_read` | gateway | gateway | retrieve | read | parallel |
| `web_fetch` | gateway | gateway | retrieve | read; outward for a non-GET method or a body | parallel |
| `ask_user` | direct | direct | interact | read | sequential |
| `page_operator` | direct (never offered to workers) | direct while TUI attach host admits `approver` or `pair` | interact | read | sequential |
| `configure_pancode` | gateway | gateway | interact | write (`preview` is read) | sequential |
| `restart_session` | gateway | gateway | interact | write | sequential |
| `report` | gateway | gateway | interact | read | sequential |
| `artifact` | gateway | gateway | artifact | write | sequential |
| `gateway` | direct | direct | gateway | read; the inner call keeps its class | sequential |

There are 48 tools in eight planes. The action class is the tool's base class; admission still judges the effect of a particular call, so `bash`, `run_script`, `verify` and `git` mutations are classified by the command they would run. Where this page says a call runs at `yolo`, it means unconfined yolo (`safety.yoloConfinement: unconfined`). Contained yolo, the default, admits calls as `default` does and refuses a call that would wait for the operator. See [the safety model](../architecture/safety-model.md) for autonomy, and [Prompt Envelope and Tools](../architecture/prompt-envelope-and-tools.md) for why a tool sits in its plane.

## Observation envelope: truncation notices, offload, next hints, and the turn budget

The envelope-backed OBSERVE tools (`read`, `grep`, `find`, `ls`, `code_nav`,
`context`, `pancode_docs`, `pancode_hub`, and `data`) and `gateway` find listings share one result envelope, implemented in [observation.ts](../../src/tools/observation.ts).
The OBSERVE policy plane also contains `credential_present`, whose deliberately
minimal result does not use that envelope.

Per-call byte caps: read 50KB (`safety.limits.readBytesPerCall`), grep 16KB for mode=content and 8KB for mode=files/count, find 8KB, ls 8KB, code_nav 16KB, `pancode_docs` and `pancode_hub` 16KB, `context` 50KB for skills/workspace, `data` 32KiB, and `gateway` find 32KiB.

Truncated text results append exactly one notice line:

```text
[<tool>: <shown>/<total> <unit> shown (<shownSize> of <totalSize>) | full: <offloadPath> (overflow copy, read-only; not the workspace) | next: <exact-call>]
```

Segments that do not apply are omitted. `<total>` renders as `N+` when the search stopped early at its item limit, so the true total was never counted. `next:` is an exact argument fragment (for example `limit=200` or `offset=451`); re-issue the same call with that argument changed to continue.

Offload: when the byte cap cut content that was already collected, the complete rendering is written to `<pancode state dir>/scratch/<sessionId>/<sha256 of the captured text>.txt` and the notice's `full:` segment names the path. Read it with `read` using offset/limit. Tools offload only when the byte cap cut collected content; a bare item-limit truncation continues via `next` and does not offload. `read` never offloads, because the source file is directly re-addressable via `offset`.

JSON-format results (including code_nav, context workspace, pancode_docs, data, and gateway find) never get an appended notice. An oversize JSON payload is replaced whole by the parseable stub `{"error":"result exceeded <cap>","offloadPath":"...","next":"..."}` so the model never receives JSON cut mid-document. Empty results are also valid JSON with empty arrays and `next` populated.

Turn budget: all envelope-backed tools draw from one shared pool per turn (`safety.limits.observationBytesPerTurn`, keyed on `sessionId:turnId`); a dispatched worker uses its own per-run pool first (derived from its usable window share, floored at 1,024 bytes) rather than the turn setting. At the default of 192 KiB (196,608 bytes), the turn pool grows with the model's context window at 1.5 bytes per window token (and with a wide-parallel route's measured batch width), so windows up to 128K tokens get at least 192 KiB and larger windows scale up to 1 MiB. Any other configured value applies without automatic scaling, except that a value below 1,024 bytes still grants a pool of at least one 1,024-byte slice and PanCode warns about the floor. On any pool of 8 KiB or more (turn, worker, or template), the last eighth (24 KiB of the 192 KiB default) is kept as a source-read reserve for `read` calls on workspace source and test files (an indexable source or build file, or a test path, whose real path sits inside the workspace outside excluded directories and whose requested bytes are at most 16 KiB); ranged reads (`offset`, `limit`, or `tail`) of a larger source file qualify too, and reservation growth never draws on this reserve. Other calls see the pool end that eighth early, and their limited, JSON-stub, and exhausted notices append `; the last <size> is kept for reads of workspace source and test files`. When the remaining pool shrinks a call below its self cap, a note is appended naming the bytes already used. When fewer than 1,024 bytes remain, the pool is exhausted and the call short-circuits instead of paying for a search whose output cannot be returned. In a non-rolling pool (an ordinary interactive turn or a worker run), the notice starts `[observation budget exhausted for this turn before <tool> ...]` (or `for this run` in a worker) and tells the model to use narrower arguments or continue in a follow-up turn. Parallel siblings in one model response count as one batch toward the streak: after three consecutive exhausted batches (or individual unbatched calls, reset whenever any call gets a slice), the next exhausted call fails as an error; separately, within a single batch, up to four sibling refusals return notices and the fifth fails as an error. When the pool rolls across batches (headless runs and continued turns), an exhausted call never escalates to an error and instead starts `[observation budget for this turn is spent before <tool> ...]`, telling the model that the turn continues automatically after this batch with a fresh budget so it can make the call again there with narrower reads; headless runs, whose pool refills after every batch, carry that continuation wording on limited notices and JSON cap stubs too, while continued turns roll only after a refusal and keep the follow-up wording there.

A prompt template's `budget` bounds the turn it runs in. `budget.observationBytes` sets this pool and `budget.toolCalls` sets the turn's tool-call limit (`safety.limits.chatToolCallsPerTurn`, default 60). A template value at or below the operator's limit always applies, subject to the same 1,024-byte floor for observation pools. A higher value applies only up to `safety.limits.templateObservationBytesPerTurnMax` or `safety.limits.templateToolCallsPerTurnMax`; both are unset by default, so by default a template can only lower the limits (and a `templateObservationBytesPerTurnMax` below 1,024 triggers a warning because the floor still grants at least 1,024 bytes when the template ceiling applies). The limit notices name the bound that applied. See [prompt template turn budget](extensions-and-sharing.md#prompt-template-turn-budget).

The turn's tool-call limit scales with how many calls per round the route makes, so a route that batches wide gets a wider budget than `safety.limits.chatToolCallsPerTurn` alone. At the limit a parallel batch is admitted or refused whole, a continued turn that crosses its budget rolls into a fresh turn, and `finish` stays admissible after the budget is spent ([turn-budget-width.ts](../../src/core/turn-budget-width.ts)).

## Host notes on long read runs

Two host notes watch a main agent that keeps reading without deciding. Both read typed signals only: tool names, the read class and path arguments, never the wording of a reply.

- **Read streak.** The host counts read-class calls since the last progress event: a workspace change, a plan update, a question, a started dispatch or a `finish` declaration. At 25 reads the read that crossed the line carries a note asking for one line on what is known and what is still unknown, then an action. At 40 and 60 a firmer note asks for the smallest defensible edit, a plan, or a plain statement of what blocks the work. A turn that cannot write gets one note at 40 asking for the answer. Four rounds in a row of one read each add a sentence asking for batched reads. An operator's own turn resets the count, and a writer worker follows the same rule through its own channel ([read-streak.ts](../../src/domains/middleware/read-streak.ts)). On a turn that continues without an operator (a yolo turn, in the terminal or under `pancode run`, or a writer worker), a streak that reaches 80 reads after every note was delivered stops at a decision gate: read-class calls are refused with the firmer note's text until a call that resets the streak succeeds, and a second refused round ends the turn with cause `exploration_stalled` (a worker run settles with that outcome code, and `pancode run` exits 1).
- **Scout survey.** Once per user turn, when 10 succeeded read-class calls inside the workspace touch three or more top-level directories and no dispatch ran, one note suggests a single parallel `scout` dispatch with one task per area. A turn that already changed the workspace is never nudged, `bash` is not counted, and the turn must be able to dispatch ([scout-nudge.ts](../../src/domains/dispatch/nudges/scout-nudge.ts)).

A reread of lines already returned in the turn is not blocked. Its result carries the note `These lines were already shown in this turn; reuse them unless the file changed.`

## Repeated calls: the loop guard and superseded results

The loop guard blocks the third identical call: the same tool with the same canonical arguments three times in one turn, within 30 seconds or among the last 48 calls ([loop-detector.ts](../../src/domains/safety/loop-detector.ts), [loop-guard.ts](../../src/engine/loop-guard.ts), [loop-guard-repeat.ts](../../src/engine/loop-guard-repeat.ts)). A gateway call is judged as the capability it runs, and a write or edit in between starts a fresh count, so a check rerun after a change is not a repeat. A fast shell command whose result repeats its previous outcome does not re-key other calls, so alternating shell commands whose results never change cannot keep resetting each other's repeat epoch and are stopped by the loop guard ([evidence.ts](../../src/engine/loop-guard/evidence.ts)). An extension tool counts toward repeats when its manifest declares it `readOnly` or `idempotent`. One that declares neither, such as a step-by-step `next_step`, may answer the same arguments with a new state, so a verbatim repeat is not counted; stagnation and the turn's tool-call limit still bound it.

A turn whose own operator message asks for a repeat admits the third identical call and blocks the fourth ([operator-repeat.ts](../../src/core/operator-repeat.ts)). A clause counts when it opens with a run, execute, invoke or try request and says again, twice, once more, a second or third time or a similar phrase, when it opens with re-run, retry or repeat, or when it asks to keep an argument as it is until the command fails three times; a negation such as not, never, avoid, stop, without or don't cancels it. Only words you typed arm it: queued, continued and machine-written turns and `answer`-mode turns do not, and dispatched workers keep the plain rule. The same reading keeps memory silent for that turn ([Proactive memory](proactive-memory.md)).

In the main session, interactive, headless and ACP alike, the turn's tools lock after three loop blocks in the turn, after the same call is blocked twice, or after three identical blocks in a row. One block alone never locks, and the other calls of the response that held the turn's first block still run. Once locked, tool calls are refused and the model is told to answer from what it gathered; two further denied calls stop the turn with `[PanCode] loop guard stopped this turn: ...`. Dispatched workers scale their block budget with their run's tool-call budget.

On a route without prompt caching, an automatic or fit fold checkpoint, never a manual one, evicts a tool result that a later identical read-class call covers: the same effective tool and canonical arguments, where read class means a builtin read tool, a bash command that only reads, a typed git inspection, or an extension tool declared `readOnly` or `idempotent`. The later result must not be an error and must show at least as much as the earlier one. Eviction waits until at least 32 KiB of superseded results are pending, and each one becomes an ordinary eviction with the notice `[context engine] superseded: ...; recall by ref with context(scope="recall")` ([superseded.ts](../../src/domains/context/working-set/superseded.ts)). Routes with prompt caching keep every result in place.

## Search scope: read, ls, grep, and find outside the workspace

`read`, `ls`, `grep`, and `find` run without asking on any path inside the session workspace. The main session also reads outside it without asking, at both levels, on any path a zero-access entry does not cover. For a dispatched worker at `default`, a path that resolves outside the workspace, by an absolute path, a `..`, or a link at any component, is an ask that its `fleet.permissions.mode` route decides. Zero-access paths (`.env`, `~/.ssh/`, `.git/config`, any process's `/proc/<pid>/environ`, which holds your exported tokens, and the credential store) are refused at `default`. So are the home files the shell sandbox masks: tool credential files such as `~/.config/gh` and `~/.cargo/credentials`, `~/.password-store`, keyrings, other agents' logins, shell histories and browser profiles. PanCode's own `settings.yaml` is refused while a connection authenticates with `auth.headers`, `mcp.yaml` while a server declares an `env` map, and the desktop app's `<state>/gui` directory and the socket directories `<state>/mux/run` and `<cache>/run` always ([secret-paths.ts](../../src/lib/secrets/secret-paths.ts)). At `yolo` only PanCode's credential store and zero-access entries in an approved `.pancode/safety.yaml` stay refused. Before any of these checks, a call whose path or command argument holds a run of more than 4,096 path separators with no whitespace between them is refused unexamined under `oversized-path`, since no path the system can open is that long. Read-only dispatched runs deny outside reads and all non-read calls without asking. Installed skill, plugin, and extension trees, the `full:` offload files a truncation notice names, dispatch run scopes under `<stateDir>/telemetry/runs/` whose result objects a judge reads, this project's store and the read-only copies `store get` hands back (a worker in a task worktree shares its project's store), and the installed package's `docs/` and `src/` stay readable without an ask. A search that starts inside the workspace never follows a linked directory out of it. See [the safety model](../architecture/safety-model.md).

## read: page through a file with offset, limit, and tail

Reads a UTF-8 text file, an image, or a document rendered as text: a Jupyter notebook, a PDF, or a zip, tar or tar.gz archive. Sources: [read.ts](../../src/tools/read.ts), `src/tools/read-documents/`.

| Argument | Contract |
| --- | --- |
| `path` | One file; relative/absolute, with `~` home expansion. Required unless `paths` is given. |
| `paths` | Several files in one call, up to 16, in place of `path`; `offset`, `limit`, `tail` and `line_numbers` apply to each. Not with `pages` or `member`. |
| `offset` | 1-indexed line, default 1. |
| `limit` | Maximum lines, at least 1. |
| `tail` | Last N lines, N at least 1; overrides offset/limit. |
| `line_numbers` | Prefix source line numbers; default false. |
| `pages` | PDF only: a page range such as `3-7`; default the first 50 pages. |
| `member` | Archive only: the member to read; without it, read lists the members. |

Each call stops at 2000 lines or the 50 KiB read cap; the turn budget may lower it. A `limit` or `tail` below 1 is refused in one line, such as `read: limit and tail must be at least 1 (got limit=0); omit limit for the default window`; a `paths` call with one is refused once, before any file is read. Files are read in bounded windows; exact line counts stop after 32 MiB, then total is unknown (`N+`). Images are limited to 20 MB. A read image stays in the session history on any route, and each request decides whether to send it: a model whose resolved vision capability accepts images gets the image, and any other model gets `[Image omitted from this request: the current model does not accept image input.]` in its place, so switching to a vision model later shows the original image ([image-context.ts](../../src/engine/image-context.ts)). An explicit text-only deployment probe counts as no image input even when the model family normally accepts images. The managed Codex, Pi, OpenCode and Claude Code CLI bridges and the Claude SDK runtime take text work orders, so they never receive image blocks even if the underlying model supports vision. NUL and invalid UTF-8 in inspected bytes error with zero-based byte offsets. A bounded read says nothing about unread regions.

Truncation provides the first unshown line as `next: offset=...`; read uses the file itself for continuation, never offloads. Oversized single lines return a UTF-8 prefix and hint to narrow grep/edit. Tail continuation widens when total is unknown; numbered tail is refused if absolute line numbers cannot be established. `details.file` includes bytes/mtime and `details.fileChange` reports observed identity changes; neither locks against writers.

Documents render to text first, and `offset`, `limit`, `tail` and `line_numbers` then page that text like a source file. A notebook shows each cell's source under a heading with its number and id, then its stream, result and error outputs; image and other binary outputs become a one-line placeholder naming the MIME type. A PDF runs poppler's `pdfinfo` and `pdftotext` with a 60 s timeout and renders each page under a page marker; without poppler on `PATH` the call refuses and names `run_script` with pypdf. An archive lists its members with size and time, and `member` inflates one UTF-8 text member in memory, up to 4 MiB; nothing is extracted to disk, and encrypted or binary members are refused.

A bundled `docs/*.md` file read with no `offset`, `limit` or `tail` returns an 80-line head plus an index of its sections with start and end lines, and no `next` continuation. Read one section with `offset` and `limit`, or pass `offset=1` without `limit` for an explicit full read within the per-call caps. `pancode_docs` hits carry the ready `read` arguments.

Use grep to locate a region, then read that span. Use tail for logs. A directory path is refused with a pointer to `ls`.

In an installed package, most `.ts` files under `src/` ship packed in `dist/assets/source.pack` rather than as loose files. `read` serves a packed member at its `src/` path exactly like the loose file, and answers a directory that exists only in the pack as a directory. `grep`, `find` and `bash` do not see packed files; `code_nav source=pancode` does. A checkout reads its real files ([source-pack.ts](../../src/core/source-pack.ts)).

```text
read(path="src/tools/read.ts", offset=80, limit=60)
read(path="build.log", tail=100)
read(paths=["src/tools/read.ts", "src/tools/read-fan-out.ts"], line_numbers=true)
```

A call with `paths` is run as one read per file ([read-fan-out.ts](../../src/tools/read-fan-out.ts)). Each path is admitted on its own, so the safety policy, the workspace boundary and the sandbox treat it exactly as they treat a single read, and a refused path shows `not read:` with its reason in place while the others are returned. The result has one `== <path> ==` section per file, and all sections share the one per-call cap: a path the cap left no room for reads `not read: this call's byte cap was used by the files above; read it in another call`, and a section cut by the cap ends `[cut: this call's byte cap]`. An image is read alone, with `path`. The call is blocked when every path was refused and is an error when no path returned content.

## edit: exact text replacements in one file

Replaces disjoint exact text regions in an existing file. Sources: [edit.ts](../../src/tools/edit.ts), [edit-diff.ts](../../src/tools/edit-diff.ts).

| Argument | Contract |
| --- | --- |
| `path` | Required target file. |
| `edits` | Array of `{oldText,newText}`; each old text must identify one unique, non-overlapping region. One of `edits` and `cells` is required. |
| `cells` | Notebook only: array of `{op, cell, source, type}`. `op` is `replace`, `insert` or `delete`; `cell` is the number `read` shows or the cell id, and an insert goes after it (`0` inserts at the top); `source` is the whole cell source; `type` is `code` (the insert default), `markdown` or `raw`. Every `cell` refers to the notebook as it was before the call. |

Files up to 1 MiB try exact match, then Unicode punctuation/nonbreaking-space/trailing-whitespace normalization, then indentation-relaxed line matching that preserves file indentation. Ambiguous or absent matches error. Above 1 MiB only exact matching applies. NUL, invalid UTF-8, mixed LF/CRLF, and bare CR are refused; BOM and uniform line endings are preserved. JSON-string edits and a top-level `oldText`/`newText` pair sent beside `path` instead of inside `edits` are normalized. An `edits` entry sent as a string of JSON in the exact shape is read the same way. Any other shape is refused with the accepted shape and an example, `[{"oldText":"...","newText":"..."}]`, and nothing changes.

On a Jupyter notebook (`.ipynb`, nbformat 4), `oldText` matches a cell's source as `read` shows it, not the JSON that escapes it, and each match stays inside one cell. The file stays valid nbformat: sources are written as line lists, a new cell gets an id when the notebook carries ids, a code cell whose source changes loses its outputs and execution count until the notebook runs again, and the rest of the JSON (outputs, metadata, key order, indentation) is kept. The diff covers cell sources. An `oldText` that holds the heading `read` puts above a cell (`## [N] code id=...`) is refused with the `cells` replacement that would do the same, because the heading is not part of the cell. Cell numbers count from 1 as `read` shows them; the id is the safer handle. The result names the type and id of every cell the call touched.

Edit and write serialize same-target changes and publish through a temporary file, fsync, and rename. Symlink paths update their target; mode bits are preserved. Ownership/ACL/xattrs/timestamps are not copied, external writers are not locked, and the last rename wins. A post-rename directory-fsync failure reports publication with a durability warning.

Success reports replacement counts, `details.paths`, before/after byte and mtime identities, `firstChangedLine`, and a structured `details.diffDoc` classified by content kind (`code`, `prose`, `structured`, `table`, `binary`, `empty`, or `text`) when both versions are at most 1 MiB. Larger diffs are skipped explicitly. An ACP client, a JSON stream and the session ledger get it with the value of each secret name hidden, such as `DB_PASSWORD=[redacted:assignment]`; the terminal that ran the edit shows the value until the session is reopened. When the edited file lies inside the working directory, the result line also asks for validation: `Validate now: rerun the failing test or verify; navigation tools do not validate edits.`, or `run the notebook` for a notebook. An edit to a file outside it carries no such request.

Prefer edit for existing files; batch disjoint edits to one file in one call.

```text
edit(path="src/tools/ls.ts", edits=[{oldText: "const DEFAULT_LIMIT = 500;", newText: "const DEFAULT_LIMIT = 1000;"}])
```

## write: create or overwrite a whole file

Writes complete UTF-8 content, creating parent directories and replacing an existing file. Source: [write.ts](../../src/tools/write.ts).

| Argument | Contract |
| --- | --- |
| `path` | Required target path. |
| `content` | Required complete file content. |

Returns bytes written. If prior content ended in newline and new content does not, the result notes the dropped newline. When an existing file of at least 20 lines keeps at least two thirds of its lines, the result adds a note that names the unchanged count and steers the next partial change to `edit`; the write itself is never refused, because a deliberate full rewrite stays legitimate. Publication, symlink, mode, mutation-queue, and external-writer semantics match [edit](#edit-exact-text-replacements-in-one-file). The previous file is read only up to 1 MiB plus one byte; a structured `details.diffDoc` is included only if both versions are at most 1 MiB, otherwise the skip is reported. Result includes before/after file identity.

Use write for a new or fully regenerated file; use edit for a surgical change.

```text
write(path="docs/session.md", content="# Session notes\n")
```

## bash: run a shell command

Runs a fresh `/bin/bash` per call and returns stdout/stderr. Login environment is captured once and reused when possible; fallback is per-call `bash -lc`. Sources: [bash.ts](../../src/tools/bash.ts), [bash-exec.ts](../../src/core/bash-exec.ts). On Windows the tool runs Git Bash, the first `bash.exe` on `PATH` and then the standard Git for Windows locations, and never the WSL launcher; with no usable bash the tool is not offered, `find`, `ls` and `count` stay attached, and dispatch admission drops `bash` ([bash-shell.ts](../../src/core/bash-shell.ts)).

| Argument | Contract |
| --- | --- |
| `command` | Required shell command. |
| `cwd` | Optional; must remain within the session workspace, except in a contained call at `default` or at `yolo`. |
| `unsandboxed` | Optional boolean. At `default`, run outside the main-session sandbox; ask for it only after a command failed because of the sandbox, for example for a credential variable, a secret file, a local Unix socket or a path outside the writable roots. The call asks even for a recognized command: the safety judge reviews it against the operator's request first, and a call the judge does not allow waits for the operator. |
| `timeout_ms` | Optional, default 300 s (300000 ms). Set `timeout_ms` explicitly for long installs or builds (for example `1800000` for 30 min), including with `background=true`; backgrounding returns at once and does not extend wall time, and an enclosing headless `--timeout` or worker deadline still wins if it expires sooner. |
| `background` | Optional boolean. The command runs on as `sh-<n>` and the call returns at once. `monitor(mode="collect", batch_id="sh-<n>")` returns its exit code and output, and the command `kill sh-<n>` stops it. |
| `output_policy` | `full`, `bounded` (default), `summary`, or `metadata-only`. |

Filesystem targets resolving outside the workspace escalate to `system_modify`. In the main session at `default` a contained call runs them inside the main-session sandbox, which refuses a write outside its writable roots, and an uncontained one goes to the safety judge; a worker asks; `yolo` admits them. Inside-workspace writes remain `execute`. Detection covers redirects, path operands to `tee`/`mkdir`/`touch`, `cp`/`mv`/`ln`, in-place `sed`, outside `cd`/`pushd`, runtime-expanded targets, and link-preserving/creating copies. Wrappers such as `nice`, `timeout`, `xargs`, or `find -exec` do not bypass it. Here-doc bodies are inspected for `cd`; child shells do not inherit `CDPATH`.

| Policy | What the model receives | Limits |
| --- | --- | --- |
| `bounded` (default) | A result header (outcome facts, captured and shown bytes, truncation, retrieval path) followed by the output. When the output does not fit, the head and the tail are kept around an `[… omitted …]` marker. | `context.toolResultMaxBytes` (default 65,536 bytes, minimum 4,096) for the whole final model projection, header and notices included, through delivery (including single `gateway(op="call")` wrapping and background collection). The bytes left after the header and marker are split evenly between head and tail, and each cut moves to a whitespace boundary when one lies within 16 bytes. |
| `summary` | A deterministic diagnostic excerpt: the first 4 non-empty lines, error-like lines from the middle (`error`, `exception`, `fail`, `fatal`, `panic`, `abort`, `assert`, `killed`, `signal`, `timeout`, `not ok`, `ERR!`), and the last 6 lines, with each line cut at 768 bytes. Repository-secret-redacted, with the source SHA-256, line count and algorithm as provenance. | `context.toolResultMaxBytes` (default 65,536 bytes). A short output that fits whole is returned without section labels. Under pressure the head, error and tail sections share the budget 25%, 45% and 30%, or 40% and 60% when no error-like line exists. |
| `metadata-only` | The result header and outcome facts. Stdout and stderr stay out of model context. | `context.toolResultMaxBytes` cap on the header and notices. |
| `full` | The complete output and a metadata trailer. | `context.toolResultMaxBytes` (default 65,536 bytes). When the output does not fit, the result downgrades to `bounded` with a tail excerpt, records a `full` to `bounded` downgrade with reason `hard-budget`, and names the retrieval path. |

Operator display is independently folded and tail-biased at 16 KiB. If display or context omits captured bytes, the omitted bytes are saved to a per-session scratch file when possible; live updates follow the selected policy but create no artifacts. A background shell stores its model projection up to the launching `context.toolResultMaxBytes`, and `monitor(mode="collect")` delivers the shell header and body within the collecting invocation's `context.toolResultMaxBytes` (a lower collecting budget trims further, while raising the setting cannot restore bytes omitted at launch; this shell path is separate from worker dispatch batches). Results record requested/applied context modes, captured/display/context bytes, truncation/downgrade, retrieval path, and exit/signal/timeout/abort/cap facts. A command that ran also states the confinement it actually ran under as the `confinement` fact: `sandboxed: <backend>` (such as `sandboxed: bwrap`), `unconfined` or `host`; a command that never launched carries none ([result-disposition.ts](../../src/tools/result-disposition.ts)). Credentials are masked before any of these, the scratch artifact included, as [Command output](../architecture/evidence-and-memory.md#command-output) describes; `summary` also applies repository-secret redaction. More than 16 MiB combined stdout/stderr stops the child with error (bytes past that capture guard are never captured or retrievable from scratch); use `run_script` for larger output.

A command that outlives `timeout_ms` (default 300 s) is stopped, and the result opens with `bash: this command ran past its own <limit> timeout and was stopped.`, where `<limit>` gives human units and the raw value, such as `5 min (300000 ms)`. An enclosing headless `--timeout` or worker wall-clock deadline wins if it expires sooner, and `background=true` does not extend time; timeout results record `timedOutBy` (`timeout`, `run-deadline`, or `idle`). It adds a note when the command printed nothing, then `The bash tool still works; the next call runs normally.` Only a test command also gets `Validation did not finish.` with a hint to narrow the selection. A command the host ended instead reads `bash: command aborted after <n>s of its <limit> time limit.` followed by the cause, or by a note that none was recorded.

Exit code 141 on a command PanCode did not stop is not reported as a failure. Under `pipefail` a pipe such as `seq 1 100000 | head -1` ends with 141 (SIGPIPE) once its reader closes early, though the output is complete. The result returns that output with the note `bash: exit 141: the reading end of a pipe closed early (SIGPIPE).`, while `details` keep `exitCode: 141` and outcome `nonzero`, so a check whose pipe closed this way never counts as a passed check.

`safety.limits.bashIdleTimeoutMs` (default `0`, off) adds an idle watchdog in milliseconds to the main session's `bash` calls (both foreground and background). A command that prints nothing and uses under 1% of one CPU core across its whole process tree for that duration is stopped, and the result opens with `bash: this command printed nothing and used no CPU for <limit> and was stopped as idle (safety.limits.bashIdleTimeoutMs), before the <limit> timeout ran out. Under 1% of one core counts as no CPU.` A command that is computing quietly keeps running, because CPU use counts as activity. A hung test run is not tick-silent (its runner's timers still wake), so the floor is a share of a core rather than zero, and a wait loop that only sleeps between checks reads as idle; use `job` for such waits. On Linux the process tree is read from `/proc`; elsewhere only output counts.

A steer you queue while a call runs waits for that call to finish and is read at the next model step; press `Esc` to cancel a running call. An explicit `urgent: true` message or reply from this session's direct creator, or an urgent operator steer carrying command-stop authority, interrupts an active foreground `bash` call with `bash: stopped for urgent creator/operator mail; output may be partial; read the steer before retrying`; workspace peers, receipts, ordinary steers, and background shells never trigger command interruption.

On routes that declare a short-TTL prompt cache (up to 5 minutes, `0 < cacheTtlMs <= 300000`), foreground `bash` calls in the main session slice long blocking waits when `monitor` is allowed and `timeout_ms` exceeds `cacheWaitSliceMs` (`Math.floor(cacheTtlMs * 0.8)`, 80% of the cache TTL; [contract.ts](../../src/tools/registry/contract.ts)). When the slice elapses, PanCode moves the still-running shell to the background and returns `waitSliced: true`, `waitSliceMs`, `backgroundId`, and a live output tail so the provider prompt cache stays warm while the command continues with its full `timeout_ms` intact; continue waiting or collect the result with `monitor(mode="collect", batch_id=...)`. Routes with uncached, unknown, or long-TTL (over 5 minutes) prompt caches are not sliced.

At `default` the main session runs `bash` inside the main-session sandbox when the host has a backend, and such a contained call runs without asking whatever the recognition below says; see [Containment at default](../architecture/safety-model.md#containment-at-default). A contained command gets a tool cache of its own, `<cache dir>/sandbox-cache`, through `XDG_CACHE_HOME`, `npm_config_cache`, `PIP_CACHE_DIR`, `UV_CACHE_DIR`, `PLAYWRIGHT_BROWSERS_PATH`, and Jupyter's `JUPYTER_CONFIG_DIR`, `IPYTHONDIR` and `MPLCONFIGDIR`, so `jupyter nbconvert --execute` runs contained; `~/.cache` and `~/.npm` stay read-only, so a tool that ignores those variables fails on write there. Recognition decides a worker's command and the main session's command on a host without a backend or with `safety.sandbox: off`; a call with `unsandboxed: true` asks whatever its recognition, so the safety judge reviews it first. Repository test runners are allowed without confirmation at both levels, except that an attended main session (TUI or ACP) at `default` asks once before its first uncontained test runner, whoever wrote the code it runs, and that approval covers test runners for the rest of the session. A headless `pancode run` runs them without asking. The runners are `npm test`, `npm run test` and `npm run test:<name>` (also `pnpm`, `yarn` and `bun`), `node --test`, `pytest`, `python -m pytest`, `python -m unittest` (python/python3/python3.N), `uv run --no-sync pytest` and `uv run --no-sync python -m pytest`, `cargo test`, `go test`, `ctest`, `make test`, `make check`, `ninja test`, `meson test`, `mvn test`, `gradle test`, `./gradlew test`. Arguments must be bare words to qualify as recognized. The Python runners also accept a leading `PYTHONPATH=<relative paths>`, such as `PYTHONPATH=src python3 -m pytest`; an absolute or `..` entry leaves the command unrecognized ([Recognized commands](../architecture/safety-model.md#recognized-commands)). Read-only inspection on workspace paths also runs without asking (`cat`, `head`, `tail`, `wc`, `ls`, `grep`, `rg`, `find`, `sed -n`, `git status`, `git diff`, `git log`, `git show` and similar), joined by `&&`, `||`, `;` or `|` and redirected only to `/dev/null` or `2>&1`. The statement the main session receives is the `safety.default` body for its shell (`safety.default-sandboxed` or `safety.default-unsandboxed`); a worker receives `safety.worker`. An `&&` chain is admitted in `default` only if each command qualifies. Repository build, lint, typecheck and CI scripts (`npm run lint`, `npm run build`, `npm run typecheck`, `npm run ci`) are unrecognized by default: uncontained at `default` they go to the safety judge, and they run in `yolo`. A project safety policy entry can recognize one. Its `requireConfirmation` setting asks in `default`, contained or not, and is skipped in `yolo`.

A `git push` other than `--dry-run`, a code-host or cloud CLI such as `gh` or `aws`, `ssh`, `scp` and `sftp`, a Slurm, PBS, LSF or Flux client such as `sbatch` or `squeue`, a publish command such as `npm publish`, and a network write such as `curl -X POST` reach outward: they run outside the sandbox after the safety judge reviews them at `default`, and run at `yolo`. A workspace file named like one of these clients (`./sbatch`, `bin/ssh`) is not one and stays contained, and so does a script that calls `sbatch` itself.

A delete is judged by where it lands. At `default` the main session runs a delete inside the workspace after a workspace snapshot that `/rewind` can restore, and one confined to a scratch root, whose contents are disposable, with no snapshot, and the safety judge decides a delete anywhere else; a worker's delete of the workspace root, a path outside the workspace, the workspace `.git` or a path named only at run time is blocked, with `/tmp` and the system temp directory exempt. At `yolo` only the floor refuses a delete: `/`, the home directory or an ancestor of it, or a system tree. Other damage-control rules are re-sorted the same way: worktree discards such as `git reset --hard` run after a snapshot, the rest go to the safety judge in the main session at `default`, they block or ask for a worker, and they run at `yolo`. See the [safety model](../architecture/safety-model.md#damage-control-at-default).

Shell commands inside `$(...)` or backticks are scanned for damage-control rules, including substitutions inside double quotes. An escaped delimiter in the outer shell word or a single-quoted substitution remains literal text. Escaped backticks inside a backtick script can delimit a nested substitution. A rule matched inside a substitution is treated as the same command written plainly.

Prefer dedicated read/search tools for envelope continuation and ignore rules, and `verify` for declared checks. The first successful bash call per session whose command starts with `cat`, `head`, `tail`, `ls`, `grep`, `rg` or `find` appends one note pointing at the structured observe tools.

```text
bash(command="npm run build", timeout_ms=600000, output_policy="summary")
bash(command="make artifact", output_policy="metadata-only")
```

### Exact toolchain version probes

Exact version probes such as `node --version`, `go version` and `python3 -V`
are recognized commands that run without an approval ask, including in a worker
with `fleet.permissions.mode: deny`. The recognition covers the fixed program
and flag pairs in `versionProbePattern` in `src/domains/safety/policy-command-tables.ts`.
It does not admit arbitrary arguments, interpreter code or package execution.

## run_script: stream a scientific processing step to disk

Runs one workspace script through safe-exec, with stdout/stderr logs and a provenance manifest. Sources: [run-script.ts](../../src/tools/run-script.ts), [run-records.ts](../../src/core/run-records.ts), [safe-exec.ts](../../src/core/safe-exec.ts). It inherits Bash admission; an allowed interpreter is not a sandbox or policy bypass. At `default` the main session runs it inside the main-session sandbox when the host has a backend; contained `yolo` runs it as `default` does, and unconfined `yolo` runs it unsandboxed. The yolo floor reads the script line by line only for the `bash` and `sh` interpreters. Execute class; sequential.

| Argument | Contract |
| --- | --- |
| `interpreter` | Required PATH name: `python3`, `python`, `node`, `bash`, `sh`, `Rscript`, `julia`, `perl`, `ruby`, or `octave`; paths refused. `python` and `python3` run the workspace's `.venv` interpreter first when there is one (`.venv/bin/python` or `.venv/bin/python3`, `.venv\Scripts\python.exe` on Windows), so a uv or venv project's packages are importable, and only then `PATH`. On Windows `python3` falls back to `python.exe` and then the Python Launcher (`py -3`) when no real `python3` is on `PATH`. |
| `script` | Required regular file inside workspace; symlink escapes refused. A contained call at `default` and a call at `yolo` may name a script outside it. |
| `args`, `interpreter_args` | Optional string arrays, max 64 items/4096 UTF-8 bytes each, no NUL. Interpreter args precede script. Omission defaults Python to `-u`; explicit `[]` suppresses it. |
| `cwd` | Workspace-relative directory, default root; symlink escapes refused, except in a contained call at `default` or at `yolo`. |
| `timeout_ms` | Positive integer, default 600000; values above 21600000 clamp to six hours. |
| `inputs`, `outputs` | Up to 64 workspace-relative provenance references each; they do not restrict process I/O. An input may also be a store blob, as `<tag>:<blob>` or the path `store get` returned; any other absolute path is refused. The script reads the blob from the store, never from a copy in the workspace, and an `args` entry equal to a declared `<tag>:<blob>` is replaced with the blob's readable path. |
| `env` | Optional map, max 32 keys matching `[A-Z_][A-Z0-9_]*`, values max 4096 bytes. Adds to safe-exec environment. `BASH_ENV`, `CDPATH`, `PANCODE_INTERACTIVE`, `PANCODE_AUTONOMY_CEILING` and `PANCODE_YOLO_CONFINEMENT` are refused with `env.<KEY> is set by PanCode and cannot be declared`; the runner carries the session's autonomy ceiling and contained-yolo pin itself. Manifest stores keys/redacted key names, not values. Args are literal. Script output is masked as [Command output](../architecture/evidence-and-memory.md#command-output) describes, which covers a declared value only under a credential name and any other secret only by its shape. |
| `unsandboxed` | Optional boolean. At `default`, run outside the main-session sandbox, only after the script failed because of the sandbox; the safety judge reviews that call. |

Logs stream to `.pancode/runs/<runId>/stdout.log` and `stderr.log` with credentials masked as in the result; `run.json` counts the bytes the script wrote. Disk use is not bounded by model-view caps. Progress is throttled with 2 KiB tails; terminal tails retain 8 KiB. `run.json` records script/interpreter identity, exact argv/cwd/timeout/timing, environment keys, input identities (a store input as its `tag` and `blob` with the path read), and output state (`created`, `modified`, `unchanged`, `absent`). File hashes cap at 64 MiB and record omission reason if unavailable. No install or automatic retry occurs.

Outcomes: `succeeded`, `failed`, `timed-out`, `aborted`, `spawn-failed`, `cleanup-incomplete`, `pipe-drain-incomplete`. Failure returns retained logs and observed partial outputs. `exitCode` is effective status; `leaderExit` records the process code/signal. Cleanup/drain failure changes a leader zero to effective 1. Cancellation after leader exit can retain exit 0 with `aborted=true`; inspect outcome and flags. Neither zero exit nor output existence proves scientific validity; verify separately.

On POSIX, the original process group receives TERM, 3s grace, then KILL; cleanup waits at most 1s for disappearance and pipe drain is independently capped at 1s. Escaped processes are not contained and outputs may still change. Windows cleans the direct child only. Retention keeps 100 newest completed records and removes manifest-less orphans after 24h. See [artifact placement](../architecture/artifact-placement.md) for run records and retention. Explicit `urgent: true` agent mail from this session's direct creator, or an urgent operator steer carrying command-stop authority, stops an active foreground `run_script` call with `run_script: stopped for urgent creator/operator mail; output may be partial; read the steer before retrying`; workspace peers and ordinary steers never stop a running script.

```text
run_script(interpreter="python3", script="scripts/analyze.py", args=["inputs.csv"], outputs=["out/stats.json"])
verify(check="compare-stats")
run_script(interpreter="python3", script="scripts/summarize.py", args=["sim:run042.h5", "results/summary.csv"], inputs=["sim:run042.h5"], outputs=["results/summary.csv"])
```

## data: inspect structured files through the gateway

Read-only `inspect`, `select`, `validate`, and `stats` for CSV and TSV; `inspect`, `select`, and `validate` for JSON and JSONL; `inspect`, `select`, and `stats` for `.xlsx` workbooks, HDF5, NetCDF, Parquet, and Zarr stores; `inspect` and `select` for SQLite databases; and `inspect` for ADIOS2 BP4 and BP5 outputs. Sources: [data-tool.ts](../../src/tools/gateway/data-tool.ts), `src/tools/data/`, `packages/scidata/src/`. No file is rewritten and nothing is installed into the project or PanCode's package.

| Argument | Contract |
| --- | --- |
| `op`, `path` | Required operation and file path. |
| `format` | Optional explicit `csv`, `tsv`, `json`, `jsonl`, `sqlite`, `hdf5`, `netcdf`, `parquet`, `zarr`, `adios2`, or `xlsx`. A `.zarr` or `.bp` path, or a directory holding the format's metadata files, selects Zarr or ADIOS2. The file's signature still decides between HDF5 (which includes NetCDF-4) and classic NetCDF. |
| `delimiter`, `header` | CSV/TSV overrides; delimiter is one character, `header` defaults to `auto` (`header` applies to `xlsx` too, and an all-numeric first row read as data under `auto` adds a note). Detection considers comma, tab, semicolon, pipe. |
| `sample_rows` | Inspection preview; default 10, max 1000. |
| `max_rows` | Inspect/validate scan bound; default 100000, `null` means scan to EOF. |
| `offset`, `limit` | Select window (of matching rows when `where` is set), or `stats` with `group_by` group window: zero-based offset (default 0), limit (default 50, max 1000). Continuations advance by `offset + returned`. |
| `columns` | Table `select` (CSV, TSV, xlsx, Parquet) projection by header or zero-based index; table `stats` columns to profile (default all); SQLite with `table` column names. |
| `pointer` | JSON RFC 6901 pointer; empty string selects the document. |
| `sql` | SQLite select: one read-only `SELECT`, `WITH`, `VALUES` or `EXPLAIN` statement, windowed by `offset` and `limit`. |
| `table` | SQLite: inspect counts and samples this table; select reads it instead of `sql`, with `columns` as a projection. `xlsx`: the sheet name (default the first sheet; alias `sheet`). |
| `where` | Table `stats` and `select` (CSV, TSV, xlsx, Parquet): object keyed by column whose conditions all must hold. A value is a bare value (`eq`), an array (`in`), `null` (`is_null`), or an object of operators: `eq`, `ne`, `in`, `lt`, `lte`, `gt`, `gte`, `is_null`, `starts_with`, `contains`. Only `is_null` matches an empty cell; `contains` and `starts_with` test the original cell text before numeric or date normalization. |
| `group_by` | Table `stats`: key columns; returns one row per distinct group (capped at 100,000 groups) plus `total` over every matching row so groups reconcile. |
| `aggregates` | Table `stats`: list of `count`, `count:col` (present values), `count_distinct:col`, `sum:col`, `mean:col`, `min:col`, `max:col`; `col` may be `A*B` (per-row product of two columns). Defaults to `["count"]` with `group_by`. Without `group_by`, returns only `total` (for example `aggregates: ["count"]` gives the exact count of matching rows). |
| `order_by` | Table `stats` with `group_by`: an output column name, with leading `-` for descending (default `"-count"`). Groups whose ordering aggregate is null sort last. |
| `date_format` | Tables: one format string for every day/month column or a per-column map (`{"Order Date": "D/M/YYYY H:mm"}`). Tokens: `YYYY`, `YY`, `MM`, `M`, `DD`, `D`, `HH`, `H`, `mm`, `ss`; other characters are literal. |
| `variable` | HDF5/NetCDF/Zarr: a variable or group path (`inspect` narrows to it, `select` and `stats` read it). ADIOS2: variable name (`inspect` only). Table `stats`: one column to profile. |
| `start`, `count`, `stride` | HDF5/NetCDF/Zarr hyperslab, one entry per dimension: first index (default 0), elements (default the rest of the dimension), step (default 1). |
| `max_bytes` | `stats`, and `select` with `where`: bytes read before the pass stops and reports `complete: false` with `stoppedBy`; default 256 MiB, max 8 GiB (`xlsx` counts inflated sheet bytes, Parquet counts decoded column bytes). |

`path` is workspace-relative or absolute and uses normal path policy. Inspect returns schema/dimensions and a bounded sample; select returns rows, records, or a JSON value. Validate covers text formats only (scanned rows unless `max_rows=null`; `rowCount:null` means scan stopped early). Results include `view={exact,sampled,converted}`: `sampled` means scan stopped before EOF; `exact=false,sampled=false` means a selected value was cut to budget; `converted` is `true` when `xlsx` date serials were converted to ISO dates on `stats` or `select` (`inspect` keeps Excel serial day numbers as stored). `$summary`/`$truncated` mark cuts. Samples may be cut while whole-file counts remain exact.

### Tabular queries (CSV, TSV, xlsx and Parquet)

Tables (CSV, TSV, `.xlsx` and Parquet) share one streaming query engine for `op="stats"` and filtered `op="select"` (`where`), so exact profiles, filtered counts, group-by totals and grand totals need no Python script:

- **Profiles (`op="stats"` without `group_by` or `aggregates`).** Profiles every selected column (default all): present count, nulls (empty cells), missing-value sentinels (`NA`, `N/A`, `n/a`, `#N/A`, `NaN`, `nan`, `null`, `NULL`, `None`, `<NA>`, `-`, and `.xlsx` error cells, counted apart as missing with a note), `distinct` (exact up to 100,000 values per column or group and 4,000,000 across one call, then a flagged HyperLogLog estimate with ~0.8% standard error and up to ~2.5% error), top 5 values, numeric `min`/`max`/`mean`/`sum`/population `std`, and earliest/latest dates.
- **Numbers, decimals and text.** Leading-zero strings such as `00123` stay text; pure numbers compare and group by value (`17850.0` equals `17850`) after whitespace trimming. In a column that also holds text, values key as text (so exponent-shaped identifiers like `15E02` are not coerced to `1500`) while `sum`, `mean` and numeric `where` bounds (`lt`, `lte`, `gt`, `gte`) still read plain numbers. Sums, means and standard deviations use exact decimal arithmetic (`DECIMAL` Parquet columns decode as exact decimals too).
- **Dates and durations.** ISO 8601 text is read as a date; day/month text such as `12/1/2010` is read as a date only when values settle which field is the day (tolerating stray text), otherwise `stats` flags it ambiguous and `where` or `min`/`max` refuses it (showing both date orders neutrally) until `date_format` is passed. Times are naive and read as UTC, and `dateFormats` reports the format used per column. In `.xlsx`, date-styled serials convert to ISO dates (honoring `date1904` and Excel's nonexistent `1900-02-29`), elapsed duration formats (`[h]`, `[mm]`, `[ss]`) read as durations ordered by elapsed time rather than as dates, error cells count as missing with a skipped note, and all-empty rows anywhere in a sheet are skipped. `.xlsx` sheets stream through a zip64-capable reader in bounded memory.
- **Filtered select (`op="select"` with `where`).** Returns matching rows paged by `offset` and `limit`. Stopping at `limit` before EOF sets `complete: false` and `rowsMatched: null` with a note pointing to `op="stats"` with `aggregates: ["count"]` for the exact match count.
- **Parquet tables.** `op="stats"` and filtered `op="select"` run in the reader worker, decoding only projected columns and enforcing `max_bytes` in batches even inside a single row group. `TIME` columns format as readable times for all units. Nested columns are skipped with a note on default profiles and `where`-select, and refused with an actionable message if explicitly referenced.
- **Bounds and honesty.** Every pass streams until `max_bytes` (default 256 MiB) or 60 s; `complete: false` with `stoppedBy` (`"byte-cap"` or `"deadline"`) means every figure covers only the rows scanned.

For `op="inspect"` and unfiltered `op="select"`, CSV cells stay strings, empty cells and missing sentinels are counted separately, numeric precision issues are surfaced (`unsafe-integer`, `excess-digits`, `inexact`, `overflow`, `underflow`, `oversized-literal`), and unrepresentable JSON numbers use `$literal` plus precision metadata. No units are inferred; extrema affected by precision loss are approximate. Format/schema validity establishes neither physical meaning nor transformation correctness.

Readers stream with bounded captures: CSV fields 1,048,576 chars, records 16,777,216; JSONL lines 1,048,576; JSON nesting 1024. Binary/NUL, invalid UTF-8, malformed syntax, unsupported formats, missing pointers, and unknown columns error. Duplicate-key and precision tracking are bounded and report omissions. Gateway observations cap data at 32 KiB and use the shared turn budget. SQLite runs in a child process that opens the database read-only, sets `query_only`, and accepts one statement with a 30 s timeout; a database whose read-only open fails is reopened with `immutable=1`, and the result says changes still in its WAL are not visible. After a transform, validate output schema, precision, missing values, and scientific invariants separately.

### Scientific formats

HDF5 and NetCDF-4 are read by h5wasm 0.10.3 (the HDF5 C library compiled to wasm), Parquet by hyparquet 1.34.1, and classic NetCDF (CDF-1, CDF-2 and CDF-5) by a reader built into PanCode. The two libraries are not shipped: each is downloaded once on first use as its npm registry tarball, accepted only when its sha256 matches the pin in `packages/scidata/src/assets.ts`, and unpacked under `<cache>/data-readers/<package>@<version>/`. The cached tarball is hashed again on every load, so a copy whose sha256 differs is fetched afresh. One download may hold the call for up to 20 s. A failed download is recorded beside the cache path, and no process on the host tries again for 10 minutes; when the record cannot be written, the next process tries again at once. The refusal names the reader, the URL, the cache path to copy the tarball to on an offline or air-gapped host, and the `run_script` route with h5py, netCDF4 or pyarrow. Classic NetCDF needs no download.

Every call runs in a worker thread with a 120 s ceiling, so a long pass never blocks the session and an abort stops it. Files are opened read-only and read lazily: HDF5 reads only the metadata and chunks a call touches, Parquet reads its footer and then only the column chunks of the row groups in the window.

Zarr and ADIOS2 are read by readers built into PanCode, with no download. A Zarr store is a directory holding `zarr.json` (v3) or `.zgroup`/`.zarray` (v2); `inspect`, `select` and `stats` read it with raw, zlib, gzip and zstd chunks. A chunk that needs blosc, lz4, sharding or a filter is refused by name with a pointer to `run_script` and the `zarr` Python package. An ADIOS2 output is a directory holding `md.idx` and `md.0`. Only its metadata is read, so `inspect` reports variables, types, shapes, steps, block counts, min/max and attributes, while `select` and `stats` are refused with a pointer to `run_script` with the `adios2` Python package or `bpls -d`. Single-file BP3, big-endian outputs and older BP5 metadata layouts are refused the same way ([zarr.ts](../../packages/scidata/src/zarr.ts), [adios2.ts](../../packages/scidata/src/adios2.ts)).

- `inspect` lists groups, variables (dtype, shape, unlimited dimensions as `null` in `maxshape`, named dimensions), global and per-variable attributes with a `cf` block for `units`, `long_name`, `standard_name`, `_FillValue`, `missing_value`, `scale_factor`, `add_offset`, `calendar`, `valid_min`, `valid_max`, `valid_range` and `coordinates`, plus layout, chunk shape, the filter pipeline with deflate level, and uncompressed size. NetCDF-4 files report `format: "netcdf"` with their dimensions, and the netCDF library's own bookkeeping attributes are hidden. Classic NetCDF also reports each variable's exact on-disk size; HDF5 reports `storageBytes: null`, because the bundled reader exposes no storage size. Parquet pages compressed with SNAPPY, GZIP, ZSTD or BROTLI are decoded; other codecs such as LZ4 are refused with the column named. Parquet reports rows, the schema with physical and logical types, per-column codecs and compressed and uncompressed sizes, row groups, and the footer statistics folded across row groups (min, max, null count, and how many row groups carried them). Nothing is scanned. A result past 28 KiB drops attributes to the `cf` block and a count, then lists fewer variables, and says so.
- `select` reads a hyperslab. With `count` omitted it returns the first 200 elements in row-major order, fewer if their values render past 24 KiB, and marks the result truncated. An explicit `count` above 2000 elements, or one whose values render past 24 KiB, is refused with `selection-too-large`. Parquet selects a row window (`offset`, `limit` up to 1000, `columns`, optional `where`) and cuts rows to 24 KiB, saying so. Values are raw as stored: `scale_factor` and `add_offset` are not applied and fill values are not masked. Float32 values print at float32 precision; integers past 2^53 and non-finite values are `$literal`; classic NetCDF `char` variables are joined into strings along their last dimension.
- `stats` on an HDF5, NetCDF or Zarr variable reports `min`, `max`, `mean`, population `std`, and `validCount`, `nanCount`, `infCount`, `fillCount` and `missingValueCount` over the selection. `argmin` and `argmax` give the absolute dataset index of the first `min` and `max` in reading order, one entry per dimension, or `null` when no value is valid. It reads 8 MiB slabs, chunk by chunk for chunked HDF5 data, and stops before `max_bytes` or after 60 s with `complete: false`, `stoppedBy` and the elements actually covered. With `scale_factor` or `add_offset`, an `unpacked` block repeats the summary in unpacked units. Fill and missing values come only from the `_FillValue` and `missing_value` attributes, so an HDF5 dataset-creation fill value (h5py `fillvalue=`) is not counted. On Parquet, `stats` runs the tabular query engine described above rather than returning `argmin`, `argmax` or a row window.

```text
gateway(op="call", capability="data", args={op: "inspect", path: "results.csv", max_rows: null})
gateway(op="call", capability="data", args={op: "stats", path: "orders.csv", group_by: ["Region"], aggregates: ["count", "sum:Sales"], order_by: "-sum:Sales"})
gateway(op="call", capability="data", args={op: "stats", path: "workbook.xlsx", table: "Orders", where: {"Status": "Returned"}, aggregates: ["count"]})
gateway(op="call", capability="data", args={op: "select", path: "results.json", pointer: "/runs/0"})
gateway(op="call", capability="data", args={op: "select", path: "runs.db", sql: "SELECT host, sum(bytes) FROM runs GROUP BY host"})
gateway(op="call", capability="data", args={op: "inspect", path: "climate.nc", variable: "tas"})
gateway(op="call", capability="data", args={op: "select", path: "sim.h5", variable: "fields/pressure", start: [0, 0], count: [4, 10], stride: [10, 5]})
gateway(op="call", capability="data", args={op: "stats", path: "sim.h5", variable: "fields/pressure", max_bytes: 1073741824})
```

## store: keep results and datasets outside the working tree

The `store` capability, reached through the gateway, keeps a project's results and datasets outside the working tree. The main session, its workers and the project's linked worktrees share one store. A tag is a named container and a blob is a named file in it; a reference takes the form `<tag>:<blob>`, such as `results:summary.parquet`. Sources: [surface.ts](../../src/tools/store/surface.ts), [store-tool.ts](../../src/tools/store/store-tool.ts), `src/domains/store/`.

| Op | Arguments | What it does |
| --- | --- | --- |
| `tags` | none | Lists the project's tags. |
| `create` | `tag`, `description`, `class` | Creates a tag. `class` is `input`, `output` (the default), `cache` or `archive`. |
| `list` | `tag`, `pattern`, `offset`, `limit` | Lists a tag's blobs. `pattern` is a regular expression matched against the whole blob name, at most 256 characters, with no backreferences and no quantified group that contains another quantifier; `limit` defaults to 100, at most 500. |
| `stat` | `tag`, `blob` | Reports what PanCode recorded (size, hash, producing script and inputs) and drift: `none`, `changed`, `missing` or `unrecorded`. |
| `get` | `tag`, `blob` | Returns the path of a read-only copy to pass unchanged to `data`, `read`, `run_script` (in `args` and `inputs`) or an MCP tool. Reading that path does not ask, and writing it does not change the stored blob. |
| `put` | `tag`, `path`, `blob`, `note`, `derived_from` | Copies a workspace file into the tag, named after its basename unless `blob` is given, and records where it came from. When a `run_script` run produced the file, the record keeps its script hash, redacted arguments and declared inputs, so provenance outlives the run-record sweep; an input that was a store blob is named by its `<tag>:<blob>` and sha256. |
| `note` | `tag`, `blob`, `note`, `derived_from` | Adds a remark to a blob's record. `derived_from` lists the `<tag>:<blob>` refs the blob was made from. |
| `remove` | `tag`, `blob` | Removes a blob. |

Every blob keeps a write-once history of its puts, notes and removals. `ref: "<tag>:<blob>"` is accepted in place of `tag` and `blob`, and `file` or `file_path` in place of `path`.

Admission is per op. `tags`, `list`, `stat` and `get` are reads. `create`, `put` and `note` are writes, judged at their real target in PanCode's data directory. `remove` asks, and so does a `put` that would replace an existing blob, because the store keeps no earlier versions of a blob and no snapshot covers it; both approval reasons name the blob. The gateway's `describe` of `store` states each op's authority. A `put` source is held to the workspace, the read scope and the path policy. Dispatched workers can read the store, and may `put` and `note` only into the tags their dispatch grants ([fleet-dispatch.md](fleet-dispatch.md#store-tag-grants)); the built-in coder, researcher and scout workers have `store` and `data` without extra setup.

The store lives at `<dataDir>/store/projects/<key>/tags/`, keyed by the main checkout's real path, and `pancode reset --data`, `reset --all` and `uninstall` without `--keep-data` remove it with the data root for good. A worker on a fleet host sees that host's own store, and `put` copies bytes rather than linking. Store files are owner-only: blobs and records are 0600 and directories 0700. [The store](panstore.md) page describes it, and its known limits are under [Limits](panstore.md#limits).

## grep: search file contents with ripgrep

Search a file or directory with ripgrep, or a bounded pure-Node fallback. Source: [grep.ts](../../src/tools/grep.ts).

| Argument | Contract |
| --- | --- |
| `pattern` | Required; regex by default. |
| `path` | File/directory, default `.`. |
| `mode` | `content` (default, paths/lines), `files`, or `count`. |
| `glob` | Optional file filter. |
| `ignore_case`, `literal` | Optional booleans; fixed-text matching when literal. |
| `context` | Optional non-negative lines per match (default 0), content mode only. |
| `limit` | Maximum matches, default 100. |
| `include_ignored` | Also include gitignored/generated paths. |

Native rg honors `.gitignore`; both implementations always exclude `.git`, `.fallow`, and `.pancode`, and exclude generated directories such as `node_modules`, `dist`, `build`, `coverage`, `target`, `.venv`, `.next`, `.cache`, `.pytest_cache`, and `.turbo`. `include_ignored=true` lifts gitignore/generated exclusions, not internal ones. Explicitly searching inside an excluded directory works. The fallback does not parse `.gitignore`, so native/fallback results can differ; result details disclose the path.

Content renders `path:line: text`; context uses `path-line- text`. Lines over 500 chars are cut. A match in a line longer than 1 MiB, as in a minified bundle, is omitted, and the result says how many were. Limits yield `next: limit=<2x>`; byte caps are 16 KiB content, 8 KiB files/count, with full offload and a `mode=files` hint for content. Searches stop after 30s and retain partial results. `details.search` reports completeness, reason (`timeout`, `errors`, `limit`, `cancelled`), and bounded skipped-path diagnostics. Invalid patterns error; recoverable native errors may retain matches. Invalid UTF-8 bytes render as U+FFFD.

Use `mode=files` to map breadth, `count` to size a sweep, then read relevant lines.

```text
grep(pattern="finalizeObservation", path="src", mode="files")
grep(pattern="TODO|FIXME", path="src/tools", context=2, limit=50)
```

## find: locate files and directories by glob pattern

Locate paths using fd or a bounded dirent fallback. Source: [find.ts](../../src/tools/find.ts).

| Argument | Contract |
| --- | --- |
| `pattern` | Required glob: `*`, `**`, `?`, `[abc]`. A bare filename pattern matches any depth; slash patterns match root-relative paths and auto-prefix `**/` unless anchored. |
| `path` | Search directory, default `.`. |
| `order` | `path` (default) or `mtime` (newest first). |
| `limit` | Maximum results, default 500. |
| `include_ignored` | Same visibility rules as grep; see [grep](#grep-search-file-contents-with-ripgrep). |

Results are search-root-relative; directories end in `/`. `mtime` gathers at most `max(4 * limit, 2000)` candidates before stat/sort, so ordering is approximate when capped; details report the cap. Neither implementation follows symlinked directories. The fallback counts symlink skips; fd reports that it cannot count them. Native/fallback glob behavior may differ.

Limit gives `next: limit=<2x>`; the 8 KiB byte cap offloads the complete list. A 30s timeout returns partial paths and search diagnostics like grep. Use `mtime` with a small limit for recent files.

```text
find(pattern="*.test.ts", path="tests")
find(pattern="*", path="src/tools", order="mtime", limit=10)
```

## ls: list one directory

Lists one directory without recursion. Source: [ls.ts](../../src/tools/ls.ts).

| Argument | Contract |
| --- | --- |
| `path` | Directory, default `.`. |
| `limit` | Maximum entries, default 500. |

Entries include dotfiles, sort case-insensitively, and mark directories with `/`. No ignore policy applies. Symlinks display their target or a broken marker. Uninspectable entries stay visible and `details.skipped` counts failures. Selection retains the requested alphabetical prefix in O(limit) memory but still enumerates the directory. Empty directories return `(empty directory)`; a reached limit gives `next: limit=<2x>`, and an 8 KiB output cut offloads the listing.

Use ls to orient in one directory, find for recursive matching.

```text
ls(path="src/tools")
```

## count: words, lines and bytes of one file

Counts a file without reading it into context. Source: [count.ts](../../src/tools/count.ts). Read class; parallel.

| Argument | Contract |
| --- | --- |
| `path` | File to count. A directory is refused. |

Returns `<path>: <words> words, <lines> lines, <bytes> bytes`. Words are runs of non-whitespace, as `wc -w` counts them, and a last line without a trailing newline still counts as a line. The file is streamed, so a large one is counted in bounded memory. `count` is held to the same workspace scope, path policy and information-flow rules as `read`. It exists for a delegated worker without `bash` that must check its length against a budget; a prompt template lists it in `delegated-tools` ([tool ceilings](extensions-and-sharing.md#prompt-template-tool-ceilings)).

This tool measures one regular file only. It does not scan directories,
expand globs, infer a document's rendered length or apply extension-specific
word rules. Its read action and workspace path boundary are the contract
enforced by [count.ts](../../src/tools/count.ts),
[read-scope.ts](../../src/domains/safety/read-scope.ts) and
[information-flow.ts](../../src/domains/safety/information-flow.ts). On a
surface that already has `bash`, `surfaceToolPlacement` leaves the schema
behind the gateway; a worker without `bash` receives it directly so a
writer/verifier recipe can measure its own output. The tool is still
subject to the session and worker tool ceiling.

```text
count(path="paper/sections/introduction.tex")
```

## credential_present: check environment or file for a credential key

Checks whether a credential key is present in the process environment or an env-style file (like `.env`) without ever returning the value of the credential. Source: [credential-present.ts](../../src/tools/credential-present.ts). Read class; parallel.

Arguments:

- `name` (required). Credential key name, e.g. `OPENAI_API_KEY`. Must match `[A-Za-z_][A-Za-z0-9_]*`.
- `source` (optional). One of `auto`, `environment` (or `env`), or `file`. Default `auto`.
  - `auto`: Checks the process environment, and checks the env-style file if `file` is supplied.
  - `environment`/`env`: Checks only the process environment.
  - `file`: Checks only the env-style file.
- `file` (optional). Env-style file path to check, e.g. `.env`.

Returns a JSON presence summary mapping containing:
- `name`: The checked credential key name.
- `present`: Boolean indicating if the credential is found in any checked source.
- `source`: The source that matched (`environment`, `file`, `both`, or `none`).
- `checked`: Array listing the sources actually checked (`environment` and/or `file`).
- `file`: The env-style file path checked, if applicable.
- `fileMissing`: True if the file path was specified but does not exist.

```text
gateway(op="call", capability="credential_present", args={name: "OPENAI_API_KEY"})
gateway(op="call", capability="credential_present", args={name: "MY_SECRET_KEY", source: "file", file: ".env"})
```

## dispatch: run bounded tasks on fleet agents

Runs one task or a batch on configured fleet agents. Source: [`src/tools/dispatch.ts`](../../src/tools/dispatch.ts), [`src/tools/dispatch-schema.ts`](../../src/tools/dispatch-schema.ts), and [`src/tools/dispatch-types.ts`](../../src/tools/dispatch-types.ts).

| Argument | Contract |
| --- | --- |
| `list` | Return the agent catalog instead of dispatching. Its text, like the tool's description, opens with the job table. |
| `from_scout` | `{run_id, run_digest}` only; compiles a terminal Scout run's split result into an approval-gated dependency plan. `run_digest` is the sha256 run digest the Scout result names. |
| `task` / `tasks` | Supply exactly one. `task` is one assignment; `tasks` is an array of strings or task objects. A task object may set `context`, `briefing`, `agent`, `route`, `host`, `intent`, `gate`, `budget`, `worktree`, `tags`, `record`, or `result_summary_max_bytes`; each overrides the batch default. |
| `mode` | `parallel` (default), `sequential`, `pipeline` (each task receives prior output), `compete` (candidates run in scratch worktrees for a judge), or `council` (members answer the same task). A singular ordinary task uses the sequential path. |
| `roster` / `members` | Council only; provide exactly one. `roster` names a configured `fleet.rosters` entry; `members` supplies 2–5 `{label?,route?,agent?}` entries (`route` is a target string or fallback list). |
| `synthesis`, `rounds`, `judge` | Council synthesis is `none` (default), `judge`, or `vote`; rounds are 1–3 (default 1). `judge` may set `agent`, `route` and `host`; it is also used by `compete`, where the judge agent defaults to `verifier`. A council's synthesis judge defaults to `oracle`, or to `researcher` when the call's own agent is `oracle`, so by default the judge is never the call's own recipe. Set `judge.agent` to choose another. |
| `candidates`, `apply_winner` | Compete only; `candidates` is a count of 2–4 (default 2) or a list of route target strings or `{route?, host?}` objects, one per candidate. `judge` is a read-only ranker; `apply_winner` merges `{branch,cwd?}` from a preserved winner after approval. |
| `writers`, `worktree`, `apply` | `writers:1` serializes writers while reads run concurrently. `worktree:true` isolates a singular writer; `apply` is `merge` (default) or `preserve` and requires a worktree. |
| `detach` | Parallel fan-out only; returns durable `batch_id` and `assignmentIds` while workers continue. Use `monitor`/`steer`, then `collect` before final synthesis. |
| `review` | One task only; optional bool or `{reviewer?,max_cycles?,host?,route?}`; read-only pass/fail/revise review by `review.reviewer`, which defaults to the builtin `reviewer` (to `verifier` when this install has no `reviewer`) and never to the builder's agent, cycles default 2 (max 4). |
| `agent`, `persona`, `tool_profile` | Batch defaults. There is no default recipe: an omitted agent, or `auto`, takes the recipe of the task's row in the [job table](fleet-dispatch.md#job-table-and-the-reviewer-recipe). Declared `write_roots` or `expected_outputs`, `review` or compete turn a read job into `implement` (`coder`), and `write_roots: []` with `expected_outputs` absent or empty turns a writing job into `inspect` (`scout`). A council's members default to `scout`. Persona max 8000 chars; profiles are `minimal-local`, `science-local`, `full-agent`. |
| `context` | Parent history: `isolated` (default), `fork` (full native transcript), or `splice` (selected text). Fork/splice `max_tokens` 256–262144; splice takes 1–64 `paths` or `refs`, each 1–4096 chars (`tool:<id>` or `message:<index>`). Per-task override supported. |
| `route`, `host`, `cwd` | Top-level route (`connection[/model][:thinking]`, `acp:<peerId>`, `main`, `off`, or a fallback list), host (fleet host id or fallback list) and working-directory defaults. A task object may override `route` and `host`. This is how a one-off request for a named connection or model runs: the coordinator passes `route` here and never edits routing settings. |
| `routing` | Hard bounds: positive `maxCostUsd`, positive `deadlineMs`, and `requiredCapabilities`. |
| `timeout_ms` | Abort the whole dispatch after this duration; remaining sequential tasks are skipped. |
| `briefing` | Optional parent context, not a task or worker instruction; trimmed, max 12,000 UTF-8 bytes, and recorded as byte/hash provenance. A task-level briefing overrides the batch value. |
| `intent` | Top-level or task-level `{read_roots, write_roots, relevant_paths, expected_outputs, verification}` scope. Path arrays allow up to 32 entries. `verification` is an array of up to 8 `{check,timeout_ms?}` entries using only check IDs `verify` can run: package scripts, project catalog entries and available [derived checks](#derived-checks). An unknown ID is refused with the available IDs named, and a single object, shell command, or invented label such as `test suite` is refused. Paths normalize repository-relative, and `expected_outputs` are file paths, never `.` or an action such as commit; task intent can narrow, not widen, the top-level ceiling. Parallel write roots must be disjoint; expected outputs do not confine access. A read-only `scout` task may name one absolute directory in `read_roots` to inspect a checkout outside the workspace, after the operator approves that root for the run; headless runs refuse it with `external_read_approval_required`. Any other task that works in its own workspace may list absolute directories outside it in `read_roots` as a read-only grant: its worker may read them and never write them, and a system tree, the home directory, a credential store or an ancestor of the workspace is refused. See [typed dispatch intent](../architecture/dispatch-typed-intent.md#67-external-scout-read) and [granted read roots](../architecture/dispatch-typed-intent.md#68-granted-read-roots). |
| `gate` | Shorthand for `intent.verification=[{check: gate}]`; refused when both forms are supplied. |
| `budget`, `max_output_bytes`, `result_summary_max_bytes` | Budget is `{toolCalls>=1,retryRevision?}`; `retryRevision` uses the same field. They are estimates, but a native worker stops at a hard tool-call ceiling, which in the default advisory mode is never below the phase's `toolCalls` (`retryRevision.toolCalls` on a retry or review revision). Requests are not range-checked, but an estimate above `fleet.limits.toolCallsPerRun` is held at that cap with a `global-cap-clamp` reason, so a larger `toolCalls` can raise the ceiling above a recipe's maximum and never above the cap ([budget admission](fleet-dispatch.md#worker-prompt-and-budget-admission)). Without `max_output_bytes` each run returns a compact form: its key facts, trust or verdict line, evidence notices, and its answer up to the run's answer budget (12,000 bytes shared equally across the batch, at least 2,000 each, told to the worker), a cut one naming `monitor(mode="answer", run_id=...)` for the whole answer. Setting `max_output_bytes` returns each run's full answer within that many bytes in total (20000 when the value is not a positive number). Inline summary defaults to 16384 bytes; mutation-report workers accept 1–32768, with per-task override. Explicit mutation summary limits on other steps are refused. |

`tasks` accepts a JSON-string array, single object, or bare string. The result is batch-shaped even for one task: `details` carries `assignmentIds`, counts, and `runs[]`; each run distinguishes `assignmentId` from terminal `runId`, and includes verification and run-integrity status. There is no `runIds` alias. Any nonzero terminal attempt makes the call fail with the same summary.

Run integrity, worker evidence, orchestrator verification, parent briefing, and rendered project context are separate facts. A zero exit alone is not a deliverable: native and ACP workers need nonempty final output. A `verifier-report` run whose own verdict is fail, with no executed check behind the failure, is labeled `review verdict: fail (N findings)` rather than as a failed validation. Treat worker prose as advisory until you inspect its settled run record or verify the stated result. For detached batches, `wait` observes; `collect` closes the batch and resolves each assignment to its terminal attempt. See [Fleet dispatch](fleet-dispatch.md) for run record and verification workflows.

Before admission, a normalize stage rewrites a few admissible shapes into their canonical form instead of refusing them, and each rewrite puts one `[dispatch normalize]` line at the top of the result ([The normalize stage](fleet-dispatch.md#the-normalize-stage)).

### Compact schema in the main session

The main session attaches a compact schema (`coordinatorDispatchParameters` in [dispatch-schema.ts](../../src/tools/dispatch-schema.ts)) instead of the canonical one, so the permanent surface stays small. Its fields are `host`, `route`, `list`, `agent`, `task`, `tasks` (strings, or objects with `host`, `route`, `agent`, `task`, `briefing`, `intent`), `intent` (`read_roots`, `write_roots`, `expected_outputs`, `verification`), `briefing`, `mode`, `worktree` (`false` is the same as omitted), `apply` (`merge` or `preserve`, with `worktree`) and `detach`. `mode` is a plain string there so the compete and council modes that `describe` teaches are not refused by the compact schema, and its description points the model at describe. `gateway(op="describe", capability="dispatch")` returns the attached schema as `parameters` and the canonical fields the attached schema omits, plus the canonical `mode`, as `advanced`. Canonical validation checks every call whichever schema the model saw.

The canonical schema is composed once per session from the fleet. The council block (`roster`, `members`, `synthesis`, `rounds`) is advertised only when `fleet.rosters` names at least one roster. The compete block (`candidates`, `judge`, `apply_winner`) is always advertised. Admission reads every field regardless, so a call that sends a field the schema did not advertise is still honored.

A one-off route belongs on the call's `route` field. Persistent fleet routing is operator-owned: a `configure_pancode` apply or rollback that changes `routes` or `routeSets` at project or user scope (or `session` `main`/`side`/`judge`/`use`, or any `thread` route) asks the operator on an approval card at both `default` and `yolo` (auto-denying when unattended), while headless and read-only runs only propose it. See [configure_pancode](#configurepancode-propose-pancode-settings-and-connections-with-an-approved-diff).

```text
dispatch(list=true)
dispatch(agent="debugger", task="Check the dispatch run record contract", intent={read_roots: ["src/domains/dispatch/"]})
dispatch(tasks=[{agent: "coder", task: "Fix the admission test", intent: {write_roots: ["tests/contracts/"], expected_outputs: ["tests/contracts/admission.test.ts"], verification: [{check: "test"}]}}], mode="parallel", detach=true)
```

## verify: run declared verification checks

One entry point for listing/running declared checks and validating frontend artifacts. Sources: [`src/tools/verify/`](../../src/tools/verify/index.ts), [`src/cli/verifiers.ts`](../../src/cli/verifiers.ts).

Projects can declare [quality policies](quality-policy.md) in `.pancode/quality.yaml` to require named checks for changed paths. Listing includes the policy; complete check invocations record source, policy, and declaration snapshots in `details.quality`. The completion assessment reports missing, failed, or stale requirements and records structured findings in the completion audit.

| Argument | Contract |
| --- | --- |
| `check` | Omit or pass an empty string to list; otherwise a catalog ID, verification-family package script, derived check ID, or `frontend`. A bare family word (`test`, `lint`, `check`, `typecheck`, `format`, `build`, `ci`) that no package script declares resolves to the one derived check tagged with it. |
| `path` | `frontend` only: required HTML/CSS/JavaScript file inside the workspace. |
| `args` | Package scripts: string array appended after `--`. Derived test runners: appended to the runner argv (`python -m unittest <args>` replaces discovery). Make targets and CI scripts refuse arguments. JSON-encoded arrays are also parsed. Catalog argv cannot be overridden. |
| `browser` | `frontend` only: `auto` (default), `required`, or `off`. |
| `cwd` | Package scripts only. Sets package discovery/working directory; the catalog is always loaded at the session workspace root and uses its declared `cwd`. |
| `timeout_ms` | Package scripts, derived checks and frontend; default 120000 ms. Catalog checks use `timeoutMs`. |
| `max_output_bytes` | Package scripts and frontend; default 600000 bytes. Catalog checks retain the safe-exec cap. |
| `unsandboxed` | Optional boolean. At `default`, run the check outside the main-session sandbox, only after it failed because of the sandbox; the call is reviewed like `bash` with `unsandboxed: true`. |

Listing groups package and catalog providers under `{id, description, command, cwd, timeoutMs, tags, source}`. Package scripts must match `test`, `lint`, `build`, `typecheck`, `check`, `format`, or `ci`, optionally followed by `:`, `.`, or `-` plus a suffix. They run as `npm run <script>` without a shell. Passing checks print the executed command and exit 0 (`verify: <argv> passed (exit 0)`). When a checker worker with dispatched task gates calls `verify` by an unqualified package script name whose resolved argv matches a runnable declared gate element for element, `verify` resolves that exact declared gate rather than running a separate script. Script execution follows the [bash safety policy](#bash-run-a-shell-command). A check's command runs project code, so at `default` the main session runs every check that runs a command inside the main-session sandbox when the host has a backend, exactly as it runs `bash`; see [Containment at default](../architecture/safety-model.md#containment-at-default).

In a workspace that declares and derives no check and where no task gate applies, `verify` returns an error marked `noChecksDeclared`, so it never reads as a pass; the TUI row ends on `no checks declared` and the desktop card says `No checks declared` in a neutral tone rather than as a failure.

### Derived checks

When a repository declares its checks outside `package.json`, `verify` derives them at call time from the files it already has, without writing a catalog. Sources: [`toolchain-checks.ts`](../../src/tools/verify/toolchain-checks.ts), [`resolve.ts`](../../src/tools/verify/resolve.ts).

| ID | Derived from | Runs |
| --- | --- | --- |
| `python-pytest` | `[tool.pytest.ini_options]`, `pytest.ini`, `setup.cfg [tool:pytest]`, a `conftest.py`, or pytest in a dependency list | `python -m pytest` |
| `python-unittest` | `tests/` or `test/` holding `test*.py` or `*_test.py` modules when pytest is not configured | `python -m unittest discover -s tests` |
| `python-tox`, `python-nox`, `python-<entry>` | tox/nox configuration, verification-family `[project.scripts]` entries | the runner or entry point |
| `cargo-test`, `go-test`, `cmake-test-<preset>` | `Cargo.toml`, `go.mod`, `CMakePresets.json` test presets | `cargo test`, `go test ./...`, `ctest --preset <name>` |
| `make-<target>`, `just-<recipe>` | Makefile and justfile targets named `test`, `lint`, `check`, `typecheck`, `format`, `build` or `ci` (with suffixes) | `make <target>`, `just <recipe>` |
| `ci-<script>` | a CI step that runs a repository script directly, such as `run: scripts/gate.sh` or `run: sh scripts/gate.sh` | the step's argv |

Python entries resolve their interpreter once per derivation, so every Python check in a listing uses the same one. A `uv.lock` at the root prefixes each runner with `uv run --no-sync` when a `.venv` exists, because a bare `python` does not see the uv project environment and a bare `uv run` may provision dependencies. A uv project without `.venv` is refused as needing provisioning: the entry is listed as `needs-provisioning` and names `uv sync` as the operator's command, and `verify` runs nothing for it. Without `uv.lock` the interpreter is `.venv/bin/python` when that exists, then `$VIRTUAL_ENV/bin/python`, then the first executable `python` or `python3` on the worker `PATH`. When none resolves, the entries are `unavailable`. A package script or catalog entry with the same ID wins, and identical argv is listed once. The listing prints each derived argv. When nothing is declared or derivable, the listing and the refusal of a named check name every source read, say that no checks declared is a fact about the workspace rather than a limitation, and direct the agent to run a documented test command through `bash`. Both carry `details.noChecksDeclared`, and the [finish contract](../architecture/safety-model.md) settles a changed turn on that receipt without asking for a limitation; a worker under a dispatched task gate gets the gate's fallback instead and no such marker. A check string that names no declared or derived check runs nothing.

A check that cannot start is reported as `unavailable`, with `judgement.execution` set to `unavailable` and `validation` to `not-run`. That covers a runner `verify` refuses up front (`needs-provisioning`, no interpreter) and a startup failure such as a missing executable, a sandbox refusal or a missing `pytest`, `tox` or `nox` module. The result tells the agent that rerunning the entry with other arguments or a different cwd cannot help. In a worker run the loop guard enforces that: a second `verify` call for the same check in the run is blocked, and the worker reports the limitation instead of retrying.

Two startup failures stay retryable, because installing the missing tool fixes them: a check whose first program the shell reports as not found (exit `127`), and a package script whose Node launcher cannot find a package that `package.json` declares in `dependencies` or `devDependencies`. For a package script the first program is read from the script itself, up to its first `&&`. Both are `unavailable` and `not-run` with `recoverable: true`, so the run lists the check as unverified rather than failed, and the loop guard admits a retry once the tool is set up. The same command run through `bash` is still judged by its exit status.

A runner's usage error is the exception, because other arguments can help. `verify` refuses a `python -m unittest` argument the runner would reject before it starts anything (`verify: check '<id>' runs ..., which does not accept '<arg>'; nothing ran`, with the accepted forms). A unittest run that exits 2 on its own usage error is sealed `unavailable` and `not-run` with `usageError: true`, never as a failed check, and a corrected retry is admitted. A check that could not run is not a failed validation: a worker's report of it does not hold the merge or compromise the run, and a headless run lists it in `unverified` as `not run: verify <id> <args>`.

### Skipped declaration files

Discovery reads declaration files without blocking on them, so a named pipe at `Makefile` cannot stall `verify` past `timeout_ms`. It opens each file nonblocking and requires a regular file of at most 1 MiB (`DECLARED_FILE_CAP_BYTES`) whose real path stays inside the workspace root. A file that exists but fails that test, or is malformed (invalid JSON in `package.json`, invalid TOML in `pyproject.toml` or `Cargo.toml`), is skipped rather than aborting discovery. The skip is named as `<file>: <reason>; <kind> discovery skipped.`, for example `package.json: resolves outside the workspace root to <path>; package script discovery skipped.` Both the check listing and the refusal that follows a discovery with nothing declared carry those lines under `Skipped during discovery:`. A `package.json` read that fails when a check runs names the file in its error.

### Changed test files

A fleet loop's `check` step without an explicit gate runs, after the registered command, the test files that its workspace-scoped ancestor steps changed, each through the project's own runner. A failure fails the check and feeds the repair loop. See [Fleet dispatch](fleet-dispatch.md) for the loop. `resolveTestFileChecks` in [verify-test-files.ts](../../src/domains/dispatch/verify-test-files.ts) picks the runner without guessing an installed one.

- A path counts as a test file when it matches `test*.py`, `test_*.<ext>`, `*.test.<ext>`, `*_test.<ext>`, `*.spec.<ext>` or `*_spec.<ext>`, is a JavaScript or TypeScript file under `__tests__/`, or is a Rust file under `tests/`.
- The runner root is the nearest ancestor directory holding `package.json`, `pyproject.toml`, `go.mod` or `Cargo.toml`, stopping at the workspace root.
- Declared checks are tried first. A package script or catalog `command` check whose argv is `node --test`, `tsx --test`, `jest` or `vitest` runs JavaScript and TypeScript test files (`jest` gets `--runTestsByPath`, and `vitest` gets `--run` unless the argv already has `run`; both get `--passWithNoTests=false`, so a targeted run that collects no test fails instead of passing). One whose argv names `pytest` or `unittest` runs Python test files. A package script that wraps `unittest` is not used for a single file.
- Otherwise the derived checks apply: `python-pytest` or `python-unittest` for Python, `go-test` for `_test.go` files (run on the file's package directory), and `cargo-test` for Rust files.
- Any other runner yields the note `Changed test <path>: no recognizable project runner; retained the declared check only for this file.` and only the registered command runs.
- When the project's JavaScript test script filters tests (for example with a name pattern or shard) so that a targeted run cannot guarantee the file runs, the changed test is not run and the check fails. The message asks for a plain unfiltered test script or a check gate rather than a loosened script.
- When the runner for a changed test is known but cannot start, such as a derived Python runner that needs provisioning, the test is not run and the check fails. The message names the runner, the reason and any operator provisioning command, and the loop does not attempt a repair because no edit can make the runner start.
- Identical runner and argv pairs run once. Each changed-test run is bounded by the time left in the registered command's timeout, and a nonzero exit fails the check.

### Task gates in a checker worker

A dispatched checker, a worker whose result is a verifier or debugger report (the `verifier` and `debugger` recipes), has no shell. Each task line `check: <command>` and each inline code span in its task that reads as one plain command becomes a check it can run as `verify(check="gate-1")`, `gate-2` and so on, or by the command's exact text. A `check:` line always declares a command, so a line that is not one is refused with the reason; task prose is never scanned for commands. Source: [task-gates.ts](../../src/tools/verify/task-gates.ts). No other role and no main session gets these checks.

- A task declares at most 8 gates. A span is at most 400 characters and parses as one plain command; a quoted argument stays one word, because the safety scan judges the argv shell-quoted, and a word holding a control character is refused. Fenced code blocks are not read. A one-word inline span counts only for `pytest`, `tox`, `nox`, `make`, `ctest`, `ninja`, `just`, `mypy` and `ruff`.
- A span that starts with an environment assignment, or with a program that changes Git or the file tree, reaches the network or wraps another command (`git`, `sudo`, `env`, `xargs`, `rm`, `mv`, `cp`, `curl`, `ssh`, `bash`, `sh` and similar), is not a gate. Calling it by its text returns the reason.
- A gate runs from the workspace root with no extra arguments. `timeout_ms` can shorten its time limit and is capped at 600000 ms.
- A gate gets the admission `bash` would give the same command. One that `bash` would run contained runs in the same sandbox. When the worker's OS sandbox confines every write to its own write roots, a gate whose source hides its paths (a `python3 -c` check) runs there, as main `bash` runs it at default; that applies to the hidden-content ask only. A gate `bash` would ask about for any other reason never runs, and the refusal tells the worker to report it unverified with the reason. In a `--read-only` checker run a gate executes inside a sandbox that writes nothing.

### Project verifier catalog

Commit `.pancode/verifiers.yaml` to declare exact argv checks. Declaration makes a check available; normal execution safety policy still applies.

```yaml
version: 2
checks:
  - id: rust-workspace
    description: Run Rust workspace tests
    command: [cargo, test, --workspace]
    cwd: .
    timeoutMs: 600000
    tags: [rust, test]
  - id: grid-metadata
    description: Compare regional grid statistics
    kind: numeric-compare
    command: [python, tools/grid_stats.py, out/region_west.nc]
    reference: tests/reference/region_west.json
    tolerance: {relative: 1.0e-6, ulp: 4}
    cwd: .
    timeoutMs: 120000
    tags: [scientific, netcdf]
  - id: solver-time
    description: Bound solver wall time
    kind: perf-budget
    command: [python, tools/solve.py, --small]
    budget: {wallTimeMs: 30000, tolerance: {relative: 0.25}}
    cwd: .
    timeoutMs: 600000
    tags: [scientific, performance]
  - id: temperature-analysis
    description: Reproduce the temperature analysis from pinned raw data
    kind: reproduce
    command: [python, analysis.py]
    inputs:
      - {path: data/raw.csv, sha256: c2baa1a4b19d6061c8cb910723d7e1dbd45e6ca4a1103a0e995a0a1f45826ed3}
    environment: worktree
    seed: {env: ANALYSIS_SEED, value: "1234"}
    compare: twice
    tolerance: {relative: 1.0e-12}
    units: {mean_temp: K}
    shapes: {histogram: [5], moments: [2, 3]}
    cwd: .
    timeoutMs: 60000
    tags: [scientific]
```

Version 1 remains readable and means `kind: command`; version 2 adds `numeric-compare`, `perf-budget` and `reproduce`. Required core fields are `id`, `description`, `command`, `cwd`, `timeoutMs`, and `tags`. Unknown fields and duplicate IDs fail closed; YAML aliases are disabled.

| Kind | Contract |
| --- | --- |
| `command` | Passes on exit code zero. |
| `numeric-compare` | Compare stdout JSON object `string -> number or number[]` with a repository-relative `reference` JSON file of the same shape. `tolerance` requires finite, non-negative `relative`, `absolute`, or `ulp`; `combine: all` (default) requires every named bound, `any` requires at least one. Optional `keys: {<key>: {relative?, absolute?, ulp?, combine?}}` gives a key its own bounds and combine rule in place of the check-level ones; an entry naming a key the reference lacks fails. Missing keys and unequal array lengths fail. A reference with no keys, or a key whose arrays are both empty, is unjudgeable and fails. `nonFinite: fail` (default) rejects non-finite pairs; `match` accepts NaN/NaN and same-signed infinities. `ulp` is an integer up to 9007199254740991. Relative error against zero passes only on equality. Optional `inputs` lists up to 64 repository-relative files the command reads; each is hashed before the run, an unreadable one fails the check before it runs, and one that changed by the end of the run fails it. Optional `seed: {env, value}` is set in every run's environment. Optional `provenance` and `repeat` (below the table) apply too. |
| `perf-budget` | Compare measured wall time with exactly one of `budget: {wallTimeMs, tolerance?: {relative}}` or a repository-relative `baseline`. Relative tolerance is non-negative fractional headroom. `verifiers baseline <id>` records a successful run. |
| `reproduce` | Rerun an analysis from pinned inputs in a clean environment and judge its metrics. Required: `inputs` (repository-relative files, each with a lowercase hex `sha256`), `compare` (`twice` or `{reference: <path>}`), and `tolerance` (the `numeric-compare` tolerance object). Optional: `environment`, `seed: {env, value}`, `units` (metric to units string), `shapes` (metric to shape array, `[]` for a scalar), `provenance` and `repeat`. Details follow the table. |

| Field | Constraint |
| --- | --- |
| `id` | `[a-z0-9][a-z0-9._:-]*`, at most 64 bytes; `frontend` is reserved. |
| `description` | Trimmed, single line; at most 512 bytes. |
| `command` | Nonempty argv, at most 64 entries and 4096 bytes per entry. No shell command strings or shell executables (`bash`, `cmd`, `command.com`, `dash`, `fish`, `ksh`, `powershell`, `pwsh`, `sh`, `tcsh`, `zsh`). |
| `cwd` | Existing repository-relative directory, at most 512 bytes; absolute paths, parent escapes, and symlink escapes fail. |
| `timeoutMs` | Integer from 1 to 900000. |
| `tags` | Up to 16 unique tags matching `[a-z0-9][a-z0-9._-]*`, at most 32 bytes each. |
| `runs` | Optional, version 2, `command` and `numeric-compare` only; `perf-budget` and `reproduce` refuse it. A repository-relative directory whose subdirectories are the runs of one sweep. The check then runs only as `verify(check="<id>/<run>")`, where `<run>` is one existing directory name under `runs` (letters, digits, `.`, `_` and `-`, at most 128 characters) whose real path stays inside the workspace. Its path, relative to `cwd`, is appended as the last argv entry, so the safety scan, the approval card and the recorded claim name the judged run, and `details.run` carries it. A bare call, a missing run and an escaping run are refused. The listing shows the `<id>/<run>` form. Dispatch verification refuses a `runs` check, because host verification has no run to append. |
| `provenance` | Optional, `numeric-compare` and `reproduce` only. Up to 8 argv probes under the `command` rule, for example `[python3, -c, "import numpy; print(numpy.__version__)"]` or `[printenv, OMP_NUM_THREADS]`. Each runs once beside the check, in its cwd and sandbox with a 10-second timeout, and the report records its argv, exit code, output sha256 and first output line. A probe that fails is recorded and never gates. The environment is never dumped; a variable is recorded by probing it. |
| `repeat` | Optional, `numeric-compare` and `reproduce` only. Runs per check, an integer from 1 to 5; absent means 1, or 2 under `compare: twice`, which needs at least 2. Every run gets the same seed and is judged, and the report records the runs, which failed, and each key's spread (the largest max-minus-min across runs of any element, null when the runs cannot be lined up). A run outside the tolerance fails the check and the remaining runs still run; one that fails to execute or cannot be judged ends the check. A single run is reported as `n=1, determinism not checked`. |
| File | At most 262144 bytes and 128 checks. |

Catalog and package IDs share one namespace; a collision or invalid catalog prevents listing and execution. Checks run declared argv without model-supplied args, cwd, timeout, or environment overrides (a `runs` check appends only the named run's directory), through safe-exec's environment allowlist and 600000-byte output cap. Judged output and reference/baseline files are capped at 32 MiB. Nonzero exit, timeout, abort, or output cap prevents judgement. Results include exact argv/cwd/exit/duration and `aborted`/`timedOut`/`outputCapped` flags; judged checks also report numeric deviations or measured time, budget, and ratio. `judgement.execution` is `succeeded`, `failed`, `unavailable`, `timed-out`, `aborted`, or `output-capped`; validation is `passed`, `failed`, `exit-code`, or `not-run`. `scientificValidity` is always `not established by this check`.

A `reproduce` check hashes every input in the checkout first. Any mismatch refuses the check before anything runs, and the refusal names each path with its expected and actual sha256; a refusal is reported as `unavailable` with validation `not-run`. Each run then gets a fresh clean environment under the state directory's `scratch/reproduce/`, never inside the checkout: `worktree` (the default) is a detached worktree of HEAD added with hooks off, and `copy` is a directory holding only the declared inputs, so a `copy` check declares its script as an input too. Inputs are copied in at their relative paths and hashed again, so gitignored raw data reaches the run with the pinned bytes. The environment is removed when the run ends, on failure and abort included. Each environment records the process that owns it, and the next reproduce run removes one whose owner is gone, with its worktree entry in the repository, so a crash or kill does not leave a checkout behind. An environment that names no owner is removed once it is a day old. A live run's environment and one owned on another host are left alone. A `python` or `python3` command runs through the project `.venv` interpreter by absolute path, `VIRTUAL_ENV`, or `python`/`python3` on PATH; a uv project without `.venv` is refused as needing provisioning. The seed variable is added to the safe-exec environment of every run. The command prints a JSON object whose metrics are numbers, rectangular nested number arrays, or `{"value": ..., "units": "..."}` objects; a ragged array fails judgement. A run that fails, times out or cannot start leaves the check unjudged. When the first run's process could not be created, the check is `unavailable`, as for any check that cannot start. When a later run cannot start or its environment cannot be prepared after run 1 completed, the check did run: the result is a failed, unjudged run of that number and `details.completedRuns` lists the runs that finished. `compare: twice` runs the command in `repeat` (default 2) separate clean environments and judges run 1 against each later run; `compare: {reference}` judges each of `repeat` (default 1) runs against a reference file in the same format. The report is the first failing comparison's, else the first's. Every metric on either side must be present on both, have the same shape and agree within the tolerance. Each declared `units` entry must be reported exactly by every run, and by the reference when it reports units. Each declared shape must match. The verdict states agreement within the declared tolerance, never correctness. A pass is evidence only; it changes no permission, budget or job clock.

The `reproduce` report records its conditions: `inputs` (`path`, `sha256`, `sizeBytes`, and `tracked` at the commit), `environment`, `commit`, `trackedTreeClean` (whether the checkout's tracked files matched HEAD; a worktree run judges the committed tree), `untracked` (how many untracked, non-ignored files the checkout held), `seed`, `platform` (`os`, `arch`, `release`, `nodeVersion`, `pancodeVersion`, and for Python `interpreter` and `pythonVersion`), the resolved `argv` and `cwd`, `probes` when `provenance` is declared, the tolerance and its rule, each run's exit, duration and payload sha256, the reference identity, `repeat` (the run count, failed runs and per-metric spread), and a per-metric verdict with its agreement, units and shape results. Dispatch host verification runs a sealed `reproduce` check through the same runner and never reuses a memoized pass.

Numeric reports identify the reference and extracted payload by SHA-256 and byte count, and a `numeric-compare` result in a git checkout also records the HEAD commit, whether tracked files matched it and how many untracked, non-ignored files the checkout held, read before the command runs. A check that declares `inputs` or `provenance` records each input's sha256 and size and each probe's result in `report.provenance`; host verification records the untracked count in the check's `tree`, and the sealed result keeps the input digests and probes. `report.repeat` records the run count, the failed runs and each key's spread, and the sealed result keeps the count, the failed runs and the widest spreads. Non-finite report values serialize as `"NaN"`, `"Infinity"`, or `"-Infinity"`. Version 2 performance baselines record wall time, check, timestamp, and host (`hostname`, `platform`, `arch`, `cpuModel`, `cpuCount`, `totalMemoryBytes`, `nodeVersion`); version 1 still loads. Host differences are reported but do not change the verdict.

### Guided catalog authoring

`discover` and `inspect --json` are read-only. `author` previews commands from root `package.json`, `justfile`/`Justfile`, `Makefile`, `Cargo.toml`, `CMakePresets.json`, Python runner files (`pyproject.toml`, `pytest.ini`, `tox.ini`, `noxfile.py`, `setup.cfg`), `go.mod`, and documented YAML `validators`. The preview distinguishes active commands from proposals, records source/location and origin (`project-declared` or `toolchain-defined`), and shows exact argv, cwd, timeout, tags, and authority. Ambiguous shell-like validation commands require manual entry; directories and `VALIDATION.md` prose never imply executable checks. `numerical_tolerances` can propose an incomplete numeric check, but the operator supplies its command.

Every mutation previews first and stops without `--yes`. Confirmation validates with the production parser before atomic write. `--dry-run <id>` runs a check through production `verify` after an accepted write. `verifiers dry-run` and `--dry-run` run the check in the sandbox host verification uses, as `verify` does in a session: credentials and secret files are hidden and writes stay in the project, its scratch roots and the sandbox package cache. `safety.sandbox: off` runs it bare, as does `auto` on a host with no backend; `required` without a backend refuses it. Additions/renames reject catalog or package-script ID collisions; removing a check revokes catalog access. Generated IDs are stable for the same ordered signals, with deterministic numeric suffixes for collisions.

```text
pancode verifiers discover
pancode verifiers inspect --json
pancode verifiers author --yes
pancode verifiers author --exclude cmake-build-debug --rename go-test=go-suite
pancode verifiers validate
pancode verifiers dry-run rust-workspace
pancode verifiers baseline solver-time
pancode verifiers add --id validate-grid --description "Validate the grid" --command '["python","tools/check_grid.py"]' --kind numeric-compare --reference tests/grid.json --tolerance '{"relative":1e-6}' --yes
pancode verifiers add --id temperature-analysis --description "Reproduce the temperature analysis" --command '["python","analysis.py"]' --kind reproduce --input data/raw.csv --compare twice --seed ANALYSIS_SEED=1234 --tolerance '{"relative":1e-12}' --units '{"mean_temp":"K"}' --shapes '{"histogram":[5]}' --yes
pancode verifiers edit validate-grid --timeout 300s
pancode verifiers rename validate-grid validate-regional-grid --yes
pancode verifiers remove validate-regional-grid --yes
```

CLI fields: `add` requires `--id`, `--description`, and `--command` as a JSON argv array; `edit` accepts these plus `--check-cwd`, `--timeout`, `--tags`, and kind options. Numeric checks take `--reference` and JSON `--tolerance`; performance checks take `--budget` with optional `--budget-relative`, or `--baseline` with optional relative `--tolerance`. Reproduce checks take repeatable `--input <path>[=<sha256>]` (without a digest the file's current sha256 is pinned and shown in the preview), exactly one of `--compare twice` or `--reference <path>`, JSON `--tolerance`, and optional `--environment worktree|copy`, `--seed NAME=value`, JSON `--units` and JSON `--shapes`; `edit --kind reproduce` restates every reproduce field. Mutations need `--yes`. `validate` runs the production parser and declared-check discovery; an ID collision with a package script fails validation. `dry-run <id>` executes one admitted check, and `baseline <id>` runs one performance check and writes only on success.

`verify(check="frontend", path=...)` checks an in-workspace `.html`, `.htm`, `.css`, `.js`, `.mjs`, or `.cjs` file without shell access: HTML tag balance, classic/module script syntax, CSS balance, and local script/stylesheet existence. External and root-relative references are skipped. Optional browser load: `auto` warns if Chromium/Chrome/Edge is unavailable, `required` fails, `off` skips. Checks report pass/warn/fail/skip; any fail errors the tool. A refusal before any check runs (no path, a missing or non-web file) carries the not-run marker, so it is not a failed check. Details include `{action, check, path, browserMode, status, checks}`.

Prefer `verify` for declared checks: its typed result supplies validation evidence to the finish contract.

```text
verify()
verify(check="typecheck")
verify(check="test", args=["tests/contracts/dispatch-lifecycle.test.ts"])
verify(check="rust-workspace")
verify(check="frontend", path="site/index.html", browser="off")
```

## git: typed inspection, staging and commits

Runs git through a fixed argv, never a shell, and accepts no free-form command string. Sources: [safe-exec.ts](../../src/tools/safe-exec.ts), [git-inspect.ts](../../src/core/git-inspect.ts), [git-exec.ts](../../src/tools/git-exec.ts). Gateway capability. Read class and sequential: the inspection ops are reads, and `add` and `commit` are judged as the equivalent bash commands.

| Argument | Contract |
| --- | --- |
| `op` | One of `status`, `diff`, `log`, `show`, `add`, `commit`. `mode` and `action` are aliases; when more than one is given they must name the same op. |
| `path` | `status`, `diff`, `log` and `show`: limit to one file or directory. |
| `rev` | `show`: one revision, default `HEAD`. `log`: a revision or an `a..b` or `a...b` range. `diff`: one revision against the worktree, or a range. At most 200 characters, built from ref-name characters, `~`, `^` and `@{n}`; a leading `-`, whitespace, `:` and globs are refused. `show` refuses a range. `range` and `ref` are accepted in its place; naming two with different values is refused. |
| `cached` | `diff`: staged changes. |
| `stat` | `diff` and `show`: summary only. `log`: changed files per commit, with the first-parent diff for merges. |
| `name_only` | `diff` and `show`: file names only. |
| `limit` | `log`: commits to show, default 20, maximum 200. `max_count` is accepted in its place. |
| `paths` | `add`: a non-empty array of literal paths to stage. |
| `message` | `commit`: the message, non-empty, without NUL, at most 16,384 characters. |
| `cwd`, `timeout_ms`, `max_output_bytes` | Every op. Defaults 120000 ms and 600000 bytes. |

A field an op does not take is refused before anything runs. The error names the fields the op accepts and an example call, so a call such as `log` with a nested `args` array cannot silently run the default log. A named revision follows `--end-of-options`, so it can never be read as an option.

For `status`, `diff`, `log` and `show`, `max_output_bytes` only trims the returned text, and the command itself runs under the default 600000-byte output cap. Longer output keeps its head and its tail around a `[... <N> bytes omitted ...]` marker: about one third of the budget left after the marker goes to the head and the rest to the tail. An inspection whose output passes the 600000-byte default cap fails as a mutation does. For `add` and `commit`, `max_output_bytes` is the command's hard output cap: output past it stops the command, and the call fails with `git: output exceeded <N> bytes` followed by the output kept up to the cap.

The argv each op runs:

- `status`: `git status --short --branch`, then `-- <path>`.
- `diff`: `git diff --no-ext-diff --no-textconv`, then `--cached`, `--stat`, `--name-only` as given, then `--end-of-options <rev>` and `-- <path>`.
- `log`: `git log --no-ext-diff --no-textconv --oneline -n <limit>`, then `--stat --diff-merges=first-parent` with `stat`, then `--end-of-options <rev>` and `-- <path>`.
- `show`: `git show --no-ext-diff --no-textconv`, then `--stat` or `--name-only` as given (`--stat --patch` when neither is), then `--diff-merges=first-parent` and `--end-of-options <rev or HEAD>`.
- `add`: `git add -- <paths>` with literal pathspecs.
- `commit`: `git commit -m <message>`.

Every op runs with no system git config, no terminal prompt, no editor, no pager and no fsmonitor. The inspection ops also skip external diff and text-conversion helpers and optional index writes. A mutation runs repository hooks from the hooks directory resolved at call time and pinned for that command. A commit leaves signing off unless the operator's own configuration requires signed commits, and a missing author identity falls back to a PanCode commit identity.

`add` and `commit` use the Git classifier's task-mutation class. Whether they ask is decided by admission, not by this tool: a worker whose permit grants `git: worktree` and that owns an attested task worktree runs them without asking, and every other caller is subject to the ordinary approval flow. See [the safety model](../architecture/safety-model.md) and [Fleet dispatch](fleet-dispatch.md).

The loop guard identifies a git call by the argv it will run and the cwd, so two spellings of one inspection, such as an op alias or `limit: 20` against no limit, count as the same repeat. A refused call and a mutation keep their raw arguments as identity. After a block the guard names the recovery: `args={op:"show",rev:"<commit>"}` for one commit, or `log` or `diff` with `rev:"<a>..<b>"` for a range.

```text
gateway(op="call", capability="git", args={op: "status"})
gateway(op="call", capability="git", args={op: "diff", stat: true})
gateway(op="call", capability="git", args={op: "diff", rev: "HEAD~1..HEAD", path: "src/core/git-inspect.ts"})
gateway(op="call", capability="git", args={op: "log", rev: "main", limit: 5, stat: true})
gateway(op="call", capability="git", args={op: "show", rev: "HEAD~1"})
gateway(op="call", capability="git", args={op: "add", paths: ["src/index.ts"]})
gateway(op="call", capability="git", args={op: "commit", message: "fix: correct retry handling"})
```

## context: workspace, skill activation, and recall

OBSERVE retrieval of the working environment. Main sessions reach it through the gateway; workers may attach it directly. Source: [index.ts](../../src/tools/context/index.ts).

Arguments are `scope` (`workspace`, `settings`, `skills`, `recall`, `budget`, or
`semantic`), `name` and `include_tree` for skills, and `ref`, `path`, `offset`,
and `limit` for recall. `query` can narrow recall discovery. In a main session,
supply either `ref` or `path`: a path selects the newest evicted read whose marker
is still visible, while a ref also retrieves historical results behind a summary.
Omit both for bounded discovery. An unchanged successful reread records recall
provenance while returning the current read body. Workspace returns the cached
session git/project snapshot and requires a bound session. Skills list or activate
installed skills in `default` and `yolo`, and in read-only runs, where loading
only reads the skill and every later non-read call stays refused;
recipe-bound workers can load only their declared skills. Recall retrieves evicted
observations without changing the eviction marker, including results evicted as
[superseded](#repeated-calls-the-loop-guard-and-superseded-results). Workspace, settings, and
skills use a 50KB cap.

A trusted MCP server's skills are listed as `<id>:<name>`, with the server's
description and its approval state; listing reads no skill file, and local skill
names containing `:` are refused so local skills never shadow MCP-served ones. Loading one
fetches it again with `skills/get` and loads it only when the served manifest
digest equals the version the operator approved and the frontmatter of
`SKILL.md` matches the served entry field by field. An unapproved or changed version asks the
operator on an approval card in an attended `default` session and is refused
everywhere else, naming `pancode mcp trust <id> --skill <name>`. The body is
marked as written by the server. Its files stay on the server:
`context(scope="skills", name="<id>:<name>", file="<path in the skill>")` reads
one, checked against the size and SHA-256 its manifest lists, and `include_tree=true` lists them.
PanCode never runs a skill's file, and a nested `SKILL.md` is shown as a file,
never activated. A recipe binds an MCP skill as `<id>:<name>`; dispatch admits
the run only when that version is approved, and the worker loads it only while
the server still serves that manifest. Approval is described under
[MCP trust](configuration-reference.md#why-is-my-mcp-server-untrusted).

`context(scope="semantic", query="…")` searches the optional semantic index.
`query` is required and at most 2000 characters; `limit` defaults to 5 and is
bounded at 20. Optional filters are `kinds`, `run_id`, `media_type`, `after` and
`before`. The feature defaults off (`context.semantic.enabled: false`); configure
a qualified embedding route before use. Results locate originals that must be
read before making claims. See [Semantic context](semantic-context.md) and
`src/tools/context/surface.ts`.

`context(scope="budget")` accepts only `scope` and retrieves the native main session's live request budget. Worker and external-agent registries without that session port report it unavailable. The result also carries an `economics` view of the caller's own position. A session sees its spend (`usd`, a `basis` of `measured`, `estimated`, `lower-bound`, `unstated` or `unobserved`, the priced ceiling and the headroom), the quota pool of its chat route as the provider last reported it (access, overage, each window's label, used percentage, reset and verdict, a `usedPctUnit` stating that percentages run from 0 to 100, the reading's `source` of `poll`, `stream-event` or `response-headers`, its as-of time, its age and a `fresh` flag), and the forecast lines a dispatch plan card would print for every dispatchable agent, at most twelve with the rest counted. The pool is a fresh shared poll reading when one is held, else the newest quota this process's own requests on the route reported in band (a Codex stream event or Anthropic response headers), else one usage poll bounded at 3 seconds that makes no model call. A headless run starts that poll at run start when the shared reading is stale. Age and freshness are measured from the instant the provider reported the reading, and a reading stamped after the read is never fresh. A provider's timestamped denial counts as a reading. A stale reading is shown as stale, spend with no telemetry read model is `unobserved` and never zero, and the plan, balance text and account identity are left out. A worker sees only its own run envelope (tool calls, retries, wall time, deadline, response time), with `spend` and `pool` set to `withheld`. The view is information: it changes no routing, admission or ceiling.

`context(scope="settings")` reads an allowlisted view of the running session's
effective configuration. It explains autonomy, worker approvals, and configured
ceilings, and names the exact configure and `/settings` destinations. `query`
filters by section alias, settings path, or terms; `limit` is 1–12 (default 12),
and `offset` follows `nextOffset`. Credentials, endpoint URLs, arbitrary strings,
and structured command configuration are omitted. Configured ceilings are not
remaining budgets, and `safety.limits.sessionCostUsd: 0` is reported as no session ceiling. The tool never writes settings; it guides the operator to
changes. A worker without an authoritative snapshot receives an unavailable
error rather than guessed defaults.

```text
context(scope="workspace")
context(scope="skills", name="context-prime", include_tree=true)
context(scope="skills", name="papers:literature-review", file="references/sources.md")
context(scope="recall", ref="<turnId>", offset=0)
context(scope="recall", path="src/solver.ts")
```

## pancode_docs: retrieve bundled documentation through the gateway

Offline retrieval over bundled Markdown. Sources: [pancode-context-tools.ts](../../src/tools/gateway/pancode-context-tools.ts), [docs-engine.ts](../../src/tools/context/docs-engine.ts). Gateway capability, read class, parallel. Arguments: `query` (omit to list the corpus) and `limit` (default 5, maximum 12).

The corpus is every Markdown file under `docs/`, plus `README.md` and `CHANGELOG.md` from the package root. It is indexed as heading sections with vocabulary expansion and ranked body matches. A search returns `version`, `query`, `guidance`, `corpus` (document and section counts and the file list), `terms` (query, expanded and phrase terms), `resultCount`, `results`, `omitted` and a `followUp` instruction. Each result has `rank`, `file`, `heading`, `breadcrumb`, `anchor`, `lines` (section start and end), a `read` object with the tool name and ready arguments for exactly that section, `snippetLines`, `snippet`, `score`, `coverage`, `matchedTerms` and `signals`. Follow a relevant hit's `read` arguments instead of reading a whole guide. `guidance` carries the shipped support procedure, plus the memory procedure when the query matches memory vocabulary.

An omitted query lists files and section counts. An empty result remains JSON with a follow-up hint and a `next` continuation. Output caps at 16 KiB and uses a parseable offload stub if oversize. There is no per-file filter; narrow with more specific query terms.

```text
gateway(op="call", capability="pancode_docs", args={query: "dispatch run records evidence", limit: 8})
```

## pancode_hub: inspect the component catalog through the gateway

Read-only inventory also used by `pancode hub components --json`. Sources: [pancode-context-tools.ts](../../src/tools/gateway/pancode-context-tools.ts), [hub.ts](../../src/tools/context/hub.ts).

| Argument | Contract |
| --- | --- |
| `query` | Optional text filter. |
| `kind` | Optional `skill`, `agent`, `prompt`, `playbook`, or `plugin`. |
| `ref` | Optional resource key/name or package reference. |
| `limit` | Page size, default 20, max 50. |
| `offset` | Zero-based page offset. |

Rows distinguish loaded `resource` records, package-member `hint`s, and install-target `package`s. Resources include runtime name, source/scope/origin and invocation. Hints identify owner and whether members are absent or unknown. Packages include version/origin/installed copies and bounded `provides`; no hints means contents unknown, not empty. The catalog activates or installs nothing and exposes no instruction bodies or absolute paths.

The model view excludes internal/shadow, untrusted, invalid, shadowed, and manual-only resources; `--no-skills` omits skills. `kind=plugin` lists plugin install targets; other kinds include matching resources and their installable owners. `ref` may match one key, same-name rows across kinds, or a pack to list members. Output is capped at 16 KiB; pages shrink to fit with `nextOffset`. `totalIsLowerBound` marks an inventory cap. Worker registries without the hub projection return unavailable.

```text
gateway(op="call", capability="pancode_hub", args={kind: "agent", query: "verification"})
gateway(op="call", capability="pancode_hub", args={ref: "plugin:hpc"})
```

## code_nav: navigate the codemap

Structural navigation over the persisted codemap index (`.pancode/codemap.json`)
and the optional Markdown wiki metadata. The index is built by context init,
refresh, or index commands and can be rebuilt/backfilled on tool demand. A file
larger than 2 MiB is indexed as present with no symbols, and a file whose
parse runs past one second falls back to the regex extractor, so generated or
pathological sources never stall a build. Source:
[code-nav.ts](../../src/tools/codewiki/code-nav.ts).

Arguments:

- `source` (optional). `workspace` (default) or `pancode` for the installed product source. `project` and `wiki` describe the workspace.
- `mode` (required). `symbol`, `path`, `entries`, `outline`, `deps`, `dependents`, `wiki`, or `project`.
- `query` (required for every mode except `entries`, `wiki`, and `project`). Symbol name, indexed path, path pattern, or path substring.
- `limit` (optional). Default 50 (25 for `entries`, 40 for `related`), max 200.
- `related` (optional boolean). Only valid with `mode=symbol` or `mode=outline`; any other mode, or a non-boolean value, is an error. See [Related bundle](#related-bundle).

Modes:

- `symbol`: returns declaration records for an exact symbol name, including path, line, kind, and signature.
- `path`: returns indexed files whose paths match a glob, `/regex/flags`, regex-looking pattern, or substring.
- `entries`: returns likely entry points ranked from file roles and `package.json` `main`/`bin`.
- `outline`: returns declarations in one indexed file, sorted by line.
- `deps`: returns one indexed file's internal and external imports.
- `dependents`: returns indexed files that import the target file.
- `wiki`: returns Markdown wiki pages plus absent/fresh/stale/unknown wiki state and checkpoint/layout warnings. With a `query`, it resolves a page id or title (exact match first, then substring) to one page's id, title, summary and readable path under `.pancode/wiki/`; an ambiguous or unmatched query errors and lists the pages. Wiki generation is operator-only (`pancode context wiki --update`).
- `project`: returns orientation, current Git observations and durable operator-task evidence. If source indexing fails, orientation is unavailable and the codemap reason is returned alongside any readable Git/task observations.

For `outline`, `deps`, and `dependents` the query must resolve to exactly one indexed file: an exact path or a substring matching one path. The code map does not index Jupyter notebooks, so a query ending in `.ipynb` errors with a pointer to `read`, which shows each cell with its number and id. An ambiguous substring errors with the match count. Output is always parseable JSON (empty results carry empty arrays, an `omitted` count, and `next`); an omitted remainder suggests `next: limit=<2x>`. 16KB cap with the JSON stub on overflow.

The Ruby and C# tree-sitter grammars are not shipped. The indexer downloads each the first time a file of that language is indexed, from the pinned `@vscode/tree-sitter-wasm` release on jsDelivr, accepts it only on a sha256 match, and keeps it under PanCode's cache directory. A download is bounded at 5 s and a failure is not retried for 10 minutes (by another process only while its failure record could be written), so on an offline host those files fall back to the line-pattern extractor, and workspace `symbol` and `outline` results carry a `grammarNote` saying their symbols come from line patterns and that grep is the exhaustive search ([fetched-grammars.ts](../../src/domains/context/codewiki/fetched-grammars.ts)).

### Related bundle

`related=true` answers "what surrounds this definition" in one call, in place of chaining `outline`, `deps` and `dependents`. With `mode=symbol` it needs a symbol defined in exactly one indexed file. With `mode=outline` the `query` must be the exact indexed path, and a partial match errors with the exact path to retry. The result is one JSON bundle: the matching `definitions` (name, kind, line, signature), the owning `file`, its direct `imports` (`internal` and `external`), its `importers`, and its `testImporters` (importers whose role is `test`).

`limit` is one item budget for the whole bundle. Categories fill round-robin in that order, so a heavily imported module cannot crowd out its own definitions. When the call's 16KB byte cap is lower than the item budget, the budget shrinks until the JSON fits and the result sets `byteLimited: true`. `omitted` counts what the budget left out, and `more` names the single-relation call (`mode=deps` or `mode=dependents` with a larger `limit`) that lists each cut category in full. Importers are import edges, not call sites, and test importers are a hint for which checks to run, not coverage.

A symbol defined in several files has no single owning file, so the call returns `ambiguous: true` with a `candidates` list and `next: mode=outline related=true query=<path>` instead of choosing one. A symbol with no definition returns empty `definitions` and a `next` that searches paths.

Reach for code_nav instead of grep when you want a definition site, a file's structure, change-impact fan-out, or wiki inventory; it returns bounded navigation results and reconciles current source on demand.

```text
code_nav(mode="symbol", query="finalizeObservation")
code_nav(mode="outline", query="src/tools/grep.ts")
code_nav(mode="outline", query="src/tools/grep.ts", related=true)
code_nav(mode="symbol", query="finalizeObservation", related=true)
code_nav(mode="dependents", query="src/tools/observation.ts")
code_nav(mode="entries")
code_nav(mode="wiki")
code_nav(mode="project")
```

For project orientation and current recorded status, use `code_nav mode=project`. It returns bounded declared facts, current Git observations, and durable operator tasks with provenance. Recorded task status does not certify passing verification. Ordinary prompts contain snapshot hints, not the full codemap or wiki bodies. Wiki checkpoint coverage distinguishes validated pages from pending pages; consult current source and evidence before treating wiki claims as true. See [Project context](../architecture/project-context.md) for freshness.

## browser: drive a headless browser session

The main agent reaches `browser` through the gateway; dispatched workers do not get it. It drives one headless Chromium session that persists across calls, with its pages and their console and network buffers ([surface.ts](../../src/tools/browser/surface.ts)).

| Op | What it does |
| --- | --- |
| `open` | Loads `url` in a new page, or in the page `page` names (a page id not yet open names the new page), at `viewport` (default `1280x800`). Returns the page id, final URL, title, HTTP status, new console errors and failed requests, and the first lines of the accessibility snapshot. |
| `attach` | Drives a browser started with `--remote-debugging-port` (Chrome, Edge, a Tauri debug build's WebView2) instead of the session's own. `endpoint` is a port, `host:port`, or the http or ws DevTools URL. Its tabs become pages; `close` ends the attach and leaves that browser running. While attached, pages reach loopback only (see below). Each endpoint asks once per session, because the agent can read and drive every page it has open, signed-in sites included. |
| `run` | Runs Playwright JavaScript (`script`, or a workspace module in `file`) against the page, with `page`, `context`, `shot`, `snapshot`, `events` and `pages` in scope. `timeout_ms` defaults to 300000. |
| `look` | The rendered accessibility tree with `[ref=eN]` refs, scoped by `target` (a ref, a CSS selector, or a role or text query). `screenshot: true` attaches an image on vision routes and always gives its path. |
| `serve` | Starts a dev server (`command`, in `cwd`) inside the session and waits until the loopback URL `ready` answers (`timeout_ms` default 120000). `stop: true` stops it; `serve` with no command lists the servers. |
| `close` | Closes one page, or the whole session and its servers. |

A call is admitted and contained as the `bash` command it stands for: the driver invocation, or for `serve` the server's own command line in its `cwd`. Pages reach loopback only (`localhost`, `*.localhost`, `127.0.0.0/8`, `::1`). A host beyond loopback, from `url` or `allow_hosts`, asks once and is then granted for the rest of the session; a `/new`, fork, resume or session switch drops every host and endpoint grant. A request the grant blocks is named in the result with the grant that would admit it. Every redirect hop is checked the same way before it leaves the machine: the session's own browser sends each request beyond loopback through a forward proxy inside the driver, which refuses a host outside loopback and the grant, so a granted host cannot redirect a page to an ungranted one, and link-local addresses go through that check too. `open` loads only `http` and `https` URLs (and `about:blank`); `file:` and other schemes are refused, in `open` and in a script's `goto` alike. While attached to an outside browser, pages reach loopback only: that browser cannot sit behind the proxy, so `open` refuses `allow_hosts` and hosts beyond loopback and earlier grants do not apply until `close` detaches. `hermetic: true` on `open` or `serve` keeps the session loopback-only until it closes, and under the OS sandbox the browser and its servers then share a private loopback with no other network. Page text is untrusted data.

The browser component is provisioned by `pancode programs install browser`, and the first call offers the same install with one confirmation. Screenshots are drawn in tool cards where the terminal or client can show images, and a route without image input never receives them.

## fleet_transfer: copy files between fleet hosts

The main agent reaches `fleet_transfer` through the gateway; dispatched workers do not get it. It copies a file or directory between this machine and a registered [fleet host](fleet-dispatch.md#host-setup), or from one host straight to another, with `rsync` over SSH ([fleet-transfer.ts](../../src/tools/fleet-transfer.ts)). It is the same copy as [`pancode fleet transfer`](fleet-dispatch.md#copy-files-between-hosts).

| Argument | Meaning |
| --- | --- |
| `from` | `<host>:<path>` on a registered host; `local:<path>` or a bare path is this machine. A relative host path is relative to the SSH user's home. |
| `to` | The destination in the same form. `<host>:` keeps the source path. A destination that is an existing directory or ends in `/` receives the source under its own name. |

Host to host, `rsync` runs on the source host, so the bytes never pass through this machine. Before copying, PanCode checks that the source host can reach the destination over SSH; when it cannot, the call is refused, the refusal names both hosts, and nothing is relayed. Both machines need `rsync`; when one lacks it the call is refused. After the copy PanCode measures the destination, then reports its bytes and file count, the time and the host `rsync` ran on. A call is admitted as the `ssh` or `rsync` command it amounts to, so at `default` the safety judge reviews it.

## web_read and web_fetch: read web pages or make full HTTP requests

Fetches content from an http(s) URL. HTML content is automatically cleaned and converted to readable Markdown. Source: [web-fetch.ts](../../src/tools/web-fetch.ts). Parallel. `web_read` is read class. `web_fetch` is read class for a bodiless GET or HEAD and an outward action for any other method or a `body`: the safety judge reviews it in the main session at `default`, a worker asks, and it runs in `yolo`.

Arguments:

- `url` (required). Fully-qualified http(s) URL.
- `method` (optional). HTTP method (default `GET`).
- `headers` (optional). Key-value request headers.
- `body` (optional). Request body string.
- `timeout_ms` (optional). Request timeout in milliseconds (default 30000, maximum 600000). A larger value is clamped to 600000 rather than rejected, a fractional value is floored, and a missing, zero or negative value uses the default.
- `max_bytes` (optional). Max bytes returned (default 600000, capped at 5MB).
- `format` (optional). Content parsing format: `auto` (default, converts HTML to Markdown), `markdown`, or `raw`. Any other value errors.

Specialized behaviors:
- **ArXiv Papers**: If the URL points to an arXiv paper or abstract page (such as `arxiv.org/abs/...` or `alphaxiv.org/...`), it automatically retrieves paper metadata, abstract, and any AlphaXiv markdown overview.
- **ArXiv API Query**: If the URL points to the arXiv search API, it parses the Atom XML and returns a structured markdown listing of papers.
- **Git Repo Tree Summary**: If the URL points to a GitHub or GitLab directory tree (such as `github.com/.../tree/...`), it fetches repository contents, summarizes the directory tree, and preloads the first few markdown files (e.g. README/SKILL/INSTALL).
- **HTML Cleaning**: For regular websites, boilerplate content (comments, scripts, styles, svg, iframe, forms) is stripped, and the main article/content area is extracted and parsed into Markdown. The cleaning uses forward scans, so a page of unclosed comments or tags does not hold the session.
- **Binary formats**: Non-text, binary, or unsupported content types are rejected. The content type the server sent follows an untrusted-content banner.
- **Errors**: A response outside 2xx is an error that names the status code and carries the server's status text and a bounded preview of the body under an untrusted-content banner.

The arXiv and repository-tree summaries apply only to a bodiless `GET` with no custom headers and a `format` other than `raw`. A redirect is followed hop by hop, and every hop, helper URLs included, is judged against the session's information-flow restrictions (see [information flow](information-flow.md)). A URL that resolves to a private or non-public address is refused unless the operator started the process with `PANCODE_WEB_FETCH_ALLOW_PRIVATE_NETWORK=1`; the model cannot set that. After an admitted `read`, `grep` or shell read of a secret-bearing file, such as a dotenv or a file under `~/.ssh`, a later `web_read` or `web_fetch` asks under rule `secret-read-then-fetch` when its URL has a query, a fragment, userinfo or an opaque path segment of 20 characters or more, since such a URL could carry the file's contents outward. The ask holds at `yolo`, where the safety judge decides it. A bare address still runs without asking. Both tools are omitted from the registry when `PANCODE_DISABLE_RETRIEVE_TOOLS=1`, which removes the tools and is not a network sandbox for `bash`.

```text
gateway(op="call", capability="web_fetch", args={url: "https://arxiv.org/abs/2303.17564"})
gateway(op="call", capability="web_fetch", args={url: "https://github.com/panmorphic/pancode/tree/main/docs"})
gateway(op="call", capability="web_fetch", args={url: "https://example.com", format: "raw"})
```

`web_read` is the gateway GET-only projection with `url`, `timeout_ms`, `max_bytes`, and `format`; it accepts no method, headers, or body and is read class. Use `web_fetch` for full requests, including authentication headers; non-GET methods or a body retain outward-action classification. Both share the existing fetcher, private-network policy, binary refusal, and read cap.

```text
gateway(op="call", capability="web_read", args={url: "https://example.com"})
```

## monitor: inspect dispatched runs

Read-only view of known synchronous and detached runs from the dispatch ledger, live snapshot, and this process's event tails. Source: [monitor.ts](../../src/tools/monitor.ts); read class, parallel. A parent model cannot call monitor while synchronous dispatch is pending; detach first. Interactive operator/TUI can inspect live synchronous runs.

| Argument | Contract |
| --- | --- |
| `run_id` | Optional dispatch run ID. |
| `mode` | `list`, `status`, `peek`, `record`, `answer`, `wait`, `collect`, or `tools`; defaults to status with run_id, list otherwise. |
| `batch_id`, `run_ids` | `collect`: provide a detached batch ID or nonempty run list; one `run_ids` entry also serves as `run_id` for single-run modes. |
| `scope`, `job_id` | Session-owned interval jobs instead of worker runs: `scope="jobs"` with `mode="list"` lists them, and `job_id` supports `status` and `wait`. Jobs carry occurrence evidence, never worker run records. |
| `timeout_ms` | `wait` default 60000 ms, `collect` default 30000 ms, maximum 600000 ms for both. Ignored by other modes. |

| Mode | Result |
| --- | --- |
| `list` | Up to 20 newest runs this session dispatched, with state, agent, timing and tokens. |
| `status` | State/outcome, connection/model/runtime, timing, exit, tokens, cost, and the trust status of a finished run; live runs include phase/heartbeat/elapsed/tokens. |
| `peek` | Recent process-local event tail (100 events/run, 64 runs, 8 KiB; oldest trimmed). Other-process/prior-process runs have no tail. |
| `record` | The settled run's answer first, as plain text headed `answer (<state>, <bytes> bytes)` and cut at the run's sealed answer budget, then the run record as JSON: its seal, its settled facts, and its result, with `output.text` replaced by `"[the answer above]"`. The answer and result appear only when the seal verifies. The whole is capped at 14 KiB. A run that has not settled is an error. |
| `answer` | The settled run's whole sealed answer alone, up to 14 KiB, when its seal verifies: the rest of an answer that `dispatch`, `collect` or `record` cut at the run's answer budget. |
| `wait` | Bounded wait for one run; timeout observes only and never cancels. |
| `collect` | Barrier over a detached `batch_id` or explicit `run_ids` this session dispatched. It polls once a second while any run is in flight and returns every run's result once every run is terminal, in the same compact form as `dispatch` without `max_output_bytes`: facts, trust line, and each answer up to the budget its run was given at dispatch; a cut answer says how much it shows of its total, and of its findings when it has them, and names `monitor(mode="answer", run_id=...)`. At the timeout it returns a pending snapshot with `timedOut: true` and leaves the runs running. |
| `tools` | Executed tool names/outcomes from event buffer plus the settled run's tool totals when its seal verifies; command arguments are not recorded. |

`wait` and `collect` stop early, with `permissionPending: true` and the pending requests listed, when a worker in scope is waiting for the main agent's permission decision; answer with [steer](#steer-guide-cancel-or-approve-a-running-worker) `approve` or `deny`. The ledger and batch store are machine-wide, so single-run modes refuse runs another project dispatched, and `collect` and steer refuse runs another session dispatched.

When the active route declares a short-TTL prompt cache (up to 5 minutes, `0 < cacheTtlMs <= 300000`), `monitor` slices blocking `wait` calls (on runs or interval jobs) and `collect` calls (on worker batches, run lists, fleet runs, or background shells) whose requested `timeout_ms` exceeds `cacheWaitSliceMs` (`Math.floor(cacheTtlMs * 0.8)`, 80% of the cache TTL; [contract.ts](../../src/tools/registry/contract.ts)). Reaching the slice returns a pending snapshot with `timedOut: true`, `waitSliced: true`, and `waitSliceMs` in `details`, keeping the prompt cache warm while the underlying runs, jobs, or background shell continue running with their full timeouts intact. Uncached, unknown, and long-TTL (over 5 minutes) routes are not sliced.

Use monitor to observe detached workers; pair with steer when a native worker needs correction. Collect before final synthesis.

```text
monitor(mode="list")
monitor(run_id="run-01H...", mode="peek")
monitor(run_id="run-01H...", mode="record")
```

## steer: guide, cancel, or approve a running worker

Controls a running dispatched worker whose id is already available. Parent-model mid-run control requires detached dispatch because dispatch and steer are sequential; the interactive operator/TUI can steer an active synchronous HTTP or SDK worker through the dispatch contract. Source: [steer.ts](../../src/tools/steer.ts). Dispatch class; sequential.

Arguments:

- `run_id` (required). A run id from dispatch output or `monitor(mode="list")`.
- `action` (required). `guide`, `cancel`, `approve` or `deny`.
- `message` (required for `guide`). The steering text.
- `request_id` (required for `approve` and `deny`). The worker permission request id from the dispatch or monitor output.

`action="guide"` injects the message through the dispatch contract's stdin steer channel; an HTTP or SDK worker sees it as a user message at its next turn boundary. The worker acknowledges only after its runtime accepts the guidance. Single-shot subprocess runtimes (Claude CLI and Antigravity) and ACP delegation do not expose live input and return the contract's structured unsupported-steering error.

`action="cancel"` aborts a non-terminal run; the run settles with `outcome=canceled` and its run record carries the cancellation. A run that already finished (completed, failed, interrupted, stale, or dead) errors with its state, since there is nothing to cancel. `run_id` may also be a detached assignment id: cancelling a running assignment aborts its current attempt and starts no further attempt. A run or assignment that another PanCode process is running is refused with that process's pid, so steer or cancel it from that session.

`action="approve"` and `action="deny"` answer one worker permission request that was raised to the main agent. The request id is looked up in the dispatch domain's grant broker, never trusted from the arguments, and the request must belong to this session and the named run. A deny always settles the request, and the worker continues without that call. An approve is admitted as the main agent's own call. At `yolo`, it is granted when the worker's effect is inside the worker's permit, inside the operator's delegation ceiling for the turn, and admitted at `yolo`; the worker still re-admits the call under its unchanged permit. Below `yolo`, an attended session forwards the approval to the operator, who decides with the main agent's request as provenance, and a headless run denies it at once. A request marked operator authority is never main-grantable. A request the main session's safety judge is deciding under `fleet.permissions.mode: judge` is refused here, because it settles on the judge's verdict. One approval runs that one call once; an identical later call asks again.

Prefer guide over cancel-and-redispatch when the worker is on track but needs a scope correction; the worker keeps its context.

```text
steer(run_id="run-01H...", action="guide", message="Skip the docs sweep; limit the fix to tests/contracts and report the diff.")
steer(run_id="run-01H...", action="cancel")
steer(run_id="run-01H...", action="approve", request_id="req-...")
```

## tasks: the session task board

Tracks the agent's own work plan. Source: [tasks.ts](../../src/tools/tasks.ts); read class, sequential.

| Argument | Contract |
| --- | --- |
| `scope` | Optional: `board` (default) for the session task board, or `thread` for this session's bound goal thread (`action="list"` reads the goal, and `action="done"` with `note` proposes settling it, persisted only on operator confirmation). |
| `action` | Required: `plan`, `add`, `pick`, `start`, `done`, `block`, `drop`, `list`. (`scope="thread"` accepts only `list` and `done`.) |
| `title` | Required for plan. |
| `tasks` | Task-title array for plan/add. |
| `initialStatus` | Plan/add only: `pending` or `blocked`; proposal-mode work starts blocked with a note. |
| `id` | Required for pick/start/done/block/drop; task IDs (`tN`) or operator task ID (`uN`) for pick. |
| `ids` | `done`, `block` and `drop` only: a list of task IDs in place of `id`, such as `ids=["t1","t2"]`. The action applies to each in order and stops at the first failure. Sending both `id` and `ids` is refused. |
| `note` | Required for done (completion claim and validation outcome) and block (reason); optional drop reason. |

Plan replaces the prior board and assigns pending IDs `t1..tN`. Start marks one task active; other active tasks stay active until they are done, blocked or dropped, so concurrent work reads as active. Done records the agent's completion claim on the session ledger; its note does not certify validation. Verification receipts record observed checks separately. Block requires a reason and suppresses the open-task nudge; drop cancels without reusing the ID. Pick links an operator inbox task; a self-authored plan is not operator authorization. Every action returns the whole board.

The tool coerces weak-model shapes before validation: a numeric id becomes `tN` (`uN` for `pick`), a JSON-string `tasks` array is parsed, and `{title}` objects collapse to their titles. Mutations persist full-snapshot `taskLedger` entries, replayable after resume/fork and available to the footer and `/tasks` overlay. At turn end, pending/active tasks trigger one nudge; record the resulting terminal state. Live fleet runs link to the board through `activeRunIds`; this process-live link clears after resume/fork. Claude TODO calls map to the same board.

```text
tasks(action="plan", title="Fix scheduler test", tasks=["reproduce", "fix and verify"])
tasks(action="start", id="t1")
tasks(action="done", id="t1", note="reproduced and fixed; targeted test passes")
```

## ledger: coordinate peer workers through typed entries

Reads or posts to the agent ledger shared by concurrent workers in one
dispatch. Source: [ledger.ts](../../src/tools/ledger.ts). Read class; sequential. The tool
is also available through `gateway` to the main agent when dispatch is available,
without adding a schema or capability-map entry to the startup prompt. The main agent
selects an owned run with `runId`, or omits it when exactly one board is active.
Workers read only their assigned board. Native workers and the main
agent participate live. Workers on non-HTTP runtimes (Claude SDK, CLI peers and
ACP) have no live ledger tool. When such a run settles, the host posts one
bounded final-report preview of at most 1000 bytes with its outcome and a
`fleet view <runId>` reference to the full run. It uses the same board
capacity, and a repeated settlement does not duplicate it.

Arguments:

- `action` (required). `read` or `post`.
- `kind` (post). `claim`, `finding`, `review`, or `message`.
- `runId` (main agent). Select the board belonging to an owned dispatch run.
- `to`, `text`, and optional `replyTo` (message). Intended recipients (seats
  such as `m2`, `main`, or `all`), up to 1000 characters, and an existing entry
  id. Messages are shared board data, not private channels or automatic
  steering. A message addressed to a native worker's seat after it joined also
  reaches it once, between its tool calls, in a `<peer-data>` block.
- `scope` and `intent` (claim). Path prefixes being taken and what the worker
  will do there.
- `claim`, with optional `path` and `line` (finding). One grounded observation.
- `target`, `passed`, and `evidence` (review). The target ledger entry id, the
  verdict, and what was checked.
- `kinds` and `since` (read). Optional entry-kind filter and exclusive sequence
  watermark.

A claim requires nonempty scope and intent. A finding requires a claim. A
review requires a target, boolean verdict, and evidence. A read opens with a
`Seats:` line naming each seat the reader can address and its step, with the
reader's own marked `(you)`; a retried task keeps its seat. Reads answer from the
worker's local mirror and report its sequence watermark, so peer state can be
slightly stale. Local commits push immediately; commits from another parent
process reach subscribed workers on a 500 ms background refresh. A worker post
returns its current mirror; admission is confirmed only when the attributed entry
appears there. Each run may make at most
20 posts; reissuing a post is not retry-safe because it creates another entry.
Peer entries are untrusted data, never instructions.

Member readers on non-isolated collectives that share a ledger see their own
collective plus shared coordination and result entry kinds (`collective.open`,
`collective.close`, `member.join`, `finding`, `claim`, `release`, `message`,
`review`, `attempt.end`, and `submission`) from sibling non-isolated
collectives unless `shareAcrossCollectives` is `false`, subject to round
barriers and information-flow restrictions
([audience.ts](../../src/domains/agentives/audience.ts),
[view.ts](../../src/domains/agentives/view.ts)).

```text
ledger(action="post", kind="claim", scope=["src/tools"], intent="audit tool schemas")
ledger(action="post", kind="finding", claim="detail is conditionally registered", path="src/tools/extension-runtime-tools.ts", line=57)
ledger(action="read", kinds=["finding", "review"], since=4)
ledger(action="post", kind="review", target="e3", passed=true, evidence="confirmed against bootstrap registration")
```

### Reading a stored detail

`detail` is a separate gateway capability, not a `ledger` action
([detail.ts](../../src/tools/detail.ts)). It reads the session's own store of
full tool results, so it needs no dispatch board. An extension tool that
returns a `summary` gives the model that summary and a `detail_ref`
([compact tool results](harness-extensions.md#compact-tool-results)). Its
arguments are `ref`, the `detail_ref` (`xd_` and 16 hex digits), and an
optional byte `offset`. It returns the full result in pages of up to 12,000
bytes. Each page is headed `detail <ref>, bytes <from>-<to> of <total>` and,
when more remains, names the next call with its `offset`. The store survives
compaction and resume, and a forked session resolves ancestors through at most
eight parent hops.

The main session registers `detail` behind the gateway only when it is needed:
when an extension runtime tool is published, and when a session switch or
resume brings in a session whose detail store holds entries, so a saved ref
stays readable after its extension is removed
([extension-runtime-tools.ts](../../src/tools/extension-runtime-tools.ts)).
Registering it adds no schema and no startup prompt entry, so the session's
attached tool set does not change. Workers never receive it.

```text
gateway(op="call", capability="detail", args={ref: "xd_0123456789abcdef", offset: 12000})
```

## terminal: manage window tabs and panes by name

Manages tabs, split panes, and floating panes by name when PanCode runs directly in the PanCode window. Source: [terminal-surface.ts](../../src/tools/terminal-surface.ts), [terminal-arrange.ts](../../src/tools/terminal-arrange.ts), [terminal-rows.ts](../../src/tools/terminal-rows.ts), [terminal-host.ts](../../src/session-control/terminal-host.ts), and [terminal-host-arrange.ts](../../src/session-control/terminal-host-arrange.ts). Orchestrate plane, read base class (commands and typed keys project to unsandboxed bash), sequential. Attached directly in an interactive TUI coordinator; headless `run` and ACP keep it behind the gateway where every action reports unavailable, and workers never receive it.

| Argument | Contract |
| --- | --- |
| `action` | Required: `list`, `open`, `move`, `focus`, `show`, `hide`, `title`, `resize`, `close`, `send`, `reorder`, `group`, `fold`, `pin`, `color`, `mark`, `stack`, `zoom`, `swap`, `layout`, or `next-waiting`. Unknown arguments are refused verbatim (`terminal takes no <keys>; its arguments are <known keys>`). |
| `name` | For `open`: name for the new surface (defaults from `kind`). For `layout`: a tab, or a pane for its tab. For other actions: surface name from `list` (`self` is this pane, `ext-<n>` are foreign surfaces; `close` accepts `all` for every surface this session opened; `next-waiting` takes no `name`). |
| `kind` | `open` only: `panos` (a PanCode session in `cwd`, whose creator and initial `task` arrive by staged mail via `PANCODE_MAIL_LAUNCH`), `worker-view` (a dispatched `run`), `dashboard` (without `run`, this session's task board, defaulting to a float unless `where` says otherwise; with `run`, a fleet board in a tab or split), `pancode-view` (watch a live `session`), or `command` (an unsandboxed shell `command` run as the operator). |
| `where`, `near`, `ratio`, `rect` | `open` and `move` placement: `tab`, `hidden`, split `right`/`down` of `near` (default `self`) with optional share `ratio` (`0.1` to `0.9`; also used by `resize`, which answers the share the window set), or `float` over `near`'s tab with optional `rect` (`{x, y, width, height}` integer thousandths within `0..1000`, default `667,0,333,500`). `near` is also the reference tab for `reorder` (`before`/`after`) and the second pane for `swap`. |
| `cwd`, `task`, `run`, `session`, `command`, `unsandboxed_reason`, `destination`, `hidden` | Kind-specific launch parameters for `open`. `hidden: true` opens a command or view as a parked tab with no place in the strip; PanCode sessions never open hidden and are never hidden. |
| `text` | For `title`: tab title on a tab (empty restores automatic title), or pane label on a pane (empty clears it). For `send`: literal keys typed into the surface (`\r` for Enter). |
| `position`, `index` | For `reorder`: `position` (`first`, `last`, `before`, `after`) or zero-based strip `index`. For `stack`: `position` (`front`, `back`, `up`, `down`) or `index` (`1..N`, where `1` is the back) among floats of the pane's tab. |
| `group`, `on`, `color`, `status` | `group`: key to join/start, `auto` (opener's group), or `none` (stand alone). `on`: boolean for `fold`, `pin`, `zoom` (default `true`; `false` undoes, and `fold` with `false` returns the group to automatic folding). `color`: `default` (clears), `red`, `orange`, `yellow`, `green`, `blue`, `purple`. `status`: `idle` (clears), `working`, `waiting`, `done`, `failed` for `mark`. |
| `layout` | For `layout`: omit to read a tab's split tree, floats, and zoomed pane; pass a `{tiles, floats?, zoomed?}` object read earlier (using surface names and `0.1..0.9` split ratios) to rebuild that tab's arrangement atomically over the same panes. |

Every surface row returned by `list` and every mutating action shares one shape (`name`, `kind`, `title`, `label`, `folder`, `place`, `order`, `launch`, `owned`, `self`, `openedBy`, `tab`, `sameTab`, `side`, `focused`, `hidden`, `runs`, `state`, `status`, `mark`, `exitCode`, `rect`, `float`, `z`, `share`, `zoomed`, `color`, `pinned`, `group`, `grouping`, `folded`, `fold`; keys that do not apply or that an older 21-field window omits are absent). Every mutation waits for the window's watch stream to confirm the change before answering with the changed rows (`details.changed`, `details.removed`), so no follow-up `list` is needed (`list`, `layout` read, `send`, and `close` with `name="all"` omit `changed`). `details.window.extended` reports whether `watch-window-2` is active; when an older window does not support a new verb, the tool refuses with `this window does not support <action>; a newer PanCode window does`.

All actions are free on surfaces this session opened (up to the owned-surface cap of 8). Acting on a surface or group that includes surfaces this session did not open asks the operator under `terminal-surface`; `next-waiting` asks when any waiting surface is not owned. On `self`, `focus`, `resize`, `zoom` (when its tab holds no foreign panes) and `layout` read are free; `reorder`, `group`, `fold`, `pin`, `color`, `layout` apply and `zoom` with foreign panes ask the operator; `hide`, `close`, `title`, `move`, `send`, `mark`, `swap` and `stack` are refused. `open kind=command` asks like unsandboxed `bash`, and `send` runs freely only on views opened by this process. When a launched child exits non-zero immediately, `open` returns an error with its exit code while leaving its output open in the window, and `send` refuses input to an exited pane. Never use `send` to type work into another PanCode session; send it a task or message with [`agents`](#agents-one-hop-cross-session-agent-mail).

## agents: one-hop cross-session agent mail

Exchanges structured messages and tasks with other sessions on this machine and on registered fleet hosts: your direct creator (boss), the direct child sessions you created, the running workers you dispatched, and live peer sessions sharing the same canonical workspace. Task control (`assign`, task receipts, `close`, remote status watching, and foreground command interruption) stays strictly one hop between a direct creator and its direct children. Source: [agents-surface.ts](../../src/tools/agents-surface.ts), [agents.ts](../../src/tools/agents.ts), [mail-reach.ts](../../src/domains/agentives/mail-reach.ts), [mail-host.ts](../../src/domains/agentives/mail-host.ts), [mail-remote.ts](../../src/domains/agentives/mail-remote.ts), and [mail-tool-activity.ts](../../src/domains/agentives/mail-tool-activity.ts). Reached through the gateway; orchestrate plane, dispatch class, sequential.

| Argument | Contract |
| --- | --- |
| `action` | Required: `list`, `send`, `assign`, `status`, `reply`, `inbox`, or `withdraw`. |
| `to` | Recipient or selector: `session:<id>`, a session id prefix or name from `list`, `creator`, `worker:<runId>[/<seat>]` (`send` only), `session:<id>@<hostId>` for a session on a registered fleet host, or `@<hostId>` for `list` remote discovery. `@local` and qualified worker addresses (`worker:...@<hostId>`) are refused. |
| `text`, `urgent` | For `send` / `reply`: message text (up to 4,000 characters). `urgent: true` delivers at the recipient's next steering slot instead of the next turn boundary, and stops an active foreground `bash` or `run_script` command on the recipient only when sent by its direct creator or the operator (never a workspace peer). |
| `inReplyTo` | For `reply`: the mail id of a delivered message. |
| `mailId` | For `withdraw`: the mail id an earlier `send` or `reply` of this session returned. |
| `replaces` | For `send` / `reply` to a session: the mail id of an earlier `send` or `reply` of this session that the new mail supersedes. The older mail is withdrawn first, then the new one is sent. |
| `taskId`, `title`, `note`, `acceptance`, `role`, `dependsOn`, `timeoutSeconds`, `deadlineAt`, `reportTo`, `notifyOn` | For `assign` (direct child sessions only; workers cannot be assignees): `title` (up to 200 chars, becomes the mail subject and feeds session titling on a fresh machine turn), `note` (defaults to `title`), optional dependency task ids (`dependsOn`), either `timeoutSeconds` (1 s to 24 h) or ISO `deadlineAt` (not both), `reportTo` (must be this session), and `notifyOn` (`claimed`, `blocked`, `done`, `failed`, `timeout`). For remote `status` watching (`action="status"`, `to="session:<id>@<hostId>"`, no `state`), `timeoutSeconds` is `0` (one-shot snapshot, default) or `1` to `60` seconds for live watching. |
| `state`, `assigner` | For `status`: omit both `state` and `to` to list assigned and held tasks plus active local child tool progress; pass `taskId` and `state` (`claimed`, `blocked`, `done`, `failed`) without `to` to report a task this session holds; pass `to="session:<id>@<hostId>"` without `state` to watch a remote direct child. |

Workspace-peer messaging and one-hop task control are enforced symmetrically by both the sender and receiver hosts ([mail-reach.ts](../../src/domains/agentives/mail-reach.ts)):

- **Direct creator and direct children (one hop):** A boss may message, reply to, assign tasks to, watch, close, and urgently interrupt foreground commands on its direct children. A child may message or reply to its boss and send task receipts only to its assigner; a child never assigns to or closes its boss.
- **Same-workspace peers (`message` and `reply` only):** Live sessions sharing the same trusted canonical workspace may exchange `send` and `reply` messages, including across hosts whose locally derived workspace keys match. Task control (`assign`, task receipts, `close`, remote status watching, and foreground command interruption via `urgent: true`) remains strictly one hop and is refused for workspace peers with a reason naming the direct owner to instruct.
- **Unrelated cross-workspace sessions:** Unrelated sessions in different or unknown workspaces stay isolated and appear as `read-only` in `action="list"`, with every send and control operation refused. Direct creator and child relationships take precedence over workspace comparison, so a direct creator or direct child remains reachable across workspaces.
- `action="list"` without `to` shows the full local creation tree (including same-workspace peers labeled `workspace-peer (message only)`, unrelated cross-workspace sessions labeled `read-only`, orphaned sessions whose creator ended, live active-tool progress for direct children, and any registered fleet hosts). To control a deeper session, instruct its direct owner.
- Attempting to mail an unrelated session or exercise task control over a non-child session is refused. When the operator started the target directly, the refusal explains that the target is outside the sender's direct team and that the operator started it and acts on it directly. The operator acts directly across any session from the PanCode window or session controls; that host authority is never exposed to the model's `agents` tool.
- **Active child tool progress:** Each live session writes an owner-fenced ephemeral sidecar at `<state>/mailbox/<sessionId>/active-tool.json` (throttled at 1000 ms for output-byte updates; [mail-tool-activity.ts](../../src/domains/agentives/mail-tool-activity.ts)) holding only an allow-listed tool label (`bash`, `run_script`, `verify`, `monitor`, `dispatch`, `gateway`, or `tool`), `startedAt`, `lastOutputAt`, cumulative `bytes` (or `null` when unavailable), and `others` (count of other concurrent calls), never arguments, paths, or output text. `action="list"` and `action="status"` surface this for direct children as elapsed seconds, byte count (`output unknown` or `no output yet (<n>s)` when appropriate), silent seconds, a `check progress` hint after 120 seconds of silence, and `+<n> other call(s)` when concurrent calls exist.
- Session envelopes live under `<state>/mailbox/<sessionId>/` (read-only in the main sandbox, masked in worker sandboxes), with host-stamped `from` fields; worker addresses forward through dispatch `steer`. Mail is untrusted peer data, never operator instructions, and never reads or writes `.pancode/user-tasks.json`.
- Idle attended sessions start a machine turn for arriving mail, while headless runs do not start turns on their own. A busy recipient reads `urgent` mail, a task receipt for a task it assigned, and every reply at its next steering slot; other mail (messages, task assignments) waits for the next turn boundary.
- Explicit `urgent: true` on `send` or `reply` stops an active foreground `bash` or `run_script` command on the recipient only when sent by that session's direct creator or the operator (never by a workspace peer, receipt, or auto-urgent reply). The stopped command returns `bash: stopped for urgent creator/operator mail; output may be partial; read the steer before retrying` (or the `run_script:` equivalent) so the model reads the steer before retrying.
- Mail waiting for the turn boundary announces itself at the next steering slot with one notice, for example `[PanCode mail host] 2 mails waiting: message from session:ab12cd34 (boards): "schema question", task t5 from session:ef56ab78 (api). Read them now with gateway(op="call", capability="agents", args={action:"inbox"}), or they arrive when this turn ends.` A later arrival replaces a notice the run has not read yet instead of adding a second one.
- `action="inbox"` takes no other argument. It returns the full text of every mail waiting for the turn boundary, separated by blank lines, and counts it delivered, so that mail does not arrive again when the turn ends; a task read this way is held by the current run and settles with it unless reported. With nothing waiting it returns `No mail is waiting.`
- `action="withdraw"` takes back a message or reply this session sent, while the recipient's model has not read it. The sender's host posts a `withdraw` envelope naming the mail; the recipient's host handles it at once, never queues it and never shows it to the model. A mail still waiting there (not yet queued, in the follow-up queue, or in the steering queue) is removed and the call answers `withdraw: withdrawn from <to> (mail <id>)`. A mail already delivered (injected into the run, taken by `inbox`, or carried by a turn) stays delivered and the call answers `withdraw: mail <id> was already delivered to <to>; nothing changed`. Only a message or reply this session sent to that recipient can be withdrawn: a task assignment, a receipt, an operator message, mail from another sender, and an unknown id are refused with the reason. If the recipient's host has not answered within the send wait, the call reports the withdraw as in its mailbox and not answered yet.
- `replaces: "<mail id>"` on `send` or `reply` does the withdraw and the send in one call and reports both, the withdraw line first. When the older mail was already read the new one is still sent and the result adds `mail <id> was already read, so <to> has it and the new mail`. When the withdraw is refused (for example the id is not a message this session sent) nothing is sent. A message to a `worker:` address cannot be withdrawn or replaced.
- On the recipient, a withdrawn mail's queue entry disappears from the queue view, the waiting-mail notice still queued is re-steered without it (or removed when nothing else waits), and the transcript says `[PanCode] mail from session:<id> (<name>) was withdrawn by its sender before this session read it.` A mail that had not reached a queue yet goes without a line.
- A blocking wait (`monitor` wait or collect, a job wait, an attached `dispatch`) returns early when mail reaches the steering slot (urgent mail, a receipt, a reply, or the waiting-mail notice), with `A message is waiting (operator or agent mail); the wait yielded early so you can read it. Background runs continue independently.` Mail in the follow-up queue alone never ends a wait; its notice does. At a task deadline, the host interrupts active work and sends a `timeout` receipt; if that turn carried sibling tasks, those sibling tasks stay open and are handed back to the model. `claimed` updates status without waking the assigner; `blocked`, `done`, `failed` and `timeout` receipts arrive as mail.

Sessions on registered fleet hosts are discovered, messaged, assigned, and watched over relay protocol v3 (`RELAY_PROTOCOL = 3`, 256 KiB NDJSON frame limit; [registered.ts](../../src/lib/mailbox/registered.ts), [relay.ts](../../src/lib/mailbox/relay.ts), [control.ts](../../src/lib/mailbox/control.ts), [watch.ts](../../src/lib/mailbox/watch.ts), [mail-relay.ts](../../src/domains/agentives/mail-relay.ts)). Registered hosts are read exclusively from the user's `settings.yaml` (`fleet.hosts`) and pinned by `{ hostId, endpointHash }` (SHA-256 over normalized connection fields), so modifying or removing a host immediately fences existing routes.

- **Discovery (`list`):** `action="list"` with `to="@<hostId>"` queries allowed remote sessions over `ssh -T <host> <pancodeEntry> --mail` using domain-separated HMAC-SHA256 proofs (`computePeerListProof` for same-workspace peers and `computeChildListProof` for known direct children) and returns `RemoteSessionCard` rows addressed as `session:<id>@<hostId>`.
- **Mutual authentication and route isolation:** Opening a cross-host pair exchanges random 32-byte connection nonces (`leadNonce`, `challenge`) and verifies directional mutual HMAC-SHA256 proofs (`computeOpenProof` for `lead->host` and `host->lead`) over the 128-bit launch token for `creator`/`child` pairs or each side's locally derived workspace key for `peer` pairs. Both halves enforce the same mail-reach rules, and routes and durable outboxes under `<state>/mailbox/.outbox/` are side-isolated so each side tracks and replays only its own pairs.
- **Task and tool watching (`status`):** `action="status"` with `to="session:<id>@<hostId>"` (direct children only, verified via `computeWatchProof`) returns a `SessionView` containing the child's state, surface, active tool snapshot, and creator-assigned `TaskView` entries, chunked cleanly under the 256 KiB wire cap. Pass `timeoutSeconds: 0` (default) for a one-shot snapshot or `1` to `60` seconds for live watching; when the relay is reconnecting, a cached snapshot is labeled `stale (reconnecting)`.
- **Remote child launch:** `terminal open host=<id> kind=panos cwd=<abs> task=...` stages the launch on that host and opens the tab; the new session claims it and becomes a direct child reachable via `agents send`, `assign`, and `status`. A host running an incompatible relay version refuses mail until `pancode fleet hosts install <id> --yes` updates it. If the host's `pc-<name>` session already runs, `open` with a `task` is refused; send the task with `agents assign`.
- **Attach task watching:** The attach host ([host.ts](../../src/domains/attach/host.ts), [protocol.ts](../../src/domains/attach/protocol.ts)) merges a session's local `plan` and `operatorTasks` with its mail host's `assigned` and `held` tasks and `activeTool` snapshot into structured `AttachTasks` on initial `hello`, periodic status broadcasts when tasks change, and `:brief` snapshots, so attached observers and paired clients see live task and active-tool progress.
- **Cross-collective ledger result sharing:** Alongside cross-session mail, member workers on non-isolated collectives sharing an agent ledger also exchange coordination and result entries across sibling non-isolated collectives unless `shareAcrossCollectives` is `false`, subject to round barriers and information-flow restrictions ([audience.ts](../../src/domains/agentives/audience.ts); see [`ledger`](#ledger-coordinate-peer-workers-through-typed-entries)).

```text
gateway(op="call", capability="agents", args={action: "list"})
gateway(op="call", capability="agents", args={action: "list", to: "@gpu"})
gateway(op="call", capability="agents", args={action: "status", to: "session:abc123@gpu", timeoutSeconds: 15})
gateway(op="call", capability="agents", args={action: "inbox"})
gateway(op="call", capability="agents", args={action: "withdraw", mailId: "<mail id>"})
gateway(op="call", capability="agents", args={action: "send", to: "creator", text: "Corrected numbers: ...", replaces: "<mail id>"})
gateway(op="call", capability="agents", args={action: "send", to: "session:abc123", text: "Stop the build and switch branches.", urgent: true})
gateway(op="call", capability="agents", args={action: "assign", to: "session:abc123", title: "Audit retry backoff", note: "Check backoff bounds in src/domains/dispatch/", timeoutSeconds: 600})
```

## evidence: inspect canonical evidence and trust status

Reads evidence as JSON. A run's evidence is its sealed telemetry run scope, read through the read model's run record; see [Evidence](../architecture/telemetry.md#evidence). Source: [evidence.ts](../../src/tools/evidence.ts). Read class; sequential. It shares the trust projection behind `pancode evidence inspect`, so the model and the operator read the same record.

Arguments:

- `mode` (required). `list`, `inspect`, or `session`.
- `runId` (required for `inspect`). A dispatch run id.
- `sessionId` (required for `session`). This session's id; returns a bounded session summary.
- `cursor` (`list`). The next cursor from a prior page.

`list` returns a bounded newest-first page of at most 12 runs: run id, agent, outcome, seal integrity (`verified`, `unsealed` or `failed`), first-pass success, tags, totals with the renderer's token and cost wording, and a trust verdict per run, never finding prose or task text. `inspect` returns one run's seal integrity, trust axes, findings, gate verdicts, provenance, totals and, when the run's worktree authenticates, its worktree. `session` returns this session's runs and its task-board counts, and refuses another session's id with `evidence_foreign`. A session sees the runs it dispatched and the runs that ran in its project, also after their ledger rows age out. A run that has not settled has no evidence yet and is reported absent with `artifactAbsent: true` in the details. Results are capped at 16KB, and a truncated result stays valid JSON with a `preview`. Provenance requires this tool and Verifier may use it.

```text
gateway(op="call", capability="evidence", args={mode: "list"})
gateway(op="call", capability="evidence", args={mode: "inspect", runId: "r-42"})
gateway(op="call", capability="evidence", args={mode: "session", sessionId: "<this session id>"})
```

## limitation: record what a turn could not verify

Records a typed limitation receipt for the finish contract. Source: [limitation.ts](../../src/tools/limitation.ts). Read class; parallel. The tool is pure: it touches no filesystem and runs no shell, so the successful receipt in the session ledger is its whole effect.

Arguments:

- `scope` (required). What could not be verified, in one sentence.
- `reason` (required). `no-runner` (no runner exists or no project check applies to this change), `blocked` (a gate or denial stopped the check), `out-of-scope` (the task excluded it), `environment` (it cannot run here), `write-root` (the change needs paths outside the write roots), or `other`.
- `paths` (optional). Repository-relative paths left unverified, or for `write-root` the paths the change needs to write.

A dispatched write worker uses `write-root` when the change needs paths outside its write roots: it stops before editing, and the coordinator can widen the roots and continue the assignment as a new attempt ([fleet-dispatch.md](fleet-dispatch.md#asking-for-wider-write-roots)).

The first `reason` in a session that is not one of these values, such as one written as prose, is refused: the error lists each value with its meaning and nothing is recorded, so the model retries with a typed value. A later off-list reason in that session is filed under the closest category (`blocked` when it mentions a block, denial, permission, policy, safety or approval, otherwise `other`, never `no-runner`) and its text joins `scope`, so a model that repeats it still lands the call. In `pancode run` a recorded limitation fails the run with cause `limitation` unless its reason is `no-runner`. Call it once, before the final reply, when files changed and validation could not run. The finish contract accepts a successful `limitation` receipt inside the same window as the mutation scan in place of validation evidence. A rejected call (empty scope, unknown reason) leaves no receipt and does not count, and the assistant's prose never does. See [the safety model](../architecture/safety-model.md) for the finish gate.

```text
limitation(scope="CUDA kernels changed but no GPU is available here", reason="environment", paths=["src/kernels/solve.cu"])
```

## finish: declare how the turn ended

The main agent's completion declaration. Source: [finish.ts](../../src/tools/finish.ts). Orchestrate plane, read class, sequential. It registers only on the main session's registry and is always attached there; a dispatched worker never has it and declares its outcome in its report. The tool is pure: the call and its result in the session ledger are its whole effect.

Arguments:

- `state` (required). `done`, `partly_done` or `not_done`.
- `limitations` (optional). `{what, why}` entries, `why` one of `blocked_by_policy`, `missing_access`, `needs_decision`, `out_of_scope`, `out_of_budget`, `not_reproducible`, `tool_unavailable` or `other`. A `why` written as prose is filed as `other`, and its text joins `what`.
- `unverified`, `remaining` (optional). String arrays: what the turn left unchecked, and what is left to do.

The model calls `finish` as the only tool call in its response, with the final reply beside it or as text in the response that follows. A `finish` beside other calls is refused while its siblings run, and the model declares once it has their results; that sibling refusal is the model's own retry, so the session record and the model's context keep it while the transcript shows no row for it and the exit summary does not count it as a failed tool. `finish` is never a chain step either. When the current user turn already carries reply text, including text in the same response, the result reads `completion declared: <state>`, or `completion declared: <state> (<N> limitation(s))` when limitations are given, and ends the turn: no further model round runs.

A `finish` called before any reply text in the current user turn is not refused. It records its declaration, and its result adds `No reply has reached the operator yet: write it now as text, with no tool call.` instead of ending the turn. The next response, when it is text with no tool call, is the reply and ends the turn on that declaration; the declaration closes the turn only when that reply directly follows it. The `turn.settled` journal record counts these calls in `bareFinishRefusals`, and the loop guard's repeat detector treats every `finish` call as the same call whatever its arguments, so a run of bare calls stays bounded. The declaration comes only from the call's arguments; PanCode never reads a completion state from the reply text.

`finish` applies only to a turn that called another tool. A reply that called none (a greeting, an answer, a question back) is complete as text and never calls it; the tool description, the tool contract line and the unattended report rule state that same scope. An attended turn may leave `finish` out. An unattended turn (a headless `run`, a job, or a yolo continuation the host started, not a turn a middleware continuation request carries onward) that called a tool, wrote a reply, and ended without declaring gets one more round whose reminder asks for the declaration. That round runs at most once per operator prompt, and never when tools are locked or the turn ended on a turn-ending tool.

### Completion states

The host seals every ended turn as the claim beside its assessment. An undeclared turn is `declared: false`, assessed `unknown`. A declared turn is assessed as claimed, except that a `done` claim over an open obligation of the coordinator is assessed `partly_done`, and the sealed `facts` name each one:

| Fact | What is still open |
| --- | --- |
| `unvalidated_mutation` | The finish contract found a change with no validation or limitation after it. |
| `failed_check` | A check failed since the last change. |
| `uncollected_run` | A detached dispatch batch is ready to collect, or on a declared turn still running. |
| `open_task` | The task board still has pending or active items, or on a declared turn blocked ones. |
| `observation_budget` | A headless run's last read or search calls were refused by the spent observation pool, so what they would have shown went unseen. |
| `missing_output` | A file the operator named as an output does not exist when the turn is sealed. |

In the terminal a declared `done` the seal lowered shows one footer warning naming its facts, with open board tasks by id and title (three at most, then `+N more`) and who closes them: `declared done, assessed partly done: tasks still open: t2 Add a regression test, t3 Update the README (ask the agent to mark them done or dropped)`. `/tasks` shows the board.

A declared turn takes no continuation. The high-rigor finish gate does not re-prompt a turn that declared `partly_done` or `not_done`, and on a declared `done` what the gate would have asked for becomes a sealed fact, while the gate's reminder is still injected as a warning. An undeclared work turn keeps the existing continuations: the open-tasks nudge carries it onward once per operator prompt while board items stay open. A headless run carries the sealed completion in its `run_end` envelope, and `run --exit-code` maps an unfinished state to exit 1 ([Completion and `--exit-code`](exit-codes-and-output.md#completion-and---exit-code)).

```text
finish(state="partly_done", limitations=[{what: "GPU kernels untested", why: "tool_unavailable"}], remaining=["port the solver tests"])
```

## memory_note: keep a note for later sessions

Writes one unverified note about this repository for later sessions. Source: [memory-note.ts](../../src/tools/memory-note.ts) and [notes.ts](../../src/domains/memory/notes.ts). Orchestrate plane, read class, sequential. It is attached only to a main session that starts with `context.memory.surfaces.lessons` set to `agent` or `side` (the default) and memory on; a worker never has it. It never approves, promotes or rewrites a lesson or an operator's decision.

| Argument | Contract |
| --- | --- |
| `note` | Required. What a later session should know, at most 480 characters. |
| `command` | Optional. A command that succeeded from the workspace root in this session. The host binds it as the note's evidence. |
| `path` | Optional. A repository file read in this session. The host binds one quoted span of it as evidence. |
| `applies_when` | Optional. The condition the note holds under. |

Give `command` or `path`, not both. A `command` that has not succeeded from the workspace root in this session is refused, and so is a help, version or always-succeeding command such as `ls` or `echo`. A note with neither is stored for `memory_recall` only and is never promoted without the operator. The result names the note and what it is bound to, for example `Noted [mem-…], unverified, bound to the command that succeeded here.` Writing a claim the store already holds returns `Already noted […]`, or says that the claim is already a kept lesson or that the operator rejected it, and changes nothing.

A note becomes a lesson only after other sessions demonstrate it or the operator approves it; see [Notes, lessons and claims](proactive-memory.md#notes-lessons-and-claims). Once `context.memory.surfaces.lessons` leaves `agent` and `side` or memory is turned off, an attached tool refuses with `memory_note: note writing is off for this session`.

```text
memory_note(note="Run the contract tests with the slot wrapper.", command="scripts/test-slot.sh pnpm run test:contracts")
memory_note(note="The retry budget is set in one place.", path="src/core/defaults.ts", applies_when="changing retry behaviour")
```

## memory_recall: search task, lesson and note memory

`gateway(op="call", capability="memory_recall", args={query:"…", limit:8})`
searches this session's task-memory knowledge and procedural entries and the
durable records eligible for the current repository, runtime and agent: lessons,
and notes labelled `note, unverified`.
`query` is required; `limit` defaults to 8, with a maximum of 20. This is a
read-only orchestrator capability. It cannot save, propose or approve memory,
and workers do not receive it. No matches returns
`No task memory, lesson or note matched the query.` With
`context.memory.enabled: false` it refuses with `memory is off`. Source:
`src/tools/memory-recall.ts` and `src/domains/memory/recall.ts`.

## scratchpad: Panos's per-repository working scratchpad

`gateway(op="call", capability="scratchpad", args={op: "list"|"get"|"set"|"retire", ...})`
manages Panos's per-repository working notes for confirmed, non-shallow Git repositories, separate from operator durable memory (`records.json`). Orchestrator-only (workers do not receive it); `set` and `retire` require a writable turn and are classified as `write` actions while `list` and `get` are `read`. Each repository store lives at `<stateDir>/memory/scratchpad/<repoKey>.json` (up to `64` entries, `<= 512` characters per note, key slug matching `/^[a-z0-9][a-z0-9._:/-]{0,63}$/`, default `30`-day lifetime clamped to at most `90` days). Writes refuse secrets and credentials, and scratchpad entries are never evidence for `memory_note`. With `context.memory.enabled: false`, calls refuse with `scratchpad: memory is disabled (context.memory.enabled is false).` Sources: [scratchpad.ts](../../src/tools/scratchpad.ts), [scratchpad.ts](../../src/domains/memory/scratchpad.ts).

## decide: record a design decision

Appends the model's own design choice to the session decision board beside operator `ask_user` answers. Source: [decide.ts](../../src/tools/decide.ts). Read class; sequential, so two decisions in one batch cannot race the supersede lookup. Attached directly in an interactive TUI coordinator and behind the gateway in headless and ACP sessions. The call succeeds only in a session with a decision board; a worker's call is refused.

Arguments:

- `key` (required). Stable kebab-case name, at most 64 bytes (uppercase and underscores normalize to kebab-case).
- `value` (required). The option chosen, at most 512 bytes.
- `alternatives` (required). One to six rejected options, at most 256 bytes each.
- `rationale` (required). Why the choice won, at most 1024 bytes.
- `label` (optional). Short title, at most 128 bytes.
- `operator_words` (optional). Exact operator phrasing that motivated the choice.

Sizes are counted in UTF-8 bytes after trimming. A field over its cap is refused, and the error names the cap and the size sent, such as `decide: value exceeds the 512-byte cap (513 bytes)` or `decide: alternatives exceeds the 6-entry cap (7 entries)`.

The call appends one `decisionLedger` entry with `origin: "agent"` and returns the decision ref `<interviewId>/<key>`. A repeat key supersedes the earlier agent decision with the new rationale as its correction; an operator decision with the same key is never overwritten and the call fails. Dispatch seals every active ref onto the run request, envelope, and run record, and PanCode-controlled commits carry one `PanCode-Decision:` trailer per ref.

```text
decide(key="cache-key-shape", value="capability tuple", alternatives=["host id"], rationale="matches the existing buckets and survives fleet changes", label="Cache key")
```

## ask_user: host-owned operator interviews

Runs a host-owned interactive interview or single-question prompt with the operator, recording decisions and/or free-form answers. Source: [ask-user.ts](../../src/tools/ask-user.ts). Read class; sequential.

Arguments:

- `action` (optional). `ask` (default) to present questions; `complete` to finalise the interview and record compact decisions.
- `mode` (optional). `round` (default) to batch multiple questions; `single_question` for exactly one question.
- `questions` (optional array). For `action="ask"`, up to four question objects (always an array, also for one question; a bare string in it is read as that question's text) containing:
  - `question` (required): Question text prompt.
  - `header` (optional): Short header.
  - `options` (optional array): Suggested choices (`{label, description}`).
  - `multi_select` (optional boolean): Allows multiple selections.
  - `operator_only` (optional boolean): Marks a choice only the operator makes, such as which research question or hypothesis to pursue, or confirmation of a hazardous experiment. It must be the only question of its call. See below for how it is answered and recorded.
- `decisions` (optional array). For `action="complete"`, key-value objects representing settled configurations.
- `summary` (optional). Closeout explanation for `action="complete"`.
- `max_rounds` (optional number). Round limit for this interview (default 6, max 24).
- `exposure` (optional). `local` (default) or `outward`. `outward` marks a gate whose answer publishes or sends something outside the workspace (filing an issue or PR, posting a comment, pushing, releasing). In `default`, an outward gate parks for the operator, and the safety judge never answers it. See [safety-model.md](../architecture/safety-model.md).

After `action="complete"` closes an interview, a later `mode="single_question"` ask in the same turn opens a standalone question instead of returning `already_complete`. A repeated identical round is ignored, and the round limit closes the interview. The tool manages a stateful operator interview. The UI presents choices (with an implicit "Other" option for custom text input). Once completed, the final decisions are persisted as standard configurations in the session ledger, allowing the agent to proceed with the operator's answers.

What the operator sees is one box above the composer, sized to the round: the question header, the question with bold spans and hanging numbered lists, then every option with its whole description. A round of several questions names them all in a strip at the top. A question longer than the box scrolls with PgUp/PgDn while its options stay on screen. Enter records the focused option; `+` adds a note to it; `t`, or any words you type, opens a multi-line answer field (Shift+Enter for a newline, Esc back to the options); an option whose label says the operator will type, such as "Provided details" or "Other", opens the field on Enter. Space toggles a multi-select option, Tab and Shift+Tab move between the questions of a round, `a` opens the answers recorded so far, and `?` shows the decision's tier, effect, and reversibility. Each answered round is recorded in the transcript as the question headers and the answers.

In the TUI a round nobody answers within `safety.unattendedAfterMs` (default `300000`, 5 minutes; `0` waits forever) closes on its own and never picks an option: each open question closes unanswered (`timed out, no answer`), free-text questions included, an outward question is answered no, and a question whose recommended option leaves the workspace is answered that the step is not approved ([ask-user.ts](../../src/tools/ask-user.ts)). A round reaches the operator at `yolo` too; yolo removes approval cards, not questions. At `yolo` a `0` window reads as 300 seconds, and after a window lapses with no key pressed since, later rounds wait at most 30 seconds. A GUI or ACP client's round waits the shorter of the window and the client's request timeout, then resolves the same way. At `default` and at contained yolo an `exposure: "outward"` round shows no approval card before the question: the question is the operator's gate, and the outward call itself keeps its own. Either way the model is told that nothing was chosen and not to act as if it were; it does not take a declined outward or outside-the-workspace step and names it as an open decision in its final reply. Only those two answers are recorded on the decision board, as PanCode's; a question that closed unanswered records nothing. List the recommended option first.

An `operator_only` question is the exception. Nobody answers it for an absent operator: in the TUI the card shows no recommended pick and no countdown, so it waits for you however long `safety.unattendedAfterMs` is, and it waits at `yolo` too, with no countdown. When it closes unanswered, as an ACP interview request that times out does, the tool returns `operator_choice_unanswered`, records no decision, and ends the turn. Only the operator's own answer becomes a decision, and the decision board marks it `operator_choice`. `decide` cannot set that mark, and an `action=complete` decision with the same key leaves the operator's answer unchanged. A headless run has no `ask_user` unless `pancode run --answers` scripts the author. That file answers only `operator_only` questions and extension interviews, and an ordinary round is refused as having no operator. A scripted answer to an `operator_only` question keeps the `operator_choice` mark and also records `scripted` with the file and the entry that answered it ([Script the author with --answers](commands-and-modes.md#script-the-author-with---answers)).

Ask only when blocked on a decision the request does not answer. Never ask about anything the operator already stated: a request that names its own scope ("all tools", "read only") has answered the interview before it starts.

```text
ask_user(action="ask", questions=[{question: "Which database should we use?", options: [{label: "SQLite", description: "Local database"}, {label: "PostgreSQL"}]}])
ask_user(action="complete", summary="Operator selected SQLite.", decisions=[{key: "db_choice", value: "SQLite"}])
```

## page_operator: push a short alert to attached operators

Sends one short push alert per run over the attach v2 `page` channel. Source: [page-operator.ts](../../src/tools/page-operator.ts) and [host.ts](../../src/domains/attach/host.ts). Interact plane, read class, sequential. Registered directly only while an interactive TUI session has an attach host open at ceiling `approver` or `pair` (`/attach approve` or `/attach pair`); headless `pancode run`, ACP sessions and workers never list it.

| Argument | Contract |
| --- | --- |
| `text` | Required. Nonempty message, trimmed to at most 200 characters. |
| `urgency` | Required. `low`, `normal`, or `high`. |

At most one page is allowed per run; a duplicate call in the same run, or calling after the attach host closes or drops below `approver`, returns an error. Pages reach connected attach v2 `approver` and `pair` clients immediately and remain retained in memory (up to 10 pages, default 1-hour expiry) for replay when an eligible client connects. The first valid `page.ack` removes the page, posts a host notice and records a best-effort session entry.

```text
page_operator(text="Benchmark finished with a 12% regression; awaiting go/no-go.", urgency="high")
```

## report: draft a PanCode report for the operator

Reached through the gateway in the main session only; workers never get it. Source: [report-surface.ts](../../src/tools/report-surface.ts), [report.ts](../../src/tools/report.ts). It is for problems with PanCode itself, not provider errors, rate limits, failing tests, or the operator's project, and it never sends or deletes anything silently.

- `action: "draft"` takes `kind` (`bug`, `feature`, or `question`), `title`, `happened`, `not_known` (required, `[]` when everything was verified), and optional `operator_words`, `expected`, `reproduce`, and `area`. Call it once per distinct PanCode issue when reporting multiple issues together. PanCode adds versions and what it recorded, drops escape sequences and hidden characters, scrubs the text, saves the draft (up to 8 unsent agent drafts per session and 12 unsent agent drafts per install), and queues operator review once the turn settles. The result tells the agent it cannot send the draft. Only the operator's own review sends an agent's draft, in a terminal or in the desktop app's report dialog: never `report send --yes`, a session's `bash`, or ACP.
- `action: "status"` lists this session's reports (up to 15 newest rows as `id | state | kind | title` plus URL when sent).
- `action: "review"` queues the operator's review overlay once the turn settles (or falls back to a `/report send` notice when another panel is active, or prints the terminal `pancode report send` command when no interactive surface is attached). Pass `draft_id` for one `rpt_...` draft from this session, pass `draft_ids` (non-empty array) to review specific drafts together, or omit both `draft_id` and `draft_ids` to batch all unsent drafts in this session in creation order. Passing both `draft_id` and `draft_ids` is refused, non-owned ids from other sessions are refused without revealing cross-session state, and drafts already `sending`, `sent`, or `withdrawn` are skipped.
- `action: "offer"` asks the operator once through `ask_user` (Draft it, Not now, Don't ask again) under the same budget as PanCode's own suggestions. A no tells the agent not to raise it again, and "Don't ask again" sets `report.offers: off`.

A `bash` command that files a `gh` issue against panmorphic/pancode still runs, and its result gains a note naming `/report`. See [Report a problem to the maintainers](troubleshooting.md#report-a-problem-to-the-maintainers).

## artifact: plans, reviews, and reports

Named document writers reached through `gateway(op="call", capability="artifact", args={...})`. Atomic publication uses the same publisher as write and reports any post-publication durability warning. Source: [artifact.ts](../../src/tools/artifact.ts).

Arguments:

- `kind` (required). `plan`, `review`, or `report`.
- `content` (required). Full Markdown body.
- `title` (optional). Document title.
- `path` (optional). Override the default path under `.pancode/artifacts/`.

`kind=plan|review|report` writes a Markdown document to `.pancode/artifacts/PLAN.md`, `REVIEW.md`, or `REPORT.md` by default, so a turn nobody asked a file from never litters the working tree; `path` may override the destination but must stay inside the workspace. See [artifact-placement.md](../architecture/artifact-placement.md) for the full contract. When `content` does not already start with `#`, a non-empty `title` is prepended as an H1. The gateway preserves `details.kind` and `details.paths`. Writing an artifact does not end the turn: the turn continues so the model writes a reply the operator can read (one line is enough).

Skills are not artifacts. A skill is a `SKILL.md` folder, and the active skill trees (`.pancode/skills/`, `.pancode/plugins/`, `.pancode/extensions/`, and their user-scope counterparts) are operator-owned: model-side writes and deletes there are refused, reads are not. Draft a skill somewhere else in the workspace, check it with `pancode hub validate <path>`, and leave installation to the operator through `pancode hub install` or `/hub`. The `skill-authoring` shipped skill documents the format and craft rules.

```text
gateway(op="call", capability="artifact", args={kind: "plan", content: "# Migration plan\n\n## Step 1 ..."})
gateway(op="call", capability="artifact", args={kind: "report", title: "Benchmark results", path: "docs/reports/bench.md", content: "..."})
gateway(op="call", capability="artifact", args={kind: "review", content: "# Review: toolkit-v2\n\n## Findings ..."})
```

## configure_pancode: propose PanCode settings and connections with an approved diff

`configure_pancode` is how PanCode edits routes and configures itself: it previews one change or an atomic batch of changes, applies the reviewed proposal after operator approval, or rolls back a logged change to its recorded `before` snapshot. Source: [configure-pancode.ts](../../src/tools/configure-pancode.ts). Reached through the gateway; `preview` is read class and `apply` and `rollback` are write class; sequential.

| Argument | Contract |
| --- | --- |
| `action` | Required: `preview`, `apply`, or `rollback`. |
| `scope` | Optional: `user` (default, writes `settings.yaml`), `project` (writes `.pancode/settings.local.yaml` for `routes`, `routes.<key>` or `routeSets`), or live-only `session` / `thread` (applies `routes.<key>` without touching files; clear with `value=""` or `action="rollback"`). A `thread` route or a `session` `main`, `side`, `judge` or `use` route requires an operator approval card. |
| `path` | `preview` (single change, mutually exclusive with `changes`): the settings path. Eligible: `routes`, `routes.*`, `routeSets`, `chat.modelPicker.*`, `chat.maxOutputTokens`, `chat.prewarm`, `chat.cacheKeepalive`, `chat.replyLanguage`, `chat.retry.*`, `fleet.rosters`, `fleet.concurrency`, `fleet.limits.*`, `fleet.retry.*`, `context.compaction.*`, the `interface` display settings (`exitSummary`, `terminalProgress`, `outputDetail`, `mode`, `frameRate`, `fullscreenScrollbar`, `smoothStreaming`, `desktopNotifications`, `home`), and `connections.<id>`. |
| `value` | `preview` (single change): the new value as text. For `connections.<id>`, a JSON object with any of `runtime`, `url`, `defaultModel`, `wireModels`, `modelRouter`, `capabilities` and `auth` holding only `apiKeyEnvVar` (the name of an environment variable) or `oauthProfile`. |
| `changes` | `preview` (atomic batch, mutually exclusive with `path`/`value`): non-empty array of up to 25 `{ path, value }` objects with unique eligible paths, validated and applied together in one transaction and one approval card. |
| `proposalId` | `apply`: the id the preview returned. |
| `changeId` | `rollback`: optional id from `<state>/settings-changes.jsonl`; omitted defaults to the latest non-rolled-back `configure_pancode` change (or clears a live `session`/`thread` route). |

Each value is at most 8192 bytes. `preview` validates the whole resulting settings document and returns the changed values alongside a structured `details.diffDoc` (and `apply` and `rollback` attach one as well). Each changed leaf is one `path: old → new` line, an object value is compared key by key, unchanged batch entries are skipped from snapshots, and the preview shows at most 20 lines of 160 characters with `… N more changed values` after them. A `connections.<id>` proposal merges into the saved connection, so fields the tool cannot set (pricing, cache, lifecycle, concurrency, `trustedUnmediated`, runtime sub-settings) survive; a new connection needs a known runtime, a URL may not carry a user, password or key in its query, and removing or renaming a connection stays with the operator.

Where an operator can approve, `preview` returns a `proposalId`: an attended session at either `default` or `yolo` autonomy. `apply` then parks on the registry's confirmation rail with the exact diff on one approval card, `fleet-routing-settings` when any path in the proposal touches fleet routing and `pancode-settings` otherwise. Only the operator answers either card (the safety judge never sees them, they hold across unconfined yolo, and unattended cards auto-deny on a bounded window even if `safety.unattendedAfterMs` is `0`), and the approval is journaled. One proposal is pending per session, it expires after 10 minutes, and `apply` fails when any targeted saved value changed since the preview. Persistent saves write the whole batch atomically through the settings writer and append one line naming the change id, session, paths, changed values and `before`/`absentBefore` snapshots to `<state>/settings-changes.jsonl`.

`rollback` locates the named `changeId` (or the most recent non-rolled-back `configure_pancode` entry, pinning that resolved id for the approval card), validates every restored key against the eligible allowlist and connection field rules, shows an operator approval card with the restored values, restores the recorded `before` snapshot (removing keys recorded in `absentBefore`), and appends a `rollback` entry naming `rolledBackId` to `<state>/settings-changes.jsonl`.

Where nobody can approve, `preview` is a proposal only: a headless `pancode run` (including `--answers`) or a read-only run. It returns the diff and the operator's steps (the `/settings` area, `/routes`, `pancode routes set`, `pancode configure --edit`, or for a connection the `pancode configure --id ...` command) and no `proposalId`, and `apply` and `rollback` are refused for persistent edits and approval-gated live routes. The one function that decides this is `configurePancodeApplyRefusal`.

The tool refuses `safety.*`, `fleet.permissions.*`, `fleet.hosts`, `integrations.*`, `telemetry.*`, keybindings, auto-update and arbitrary paths, and never accepts a credential: the operator stores a key with `pancode auth login`, and only the operator changes autonomy, through `/settings`, `pancode configure` or `--autonomy`. A model shell call that runs PanCode's own mutating settings, credential, trust, verifier, fleet-host, doctor-fix, program, upgrade or `interop adopt -y` CLI is blocked at every autonomy level under `settings-authority`, however it is launched. Never edit routes for a one-off dispatch: pass `route` on the `dispatch` call instead.

A saved `apply` or `rollback` reports when the change takes effect, by the setting's effect timing. A live setting is picked up automatically once the settings watcher reads the save. A next-turn setting applies to the next request or dispatch, and running workers keep their settings. A restart-required setting needs a new session. `/reload [settings|hub|extensions|prompts|mcp|all]` re-reads those resources and reports what changed and what still needs a new session.

```text
gateway(op="call", capability="configure_pancode", args={action: "preview", scope: "user", path: "routes.coder", value: "copilot/claude-sonnet-5.5"})
gateway(op="call", capability="configure_pancode", args={action: "preview", changes: [{path: "routes.judge", value: "fast"}, {path: "context.compaction.threshold", value: "0.75"}]})
gateway(op="call", capability="configure_pancode", args={action: "apply", proposalId: "<id from preview>"})
gateway(op="call", capability="configure_pancode", args={action: "rollback"})
```

## restart_session: restart onto a rebuilt PanCode checkout

`restart_session(continuation, reason?)` asks to restart the session onto the build on disk after the model rebuilt the PanCode tree this session runs from. Source: [restart-session.ts](../../src/tools/restart-session.ts). Reached through the gateway; write class; sequential.

It registers only when the workspace is PanCode's own source tree and the session runs from that tree's build, and never on a worker. The operator approves the request on a card that shows the continuation and the optional reason; `continuation` is required and kept to its first 2000 characters. Approval never restarts mid-turn: the interactive terminal restarts once the turn ends and nothing is busy, the session resumes with its history, and the continuation arrives as its next message, the same path as `/restart <text>`. The tool is refused outside an interactive terminal session, at autonomy `yolo`, where nobody approves it, and after three model-requested restarts in a row; the last two refusals ask the operator to type `/restart`, which also starts that count over.

## self_compact: save a handoff note and compact context

`self_compact(note_to_self)` saves an exact handoff note, then the native host compacts the context before the task continues. Source: [self-compact.ts](../../src/tools/self-compact.ts). Read class; sequential.

`note_to_self` is required, nonblank, and at most 8192 UTF-8 bytes. It is preserved exactly, so include the objective, decisions, evidence, paths and next steps. Call it alone: it is a standalone gateway call, never a chain step or a sibling in a tool batch. A pending receipt is not proof that the work is done.

## vision: ask the configured vision model about an image

`vision(question, path?)` asks the separately configured vision model a question about a PNG, JPEG, GIF or WebP file. Source: [vision.ts](../../src/tools/vision.ts). Read class; parallel.

`question` is required. Omit `path` to inspect the most recent image attached in the session. Images over 20,000,000 bytes are refused. The result carries structured observations, an answer and the model's provenance, and the image contents are not sent to the main model. The tool errors with `vision: no \`vision\` route is set` until `routes.vision` (or `routes.side`) resolves to an image-capable model ([Routes](configuration-and-connections.md#routes)).

## consult: ask a fast decision model

`consult` asks the targets `routes.decide` resolves to. It is a direct tool in the main session, present only when `routes.decide` is bound at startup. `consult` ships as experimental. Nothing yet measures whether agents reach for it or whether it speeds anything up. Source: [consult.ts](../../src/tools/consult.ts). Read class; parallel. See the [System One guide](system-one.md) for the opt-in and the limits.

A call takes one form. `filter` scores things you do not hold against one criterion and returns only ids and scores:

| Field | Contract |
| --- | --- |
| `criterion` | One claim judged on each item alone, up to 200 characters. |
| `source` | `files` (with `paths`, workspace paths or globs), `output` (with `path`, an offload a truncated result named, and optional `chunkLines`), `capabilities` (MCP and gateway tools) or `items` (with `items`, your own id-to-text map). |
| `limit` | Matches returned, default 16, at most 32. `matchCount` still counts them all. |

A filter answers what a file is for, from its path and a digest of its leading comment, exports and imports. It misses behavior inside a body, which is a question for `grep`, and between a third and more than half of matches can be wrong, so treat filter as a way to narrow a list and read what it returns. An LLM route returns a label, so its matches carry no score.

`questions` asks typed questions over evidence you supply:

| Argument | Contract |
| --- | --- |
| `questions` | 1 to 4 items. Each has an `id`, a `kind` (`yesNo`, `pick` or `rate`), a `question`, and per kind `whenTrue` and `whenFalse` (both required), `options` (2 to 8 name-to-description entries) or `ladder` (2 to 8 rungs, lowest first). |
| `state` | Optional evidence object, at most 2048 bytes as JSON. The model sees nothing else. |
| `paths` | Optional, up to 8 workspace files whose head is sent as evidence with secrets redacted. |

A turn may make 3 consult calls. The tool changes nothing. It returns `answered: true` with what the engine said and the answering build, or `answered: false` with a note to proceed on your own judgment when no route gives a usable answer. The answer is advice, not a decision.

## Headless declared verifier commands

Declared and derived checks pass through the conservative action classifier and autonomy policy, and are admitted exactly as `bash` admits the same command. The policy engine resolves the call with the tool's own resolver, so the argv it scans, including any model `args`, is the argv that runs. A recognized test runner such as `python -m pytest` resolved through PATH runs in both modes. An unrecognized argv, such as `uv run python -m unittest discover -s tests` or an absolute interpreter path, asks in `default`, where a headless run denies it, and runs in `yolo`. Non-bare argv and project `requireConfirmation` entries also ask in `default` and run in `yolo`; damage-control rules still ask or block in both modes. Declaring a check does not bypass those gates. A TUI verify approval card names the resolved command beside the check id when resolution succeeds, and a worker's verify card names the command its policy resolved. Model `args` print as `args=<argv>`, masked as a refused command is and cut only by the card's length, unless the resolved command already ends with them. Prepare the environment before the run and inspect actual verifier receipts before claiming edit-and-verify success.

## Bounded main-runner jobs

### Repeat a task with /loop and the job tool

To repeat a task, enter `/loop <every> <task>` in the terminal, or call the `job` capability through the gateway. A bare `/loop` lists recurring jobs, and `/loop status`, `/loop pause`, `/loop resume` and `/loop cancel` control them; `/loop cancel` without an id acts on the one active loop and asks for an id when several are active, and `--now` also aborts the current run. The notice that confirms a new loop names `/loop status`, `/loop cancel` and `--now`. The job tool's `every_ms`, `count` and `timeout_ms` bound repeated work. A main job created without `timeout_ms` gives each occurrence an hour, and a `main_turn` follow-up gets its own hour instead of a command job's 60-second poll bound; an explicit `timeout_ms` bounds both. At `yolo`, when a main job's final occurrence or a follow-up stops and no later occurrence would pick it up, PanCode queues another turn, with a transcript notice and a `turn.continued` journal record, and a stop on the default clock also writes `job.clock_resumed`. The default clock, a loop guard lock or stop (the hard tool-call ceiling included) and a failed turn each spend one of 3 continuations per job, and a failed turn waits 1, 5, then 15 minutes first, or the provider's Retry-After if that is longer. Reaching the per-turn tool budget spends none, so that job continues until the cost ceiling or the loop guard ends it. A command job with a `main_turn` follow-up that runs out of starts before its condition matches wakes the main turn once with its last poll, and spends none either. It also wakes once after 5 consecutive failed polls while the job keeps polling, and no poll runs during that turn. The footer and `/loop status` show a job's failing polls and last exit code at every autonomy level. An explicit timeout never resumes. A job command, including a `/loop --command` poll, gets the environment `bash` gets: the process environment with credentials scrubbed by the sandbox rule, connection key variables removed and `safety.sandboxPassEnv` honored, so cluster variables such as `SLURM_CONF`, `MODULEPATH` or `LD_LIBRARY_PATH` reach it. At `yolo` it also gets `GH_TOKEN` and `GITHUB_TOKEN` when they are set. A job command always runs outside the sandbox. A failed poll's summary carries its first stderr line, which `/loop status` and the footer show next to the exit code. Below `yolo`, three consecutive infrastructure failures pause a recurring job; a turn the loop guard or the tool budget stopped does not count as one. At `yolo` it backs off until its count or deadline ends it.

A job created without `count` or `for_ms` stops after five starts. `/loop <every> --until-stopped <task>` and the job tool's `until_stopped: true` instead run a loop until you cancel it with `/loop cancel` or `/loop cancel <id> --now`, its `--until` condition matches, or the session ends. With `chat.loopsUntilStopped: true`, every loop or job created without a count or duration runs that way. Such a loop has no start count, no deadline and no continuation cap; past the 3 continuations the cap would allow, each further continuation waits 1, 5, then 15 minutes first, and one after a failed turn waits 15, so a loop guard lock on a free route does not restart the turn at once. After three consecutive infrastructure failures it backs off, up to five minutes between runs, instead of pausing; `until_stopped` cannot be combined with `count` or `for_ms`, and an explicit `until_stopped: false` overrides the setting. `/loop status` shows its runs so far. The session cost ceiling, the loop guard, each run's timeout and the pause on a permission refusal still apply. Otherwise monitoring stops at the first explicit limit reached: the start count, the `for_ms` (`--for`) deadline, a match, a stop or cancel, or the cost ceiling. `for_ms` bounds polling and follow-ups that have not started yet; a follow-up turn already running when the deadline passes keeps its own timeout and finishes. A loop that uses up its runs before its `--until` condition matches says so instead of reporting it finished. At `yolo`, a command job with an `until` and a `main_turn` follow-up that reaches its deadline before the condition matches wakes the main turn once with its last poll to report or continue; this spends no continuation and grants no further polling.

To wait on several conditions, such as CI and a cluster job, give one command job `also`: up to 7 further `{argv, until}` conditions next to its own `argv` and `until`. Each condition's executable is pinned and admitted like the job's own command. Every poll, PanCode runs each command and checks each predicate itself, and the job matches only when every condition holds in the same poll, so one command saying it is done never ends the wait for the others. `timeout_ms` bounds the whole poll, and a failing condition command fails the poll. The job tool result says how many conditions the job waits on, `/loop status` lists each one, and a deadline or out-of-starts wake names the conditions the last poll saw unmet. The job tool and yolo guidance tell the agent to wire every condition this way and never leave one only in the conversation, and to use `until_stopped` for open-ended waits. `/loop --until` takes one condition. PanCode does not check that every condition you named in the conversation is wired into a job.

### Wait on an MCP event

A `job` with `runner: "mcp_event"` subscribes to one event of an MCP server that offers the MCP Events extension (`io.modelcontextprotocol/events`) and starts nothing on a clock. Give it `server`, `event` and the `arguments` the event's `inputSchema` asks for; `gateway(op="find", kind="server", query=<server>)` lists the events a server offers and their delivery modes, and `pancode mcp test <server>` prints one `event` line for each. Creating or resuming the job checks that the server is trusted, that the creating turn may reach that server, that the event is listed with poll or push delivery, and that the arguments validate, and refuses otherwise. `prompt`, `argv`, `cwd`, `also` and `allow` do not apply.

Each batch of arrivals is one start. `until` is checked against one occurrence's `data`, and the job matches on the first arrival whose data meets it, or on any arrival when the job has no `until`. `on_match: "main_turn"` with a `follow_up` then wakes the main turn once, with the server, event name, event id, timestamp and data (at most 8 KiB, neutralized as server text) in the turn's preamble; `on_match: "notice"` posts a transcript notice. `every_ms`, 1000 by default, is only the least spacing between starts, so a burst of arrivals wakes the turn once. `count`, `for_ms`, `until_stopped` and `timeout_ms` bound the job as they bound a command job, and an event job holds no run slot while it waits.

PanCode uses push delivery (`events/stream`) when the event offers it and polls (`events/poll`) otherwise, at the server's `nextPollMs`, never faster than once a second, and again at once when the server says more are waiting. Event ids already seen are dropped, so a repeated delivery wakes nothing. A payload that does not match the event's `payloadSchema` is dropped and counted. When the server says events were lost (`truncated`), or PanCode's own buffer of 64 waiting arrivals overflows, the job posts one notice and the next wake says a gap occurred. The subscription cursor is saved with the job, at most every ten seconds, and a resumed job or a server that exits and is restarted resumes from it; a stdio stream is never ended for being quiet. A server error `NotFound`, `InvalidParams`, or `Unsupported` after the event list is read again ends the job, and `Forbidden` ends it as a permission failure; at `yolo`, an event job with a `main_turn` follow-up that ends this way wakes the turn once to say so, and `/loop status` shows the error. `ResourceExhausted` backs off and retries without failing the job. A subscription that was working and ends, because the server exited or closed the stream, subscribes again from the cursor about a second later. A connection that cannot be made backs off from one second up to five minutes, and each failed attempt is one failed run that spends a start, so below `yolo` three in a row pause the job unless it runs `until_stopped`; the first run after the subscription works again says so. Stopping or cancelling the job ends its subscription (`notifications/cancelled` for a stream). Event jobs run in the TUI and ACP sessions that own jobs; `pancode run` does not own jobs.

```json
{
  "action": "create",
  "runner": "mcp_event",
  "server": "ci",
  "event": "build_finished",
  "arguments": { "branch": "main" },
  "until": { "path": ["status"], "op": "eq", "value": "failed" },
  "on_match": "main_turn",
  "follow_up": "Read the failed build's log and propose a fix.",
  "until_stopped": true
}
```

A `job` with `runner: "main"` repeats its prompt on the main conversation lane. Prompt wording does not restrict capabilities. Set `allow` to an explicit list of capability names to enforce a tool boundary on every occurrence, including in YOLO:

```json
{
  "action": "create",
  "runner": "main",
  "every_ms": 30000,
  "count": 10,
  "timeout_ms": 60000,
  "prompt": "Poll agent events and respond to new mentions.",
  "allow": [
    "mcp_chat__poll_agent_events",
    "mcp_chat__send_message"
  ]
}
```

Call this capability through `gateway(op="call", capability="job", args=...)`. The allowlist is saved with the job and intersected with its creator's and current host constraints. It permits the gateway transport for the named capabilities; naming `gateway` alone does not authorize the tools behind it. Shell, file, dispatch and other MCP capabilities are denied unless included, and each denial is journaled as a `tool.decided` record. `allow: []` creates a main job with no tool capabilities. The create result and `monitor(job_id=...)` show the stored allowlist. To widen a job, create a new one; resume preserves its bounds.
