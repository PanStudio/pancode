# Session Lifecycle

The [context continuity guide](../guide/context-continuity.md) explains operator recovery after a paused handoff.

This page describes the implemented PanCode interactive, headless and ACP session lifecycles, on-disk ledger structures, tree-based conversation branching, checkpoints, and recovery protocols in the current source tree.

Source implementations: [session.ts](../../src/engine/session.ts) and `src/domains/session/`.

---

## 1. On-Disk Session Layout

Sessions are persisted durably on disk under the platform state root (`pancodeStateDir()`, resolving to `~/.local/state/pancode` on Linux, `~/Library/Application Support/pancode/state` on macOS, or `%LOCALAPPDATA%\pancode\state` on Windows). `XDG_STATE_HOME` (on Linux), `PANCODE_HOME` and `PANCODE_STATE_DIR` move it; see [Environment variables](../guide/environment-variables.md).

```text
<stateDir>/sessions/<cwdHash>/<sessionId>/
  meta.json               # PancodeSessionMeta JSON document
  current.jsonl           # Append-only structured session event ledger
```

- `<cwdHash>`: First 16 hexadecimal characters of SHA-256 of the absolute resolved working-directory path (`createHash("sha256").update(resolve(cwd)).digest("hex").slice(0, 16)`).
- `<sessionId>`: UUIDv7 generated at session initialization.
- Per-turn token accounting and prompt compiles are not session files. Each turn's context snapshot is a `context.snapshotted` record and each prompt compile a `prompt.compiled` record in the session's telemetry journal, `<stateDir>/telemetry/sessions/<sessionId>/journal.jsonl` ([Telemetry](telemetry.md#journals), [Context Engine](context-engine.md#token-accounting--ledger-snapshots)). A prompt compile records prompt hashes, section token estimates, fragment content hashes and the thinking level ([prompt-manifest.ts](../../src/domains/session/prompt-manifest.ts)), never prompt text.
- Each main model attempt journals a receipt of what it sent on its `call.settled` record in the same journal: the ledger cursor (high-water mark and leaf), the owning session and any fork parent, route facts, the tool choice and the request tail, with element digests rather than provider bytes ([attempt-receipt.ts](../../src/session-control/attempt-receipt.ts)). `pancode context working-set --verify <id|path>` renders the session at each receipt's cursor and owner, compares it with the receipt, reports each attempt as verified, not-verifiable (with the reason), external or mismatch, reconciles fold decisions against the fold records on the ledger, and exits 1 when any attempt mismatches (`src/cli/context-working-set.ts`).
- Session directories are created mode `0700` and `meta.json` and `current.jsonl` mode `0600`, whatever the umask. Boot also closes PanCode's existing state subdirectories that are open to group or other users.
- Deleting a session removes the directory without opening or parsing `current.jsonl`. `deleteSession` with `keepFiles` keeps `current.jsonl` and renames `meta.json` to `meta.deleted.json`, which drops the session from listings. The open session cannot be deleted. A delete takes the same lock on `meta.json` that a resume takes, reads `meta.json` leniently, and refuses a session whose owner process is still alive or whose unended record names no owner; CLI `pancode session remove` and ACP `session/delete` also refuse a session with child forks (`session_has_children`) and report open-session refusals as `session_live` or `session_open`.

`openSession` and `resumeSession`, the engine session store's reader and writer in [session.ts](../../src/engine/session.ts), locate a session by id under any `<cwdHash>` bucket, after rejecting ids that could traverse out of the sessions root.

---

## 2. Session Metadata (`meta.json`)

Session metadata is written atomically (a temporary file, `fsync`, then rename, through `safeResourceWrite` in `src/core/safe-resource-write.ts`) by `atomicWrite` in `src/engine/session.ts` and updated without closing via `src/domains/session/manager.ts:persistSessionMeta`.

```typescript
export interface PancodeSessionMeta {
  id: string;
  cwd: string;
  cwdHash: string;
  createdAt: string;
  endedAt: string | null;
  model: string | null;
  connection: string | null;
  pancodeVersion: string;
  build?: BuildStamp;     // commit, dirty flag, build id and build time when the bundle recorded them
  piMonoVersion: string;
  platform: string;
  nodeVersion: string;
  sessionFormatVersion: number; // CURRENT_SESSION_FORMAT_VERSION = 7
  owner?: { pid: number; host: string; birth: string | null };
}
```

`owner` names the process that last opened the ledger for writing, stamped on create and on every resume. With `endedAt` null it tells a session still open in another terminal from one whose process is gone. `resumeSessionState` checks the owner and publishes the new one under one cross-process lock on `meta.json`, so a resume of a session that is open in another process is refused with `session <id> is open in another process (pid <n> on <host>)`. An owner on another host cannot be probed and reads as live; the refusal then points at `pancode session terminate <id>`, with `--force` when its heartbeat is stale or it keeps no readable live record ([live-owner.ts](../../src/lib/heartbeat/live-owner.ts)).

The session domain extends the same file with `parentSessionId` and `parentTurnId` (set on forks), `lastCheckpointAt` and `lastCheckpointReason`, `pinnedLeafTurnId`, the workspace snapshot captured at session start, and the ordered `skillActivations`. A skill activation's own entry is appended to `current.jsonl` at once, while its copy in `skillActivations` is written to `meta.json` on the same 500 ms debounce as the ledger's append `fsync`, so a turn that loads several skills rewrites `meta.json` once; the writer also persists it on close ([extension.ts](../../src/domains/session/extension.ts)). The picker fields `name`, `labels`, `firstMessagePreview`, `messageCount`, `hasModelTurn` and `lastActivityAt` are derived from the ledger when sessions are listed ([history.ts](../../src/domains/session/history.ts)) and are not authoritative on disk. `listSessionListing` reads each session directory independently and returns readable `SessionMeta` rows apart from `UnreadableSession` records (`id`, `cwd`, `dir`, `path`, `reason`, `lastActivityAt`) so one unreadable ledger, malformed `meta.json` or unsupported format version never hides or fails the rest of the workspace; `listSessionsForCwd` returns only the readable list.

New sessions use format `CURRENT_SESSION_FORMAT_VERSION = 7`
([session.ts](../../src/engine/session.ts)), and both listing and opening judge
`meta.json` through one validator (`readSessionMetaFile` in
[session.ts](../../src/engine/session.ts)). A
version above 7 is refused before anything is written, with the reader's message `session was written by a newer PanCode (format version <n>, this build reads version 7): <path>. Upgrade PanCode to resume this session.`
Any other version, a missing one included, is refused with `Remove it with \`pancode session remove <id>\`.` An unreadable ledger entry fails with `session ledger contains an unreadable entry (<cause>): <path>. Remove it with \`pancode session remove <id>\`.` ([session-entries.ts](../../src/domains/session/compaction/session-entries.ts)).
ACP load and resume report these as `session_format` or `session_unreadable` without the path ([ACP](acp.md#error-envelope)).

Session admission checks metadata format before any recovering ledger read. It
validates replay entries and the ledger's session header before parking the current
session, so a refused candidate leaves the current session usable. Reopening a closed
session publishes in one atomic metadata write.

### Checkpoints

`performCheckpoint` ([checkpoint.ts](../../src/domains/session/checkpoint.ts)) is a two-stage write: the ledger appends are `fsync`ed, then `meta.json` is rewritten with `lastCheckpointAt` and `lastCheckpointReason`. Reasons in use are `shutdown` (session extension stop), `context-summary` (after a compaction summary lands), `context-handoff` (continuity transaction barriers), `restart` (before an interactive restart), and `close`, `fork` and `handoff`, which the ACP server writes before `session/close`, a fork or a handoff commit closes the live session's ledger. Nothing is written once `pancode uninstall` has removed the state root, so a late checkpoint cannot rebuild a deleted tree. The `shutdown` checkpoint shares the session's closing write: the one `meta.json` rewrite that stamps `endedAt` carries `lastCheckpointAt` and `lastCheckpointReason` with it. A new session's first `meta.json` write already holds its workspace snapshot.

### Recovery on open

The ledger is the only record of the conversation tree: opening a session derives the tree from the `message` entries in `current.jsonl` ([session.ts](../../src/engine/session.ts)). A torn trailing ledger line is skipped with one warning. A host killed before it wrote `endedAt` leaves an unended record; `endAbandonedSession` dates the end by the transcript's last write once the caller has proof that the host process is dead. It names the dead owner and runs under the lock a resume takes, so it never ends a session another process has reopened since.

---

## 3. Append-Only Context Ledger (`current.jsonl`)

The session ledger `current.jsonl` records all conversation events, model turns, tool executions, and checkpoints in strict append-only order.

### Header Line

The first line of `current.jsonl` is the canonical session header. A forked session adds `parentSession` (the path of the parent's `current.jsonl`) and `parentTurnId`:

```json
{"type":"session","version":7,"id":"01912a34-b567-7890-abcd-ef0123456789","timestamp":"2026-08-14T12:00:00.000Z","cwd":"/path/to/project"}
```

### Entry Taxonomy

Subsequent lines represent typed `SessionEntry` objects ([entries.ts](../../src/domains/session/entries.ts)). Every entry carries `kind`, `turnId`, `parentTurnId` and `timestamp`. The 19 kinds are:

| Kind | Content |
| --- | --- |
| `message` | User inputs, assistant responses, and tool calls and results. The `role` is `user`, `assistant`, `tool_call`, `tool_result`, `system` or `checkpoint`. A user payload carries the prompt `text` sent to the model, and may carry `operatorText` (the raw input before scaffold expansion) and `displayText` (the literal editor input when a prompt template or command expansion replaced it, rendered by the session picker and transcript replay). |
| `bashExecution` | An operator shell command: command, output, exit code, `cancelled`, `truncated`, an optional `fullOutputPath`, and `excludeFromContext`. |
| `custom` | Typed extension data (`customType`, `data`). `handoffSeed`, `handoffNote` and the operator recovery request are custom types. `pancode.host-insert` records a message the host put into the model's history itself (a reminder, continuation, required-tool, pinned, memory-restoration or recovery message) with its exact content and its place on the path, or retracts one, so a resumed request carries the same host messages the live one did. `pancode.step-chain` records the step chain's state at a leaf. |
| `modelChange`, `thinkingLevelChange` | Route changes: provider, model id and connection, or the new thinking level. |
| `fileEntry` | A file observation: path, operation (`read`, `write`, `edit`, `create`, `delete`), optional bytes and hash. |
| `branchSummary` | A summary standing in for upstream history at a branch point. Replayed as a user-role context message and counted as a turn start. |
| `compactionSummary` | The compaction checkpoint: `summary`, `tokensBefore`, optional `tokensAfter`, `firstKeptTurnId`, `trigger`, `messagesSummarized`, `usage`, `isSplitTurn`, active `userContext` and `skillContext`, and an optional `continuity` payload. |
| `sessionInfo` | The session display name, or a label for an earlier turn through `targetTurnId` and `label`. The last write wins and an empty label clears it. |
| `label` | A turn bookmark anchored to `targetTurnId`. |
| `protectedArtifact` | A path protected from later writes, with the reason and the validation command that produced it. |
| `skillActivation` | One skill activation with its source, hash and drift state. |
| `taskLedger` | Full session task-board snapshot with a stable board id, goal and subgoal states, active run ids, required validation evidence, and optional operator provenance through `origin: "user"` plus `userTaskId`. |
| `decisionLedger` | Branch-anchored snapshot of a completed or cancelled `ask_user` interview, or of a decision set the model recorded with the `decide` tool, including its timing, round count, settled values, superseded values, and operator corrections. |
| `workerRun` | A dispatched worker's identity: assignment id, run id, agent id, runtime and origin. Never worker output. |
| `contextEviction` | Policy, trigger, estimated token changes, and references to evicted observations or thinking blocks; the original bodies remain in the ledger. An eviction may carry a measured `anchor`: a session reopened with no live usage figure rehydrates its context estimate from the newest anchored eviction on the active path (`rehydrationRecord` in `src/domains/session/context-accounting.ts`), and falls back to the structural estimate when that record has no anchor or a recall or checkpoint follows it. |
| `contextRecall` | Reference, trigger, and token readmission for explicit recall or a matching reread. |
| `handoffTransaction`, `continuityCommit` | Durable records for staged context continuity and its committed checkpoint. See [Context continuity](../guide/context-continuity.md). |

```typescript
export interface MessageEntry {
  kind: "message";
  turnId: string;
  parentTurnId: string | null;
  timestamp: string;
  role: "user" | "assistant" | "tool_call" | "tool_result" | "system" | "checkpoint";
  payload: unknown;
}
```

`taskLedger`, `decisionLedger`, `workerRun` and the continuity records are context-free bookkeeping entries. They refold the `/tasks` and `/decisions` surfaces and enter evidence projection, but do not consume model-context tokens or become model messages by themselves.

### Write Durability & Atomicity

- Appends hold an open `O_APPEND` file descriptor across the writer lifetime (`src/engine/session.ts:openSync`).
- A complete UTF-8 line is written before its entry or tree node is acknowledged. Legal short writes continue from the remaining byte offset. Zero progress or a write error fails the append and attempts to truncate its partial bytes back to the previous length; rollback and cleanup failures retain their causes.
- `fsyncSync` is debounced by 500 ms (`APPEND_FSYNC_DEBOUNCE_MS`) during high-frequency streaming turns and forced for pending ledger writes on checkpoint (`persistTree`), explicit flush and session shutdown (`close`). A failed append retains the flush obligation for previously accepted bytes and rollback changes even when its descriptor is retired. Explicit flush failures remain visible and retryable.
- Atomic ledger replacements complete, flush and close their temporary file before publication. An incomplete replacement leaves the previous canonical ledger in place. These guarantees assume one writer per ledger. The lock on `meta.json` decides which process that writer is; no lock covers an individual append, and no transaction spans all session files.
- Torn last lines resulting from abrupt system crashes or power losses are tolerated by the ledger reader (`src/engine/session.ts:readSessionFileEntries`), which logs a warning and skips the incomplete trailing record. The same damaged line is reported once per process.

---

## 4. Conversation Tree Graph & Lineage

PanCode tracks all conversation turns as a directed tree graph, enabling non-destructive branching, navigation, and message forking.

### Tree Structure

Each node of the tree is derived from a `message` entry of the ledger:

```typescript
export interface SessionTreeNode {
  id: string;              // UUIDv7 turn identifier
  parentId: string | null; // UUIDv7 parent turn identifier
  at: string;              // ISO-8601 creation timestamp
  kind: "user" | "assistant" | "tool_call" | "tool_result" | "system" | "checkpoint";
}
```

### Active Path Lineage Selection

When an operator branches or switches turns using `/tree`, the next append point changes without mutating or deleting historical entries in `current.jsonl`.

The active path filter ([active-path.ts](../../src/domains/session/tree/active-path.ts)) traces ancestry back from the active leaf:
1. Resolves all `turnId` identifiers tracing back to the root `null` parent.
2. Selects all ledger entries explicitly matching these `turnId`s.
3. Both `/tree` (in-session switch) and `/fork` (new session branch) reconstruct the exact same state, strictly excluding any unanchored sidecar entries (`taskLedger`, routing notices, leafless `workerRun`) that appear after the chosen leaf's position.
4. For a `/tree` switch, the active pin is persisted to `meta.pinnedLeafTurnId` and cleared on the next append, so a switch survives quit and `/resume` without reverting to the abandoned tip via timestamp inference.
5. Prunes abandoned sibling branches from the context window supplied to the LLM.

After a `/tree` switch or a resume, the transcript, the footer totals, `/usage` and the working-set fold all follow the active path, not the whole file.

### Step chain

Under a template's `turnPolicy: step`, the step chain ([step-start.ts](../../src/session-control/step-start.ts)) is bound to its session and to the leaf its last step settled on. Each settled step writes a `pancode.step-chain` record on the active path and each dropped chain writes a clear, so a reopen at that leaf resumes the chain. A session switch or a resume takes the chain recorded on the leaf it arrives at, so a session left by a switch resumes its chain on return. A `/tree` navigation within the session writes the clear on the leaf it leaves, and a fork never reads its parent's chain, because a record names the session it belongs to. Either way the next step starts without a lead.

### Branch Forking (`/fork`)

`/fork` opens the message picker for an assistant turn. The fork (`src/domains/session/tree/fork.ts:forkFromState`) initializes an independent session branched from that turn:
1. Reads the parent's ledger and traces ancestry before the parent writer is touched, so a broken fork point leaves the parent open.
2. Creates a new session directory and metadata inheriting `cwd`, `model`, and `connection` from the parent.
3. Copies exactly the active path entries into the new session ledger. Entries written after the fork point are dropped when they are unanchored sidecars, compaction summaries, `handoffTransaction` or `continuityCommit` records, or an operator handoff recovery request. A fork never inherits permission to resume the parent's handoff. Host-insert, step-chain, eviction and recall records change only what the model is shown, so they are placed by the projection cursor instead: those on the path up to the fork message's successor are copied.
4. Stamps `parentSession` (the parent's ledger path) and `parentTurnId` in the new session header, and `parentSessionId` and `parentTurnId` in the new `meta.json`.
5. Closes the parent writer last, after the child is created, seeded and stamped.

### Handoff with `/handoff`

`/handoff` mints a successor session seeded with a reviewed document describing
what the current session settled. It is a session operation and only that: it
writes no memory promotion candidate, touches no memory record, and never calls
the task-memory bank.

The goal must be at least 12 characters and cannot be one of `continue`, `keep going`, `same`, `next`, `go on`, `proceed` or `resume`. A turn in flight refuses the command. The service is shared with other hosts in [handoff-service.ts](../../src/domains/session/handoff-service.ts), and the pure rules are in [handoff.ts](../../src/domains/session/handoff.ts).

The rule that makes the document trustworthy is read-ledger validation. PanCode folds
this session's persisted `read`, `edit`, `write`, `ls`, `find`, `grep`, and
`artifact` tool calls (plus its `fileEntry` records) into a set of
workspace-relative paths, through `filterEntriesToActivePath` so an abandoned
`/tree` branch contributes nothing, exactly as the task board folds its own inputs.
Every path the extraction round names is checked against that set and never against
the filesystem. A file that exists on disk but that this session never opened is
still an invention, so it leaves the file list and stands in the review document under
`Unconfirmed files`, with a line that says to check that each path exists.

The extraction returns decisions (at most 24), facts (32), files (48), commands (16) and open questions (16), each string cut at 512 bytes with a visible `…[truncated]` marker. A refused answer gets one repair round that quotes the parser's complaint. The round is capped at 4,096 output tokens.

Extracted decisions merge with the session's settled decision board
([decision-board.ts](../../src/domains/session/decision-board.ts)); board entries win on conflict and are
marked as settled. Superseded board decisions are history and do not travel.

The operator reviews the document in an overlay and may edit it in `$VISUAL` or `$EDITOR`. On accept, each of the source session's `pancode_flow_restriction` entries is copied into the new session ahead of the seed, because the document was drawn from restricted context and no document may exist unlabeled ([handoff-service.ts](../../src/domains/session/handoff-service.ts)). The new session then holds one `custom` entry of type `handoffSeed`
carrying the reviewed document, the originating session id, and the goal. It
projects into the model's replay as one user-role context message labelled as a
handoff from the named session, on the same seam compaction and branch summaries
use; it is never written as a fabricated user turn. The old session's
`skillActivation` entries are replayed into the new session so loaded skills carry
forward. The old session gains exactly one `custom` entry of type `handoffNote`
recording the target session id, and is otherwise untouched. Esc during review
cancels the whole handoff with nothing written in either session. A seed that cannot be written resumes the source session, whose ledger still holds its labels, and removes the new one.

The extraction round itself runs on the out-of-turn seam `/btw` uses: one call
against the session's live connection and model, the compiled message history as
read-only input, no tools, and no entry in the ledger. Its provider usage is
reported to `/usage` under a handoffs row and excluded from the turn count.

### Streaming Turn Settlement During Session Transitions

When an operator issues `/new`, `/resume`, `/tree`, or `/fork` during streaming, `settleChatBeforeSessionSwitch` cancels and awaits the in-flight turn so partial assistant records and completed tools settle before replacing the writer. A busy `/new` says it is cancelling the active run, and any follow-up queued behind that run goes back into the editor instead of being dropped, including one still expanding when the session changed. A slash command typed while a run is active cannot be queued or sent now with `Alt+S`, because the model would receive it as text. PanCode refuses it with a notice and keeps the draft, and `Enter` runs it now, cancelling the active run. Shutdown separately stops shell admission and drains the active operator command. Shutdown hooks default to 500 ms each; the operator-shell hook allows six seconds for its five-second TERM-to-KILL escalation, and worker process-group escalation uses a 500 ms grace. Descendants in the owned process group are signaled with it. Processes that daemonize or leave the group are not covered.

---

## 5. Session Resumption (`/resume`) & Working Directory Fallback

### Entry points

| Entry point | Behavior |
| --- | --- |
| `/resume` | Opens the picker. The picker lists only sessions that reached a model turn: an assistant message with text or a tool call, or a tool call. A session that was opened and never used, or whose only assistant turns were empty failures, is hidden, and an ended session is not drawn as a success because closing it does not show the run succeeded. |
| `/resume <id\|prefix>` | Resumes directly (`src/interactive/overlay-session-lifecycle.ts`). An exact id wins; otherwise the prefix must name exactly one session, and with no prefix match an exact session name must ([names.ts](../../src/domains/session/names.ts)). Without a match the command warns (`no session matches <target>` or `<target> matches N sessions`) and opens the picker with the argument as its filter. Matching runs over the sessions recorded for the current working directory and does not apply the picker's model-turn filter. |
| `pancode run --resume <id>`, `pancode run --continue` | Headless resume. `--resume` takes an exact id, a unique id prefix or a session name, resolved from the `meta.json` of the sessions recorded for the working directory without reading a ledger (`resolveSessionIdForCwd` in [history.ts](../../src/domains/session/history.ts)); an ambiguous prefix fails with `session prefix <id> is ambiguous; matches: <ids>`. `--continue` takes the most recent session for the working directory that reached a model turn, the picker's filter, and fails with `no previous session with a model turn recorded for <cwd>` when there is none. A session that cannot be resumed fails the run with exit code 2 instead of answering without its history. The two flags together, or either with `--agent`, are usage errors. |
| `pancode --resume [<id\|prefix>]`, `-r`, `--continue`, `-c` | Interactive startup resume, parsed by `extractGlobalFlags` in [argv.ts](../../src/cli/argv.ts) (#191). An id or prefix is resolved by `resolveSessionTarget` in [names.ts](../../src/domains/session/names.ts), the `/resume` resolver, in [pancode.ts](../../src/cli/pancode.ts) before the terminal is taken; a miss or an ambiguous prefix exits 2. The resolved id and `--continue` reach the same boot-time resume in the orchestrator as headless `run --resume`/`--continue`; interactive, a `--continue` with no session that reached a model turn starts a fresh session with a notice instead of failing. A bare `--resume` opens the `/resume` picker after the first frame. `--resume` with `--continue`, or either before a subcommand, exits 2. |

On a clean interactive exit PanCode prints a session summary that ends with the resume command, `pancode --resume <sessionId>`, standing alone on its own line so a triple-click copies a runnable command without a label in front of it. `interface.exitSummary` (`on` or `off`; default `on`) turns the summary on, and `interface.outputDetail` (`compact`, `standard`, `detailed`) sizes it ([defaults.ts](../../src/core/defaults.ts)). With `on` the card closes on a `resume` label row with the command on the row below it. With `off` PanCode prints only `To resume:` and then the command on a line of its own ([exit-summary.ts](../../src/interactive/exit-summary.ts)). A visit that neither reached a model turn nor resumed a session has nothing to resume, so it prints one line saying so, and nothing when `interface.exitSummary` is `off`. `pancode --session-file <path>` keeps a live JSON record of the interactive session at `<path>`: it is rewritten at every turn boundary and on every move into or out of a wait (`working`, `idle`, `awaiting-approval`, `awaiting-answer`), and the exit record (`state: "ended"`, with the outcome, exit code, usage and models) replaces it when the session ends ([session-file.ts](../../src/interactive/session-file.ts)). The flag is refused with a subcommand. The snapshot is kept by [exit-summary-collector.ts](../../src/interactive/exit-summary-collector.ts) and formatted by [exit-summary.ts](../../src/interactive/exit-summary.ts); the key is listed in [Commands and modes](../guide/commands-and-modes.md).

When resuming a session via `/resume` or a headless `pancode run --resume <id>` / `--continue`:
1. `src/domains/session/manager.ts:resumeSessionState` validates `meta.json` through `src/engine/session.ts:readSessionMetaFile` under the session meta lock.
2. `src/domains/session/cwd-fallback.ts:resolveSessionCwd` probes the recorded `meta.cwd` against the filesystem.
3. If the directory is invalid, it returns a typed failure reason:
   - `no-cwd`: `meta.cwd` is missing or empty.
   - `missing`: The directory no longer exists on disk.
   - `not-a-directory`: The path points to a non-directory file or broken symlink.
4. The TUI displays the `cwd-fallback` overlay ([cwd-fallback.ts](../../src/interactive/overlays/cwd-fallback.ts)) to choose a valid directory. A headless caller cannot display that overlay and fails the resume instead.
   - **Continue here** runs the session in the terminal's directory for this process (`bindWorkingDirectory`): the footer, `/tree` snapshots, session history and a fork that names no directory follow it. `meta.json` keeps the recorded directory, so the next resume asks again.
   - **Fork here** copies the session into a new session recorded in the terminal's directory.
   - **Cancel** switches back to the session that was current before the resume. With no other session to return to, it reopens the session picker, and closing that picker without switching keeps the resumed session as Continue here leaves it.

### What a resume restores

- **Transcript and model replay** follow the active leaf, which is `meta.pinnedLeafTurnId` when a `/tree` switch left one and the newest turn otherwise.
- **Route.** The recorded connection, model and thinking level come from the session metadata and the last `modelChange` and `thinkingLevelChange` rows ([resumed-route.ts](../../src/domains/session/resumed-route.ts)). They apply as a session-scoped override and are not saved to settings; session pins end with their session, and `/new` builds the fresh session header from the reset route view. A recorded connection that is no longer configured keeps the current route and prints a notice. An explicit CLI route flag (including `--routes` when its set names `main`, checked consistently across interactive and headless resume) wins over the recorded route.
- **Usage totals** for `/usage` and the footer come from the telemetry read model, which a resume or branch switch rebinds to the session, so a resumed session shows its own recorded numbers ([extension.ts](../../src/domains/telemetry/extension.ts)).
- **Boards and fold.** Task board, decision board and the working-set fold are refolded from the ledger.
- **Task-memory handoff offer.** Switching to a different session announces any task-memory handoff entries available from `.pancode/handoffs/` and tells the operator to run `/memory seed` to import them, see [Proactive memory](../guide/proactive-memory.md).

### Model-Facing Custom Entry Replay

When resumed or forked session history is replayed to the model, compaction summaries, branch summaries, and operator bash executions use standardized user-role text through [messages.ts](../../src/engine/messages.ts). Operator messages, assistant messages and tool results replay in full, byte for byte as the provider received them, so a resumed session keeps its original prefix. The 20,000-character cap in [session-replay-messages.ts](../../src/session-control/session-replay-messages.ts) applies to the standardized context text: summaries, operator bash output and system notes. Working-set projection runs before compaction counting and summary serialization, while raw ledger entries remain intact. Tool results hidden by summaries are discoverable with `context(scope="recall")` and recoverable by exact ref through the normal observation envelope. A body that destructive compaction already replaced inside the ledger itself cannot be recovered.

## How new sessions, resume and fork differ in history and workspace

PanCode provides distinct lifecycle operations for managing conversation continuity, history lineage, and workspace directories:

| Operation | Session ID & Ledger | History Lineage | Workspace (`cwd`) Behavior |
| --- | --- | --- | --- |
| **New session (`/new` or fresh launch)** | Mints a new UUIDv7 `<sessionId>` in `<stateDir>/sessions/<cwdHash>/<sessionId>/` with an empty `current.jsonl` containing only the session header. | Starts at turn 0 with a clean context window. Previous session turns, compactions, and memory working sets are not carried forward. While `context.memory.enabled` is on, the prompt can still carry approved `# Memory` records for this repository. With memory on or off, the session context framed into the first user message can carry one `Last recorded session here` line, shown in `/context`. It names the most recent other session in this directory that holds at least one operator message and has ended or been quiet for 10 minutes, skipping the new session's fork ancestors and children. The launchpad's `last here` line uses the same one-message threshold. The line quotes that session's name or first message with secrets redacted, and gives only the id and time of a session holding a flow restriction or a memory-off marker. Shared project tasks remain accessible on disk in `.pancode/user-tasks.json`. | Uses the active process working directory (`process.cwd()`). Computes a fresh `<cwdHash>` for the session directory. |
| **Resumed session (`/resume <id>`, `pancode --resume <id>` and `--continue` at startup, or `pancode run --resume <id>` and `--continue` headless)** | Reopens the existing session directory and writer. Continues appending new turns directly to the existing `current.jsonl` ledger. | Reconstructs the exact message history, compaction summaries, task board snapshots (`taskLedger`), and decision board states along the active leaf path (`meta.pinnedLeafTurnId` or latest tip). | Probes recorded `meta.cwd` against the filesystem (`resolveSessionCwd`). If the recorded directory was moved or deleted, the TUI offers `cwd-fallback`; a headless resume fails. |
| **Forked session (`/fork`)** | Mints a brand new UUIDv7 `<sessionId>` in a new session directory. Stamps `parentSession` and `parentTurnId` in the new session header. Leaves the parent ledger closed and immutable. | Copies the exact active path lineage up to `parentTurnId` from the parent ledger into the new session ledger, excluding later turns, abandoned sibling branches, and unanchored sidecars. Subsequent turns append only to the new ledger. | Inherits the parent session's `cwd`, `model`, and `connection` settings. Operates in the same workspace directory without creating a duplicate disk workspace. |
| **Handoff (`/handoff <goal>`)** | Mints a brand new session with a new ID. The previous session receives an immutable `handoffNote` entry and closes. | Replaces raw conversation turns with a single synthesized `handoffSeed` context message containing a reviewed distillation of settled decisions and validated read-ledger paths. The source session's flow restrictions are copied ahead of the seed. Loaded skill activations are replayed so skills carry forward. | Operates in the current project workspace directory, carrying forward validated project context while shedding conversation token weight. |

---

## 6. Session Export

`/export` replays the active branch through the same transcript projection used by the live TUI and `/resume`. With no path, it writes `.pancode/exports/<sessionId>-<local-date>.html`. The HTML document is self-contained, carries the active PanCode theme through converted ANSI styles, renders tool calls as semantic tool rows, references no external assets, and is capped at 2 MiB. If the transcript exceeds that limit, the export ends at a complete rendered row and states that later rows were omitted.

`/export --prompts` and `pancode session prompts` write only the operator's requests on each session's active branch, as Markdown numbered P1, P2 and on across sessions. Each prompt carries its local time, the model that answered it and the files its turn wrote or edited, shown relative to the working directory; replies, tool output and reasoning stay out. With no path the file goes to `.pancode/exports/<sessionId>-<local-date>-prompts.md` for one session or `prompts-<local-date>.md` for several, and `pancode session prompts` without a session takes every session of this directory, oldest first. The file is written with mode 0600, as private as the session files it comes from. See [transcript-export.ts](../../src/domains/session/transcript-export.ts).

An explicit path ending in `.md` keeps the plain Markdown form: a heading, UTC export instant, and a terminal-control-free fenced transcript. Export never changes the ledger or the active tree pin. Both formats follow the pinned active leaf and omit abandoned sibling turns.

---

## 7. Directory Handbooks and Project Overrides

During session context loading, `loadProjectPancodeMd` ([pancode-md.ts](../../src/domains/context/pancode-md.ts)) captures readable authored Markdown from root `PANCODE.md` handbooks and directory-scoped `PANCODE.override.md` files. The capture is frozen for the session. Init, refresh, and reset invalidate captured session inputs, refresh preserves handbook bytes, and captured-source hashes are retained separately in accounting and manifest metadata.

Which file wins in a directory, how an override resets the inherited chain, the 200,000-unit preload guard-rail, omission notices, and worker routing are specified in [Context Engine](context-engine.md#project-handbooks--preload-hierarchy). A route with tools disabled cannot retrieve an omitted suffix through session tools, so the omission notice names source paths and line ranges instead.

---

## 8. Prompt History and Input Recovery

The interactive editor provides process-local prompt history via `Ctrl+P` (previous) and `Ctrl+N` (next), bound as `tui.editor.historyPrevious` and `tui.editor.historyNext`:
- Accepted chat prompts, slash commands, local command executions, steering inputs, follow-ups, and interrupt messages are preserved in navigation history.
- Consecutive duplicates are collapsed.
- Rejected or malformed commands remain editable in the composer without polluting navigation history.
- Navigating forward past the newest entry restores the unfinished draft prompt.

---

## 9. Protected-Artifact Write-Ahead Journal

To guarantee that protected artifacts and validation locks survive unexpected crashes between tool execution and ledger commitment, PanCode maintains a write-ahead journal ([protected-artifact-journal.ts](../../src/domains/session/protected-artifact-journal.ts)):

- Location: `<stateDir>/protected-artifact-pending/<sha256(sessionId)>/<recordId>.json`
- Lifecycle:
  1. **Stage**: Before a mutating tool result is returned, the protected artifact registration is staged atomically to the journal directory.
  2. **Commit**: Once the turn completes and appends to `current.jsonl`, the staged journal file is unlinked.
  3. **Reconcile**: During session startup or resume, `reconcilePendingProtectedArtifacts` reads any leftover staged records and injects them into the protection engine before accepting user commands.

---

## 10. In-Session Task Board & Usage Accounting

- **Task Board** ([task-board.ts](../../src/domains/session/task-board.ts)): Maintains session task items as full `taskLedger` snapshots with `pending`, `active`, `completed`, `blocked`, and `cancelled` states. Stable board ids retain terminal board history; rows picked from the project operator inbox retain `origin: "user"` and `userTaskId` across `/resume`, `/fork`, `/views`, and evidence export. The project-scoped inbox itself lives at `.pancode/user-tasks.json`, outside the session directory.
- **Decision Board** ([decision-board.ts](../../src/domains/session/decision-board.ts)): Appends one branch-anchored `decisionLedger` snapshot when an `ask_user` interview completes or is cancelled. Superseding or correcting a value appends a new snapshot, preserving the earlier value and the operator-authored revision trail.
- **Usage Accounting** ([usage.ts](../../src/domains/session/usage.ts)): Aggregates session token counts across input, output, cache read, cache write, and reasoning tokens. Anchors against provider-reported totals on settled turns.
- **Aborted Turn Persistence**: When a turn is interrupted by `Ctrl+C` or a SIGINT signal, partial assistant output and completed tool executions are committed to `current.jsonl` before yielding the prompt, and an empty aborted assistant message is dropped.

---

## 11. Attach Protocol v2 and the Comms Manager

Interactive sessions, ACP hosts (`pancode acp --attach observe|approve|pair`), and headless hosts (`pancode run --attach observe|approve|pair`) can expose a local Unix socket under `<stateDir>/live/<sessionId>.attach.sock` (`pancode session list` and `pancode session status` report `attachAvailable: true` while the socket exists) so a second terminal or voice client can attach (`/attach`, `pancode session attach`; `src/domains/attach/`, [attach-host.ts](../../src/session-control/attach-host.ts)).

### Protocol, roles, and session following

- **Framing and versioning** ([protocol.ts](../../src/domains/attach/protocol.ts)): newline-delimited JSON (`{ v, type, ... }`), client lines capped at 16 KiB (`ATTACH_CLIENT_LINE_MAX_BYTES`), message bodies at 8 KiB (`ATTACH_SAY_MAX_BYTES`), and transcript blocks at 2,000 characters. The host speaks attach protocol v2 (`ATTACH_PROTOCOL_VERSION = 2`) and refuses client lines with any other version as `unsupported-version`.
- **Role ceiling**: Roles are ordered `observer < approver < pair`. Each client holds the lower of what it asked for and the host's live consent ceiling (`effectiveAttachRole`). Changing consent re-evaluates every connected client immediately (demoting or disconnecting clients above the new ceiling). Every client holds `hello`, `bye`, and `brief`; `approver` adds `approve`, `deny`, `reply`, `ask`, `page.ack`, `talk`, and `talk.cancel`; `pair` adds `say` and `interrupt`. Refused or malformed commands disconnect the client after 8 failures (`REFUSAL_LIMIT`).
- **Hello replay and v2 events** ([host.ts](../../src/domains/attach/host.ts)): After `hello`, v2 replies include a `manifest` (`commands` and `instruction`), replay up to `REPLAY_TAIL` (200) transcript blocks, current `status`, pending approval cards (`approval.open`), open `ask_user` question rounds (`question.open`), and up to `ATTACH_PAGE_QUEUE_MAX` (10) unacknowledged pages oldest first. Live v2 events include `answer`, `brief`, `event` (run and job lifecycle updates), `question.open` and `question.closed` (forwarding `ask_user` tool rounds with all-or-nothing `reply`), `page`, `talk.delta`, and `talk.done`. Both `status` and `brief` frames carry structured `tasks` (`AttachTasks` in [protocol.ts](../../src/domains/attach/protocol.ts)) merging local plan and operator tasks with the session's assigned and held agent-mail tasks and sanitized `activeTool` progress, broadcasting updates when the task digest changes and feeding the `comms` context ([comms.ts](../../src/domains/attach/comms.ts)).
- **Paging the operator**: While a TUI session has an attach host open at ceiling `pair` or `approver`, `AttachPagePort` ([index.ts](../../src/domains/attach/index.ts)) exposes the `page_operator` tool ([page-operator.ts](../../src/tools/page-operator.ts)). Each page carries a spoken body of at most 200 characters (`ATTACH_PAGE_TEXT_MAX`), an urgency (`low`, `normal`, or `high`), a 1-hour lifetime (`ATTACH_PAGE_TTL_MS`), and a timestamped id, capped at one page per run. The first `page.ack` removes the page from the replay queue and appends a `"Paged the operator: <text>"` note to the session ledger.
- **Terminal following**: `/attach` follows the terminal across session transitions (`session.parked`, `session.reattached`, and session reset): the host closes the departed session's socket with a notice and opens on the next active session as soon as it has an id.
- **Voice register seam**: Messages sent through `ask`, or through `say` by a client labeled `panvoice` (`ATTACH_VOICE_LABEL`), receive the `identity.voice-register` fragment as a `<system-reminder>` ahead of the turn text ([voice-register.ts](../../src/domains/prompts/voice-register.ts)), leaving the cached system prompt untouched.

### Comms manager (`talk` beside the main loop)

The comms manager ([comms.ts](../../src/domains/attach/comms.ts)) answers v2 `talk` requests on the `comms` side route (defaulting to `main` in `defaultRoutes`) beside the main agent loop so spoken check-ins never interrupt ongoing work.

- **Cache-oriented prompt layout**: The system prompt holds Panos's spoken persona, rules, and a recent-transcript pack (`PACK_MAX_CHARS = 6,000`). At `hello`, `warm()` sends a 1-token request to prime the route's prefix cache; after at least one `talk`, settling a main run rewarms the pack once the session is at rest. Each `talk` sends one user message containing `brief()`, the latest operator request, transcript deltas since the pack (`SINCE_MAX_CHARS = 2,000`), optional memory recall (`RECALL_MAX_CHARS = 1,200`), up to 6 prior call exchanges (`CALL_MEMORY`), and the channel (`voice` framed with `withVoiceRegister`, or `text`).
- **Streaming clauses and `steer` handover**: Only one tool is declared (`steer`), which hands actionable instructions to the main loop as a pair `say`. Completed clauses stream to the client as `talk.delta` frames (`CLAUSE_MIN_CHARS = 20`). When the model starts a `steer` tool call, `onToolCallStart` flushes the spoken acknowledgement immediately (or speaks `"On it."` when no preamble preceded the call) before the call arguments finish streaming.
- **Single-flight, barge-in, and live authority**: Each client may have at most one `talk` in flight; concurrent talks are refused, and `talk.cancel` aborts the active one. Once a steer acknowledgement has been spoken, a barge-in stops further deltas while allowing the announced steer to complete (or reporting if handover was refused). The actor's role is read live at steer time so a client demoted or disconnected while a reply streams cannot steer the session.

---

## 12. Cross-Session One-Hop Agent Mail

Sessions on the same machine, and across user-registered fleet hosts, coordinate through a durable file-backed mailbox (`src/lib/mailbox/`) and the agentives mail host (`src/domains/agentives/mail-host.ts`, `mail-reach.ts`, `mail-lines.ts`, `mail-relay.ts`, `mail-remote.ts`, `mail-tool-activity.ts`, `workspace.ts`), exposed to models through the `agents` tool (`src/tools/agents.ts`) and shared across TUI, headless, and ACP via [mail-delivery.ts](../../src/session-control/mail-delivery.ts).

### Mailbox layout and delivery

Each listening session opens `<stateDir>/mailbox/<sessionId>/` with owner-only permissions (`0700` directories, `0600` files): `owner.json` (pid, birth token, host, opening token), `incoming/<uuid>.json` (capped at `INCOMING_MAX = 256` unclaimed envelopes), `claimed/<uuid>.json`, `receipts/<uuid>.json` (first-wins admission receipts retained for 48 hours so late cross-host reconciliation always finds them; [store.ts](../../src/lib/mailbox/store.ts)), `active-tool.json` (owner-fenced ephemeral active-tool progress sidecar; [mail-tool-activity.ts](../../src/domains/agentives/mail-tool-activity.ts)), `control/req/<uuid>.json` and `control/res/<uuid>.json` (owner-fenced local control bridge for `pancode worker --mail`; [control.ts](../../src/lib/mailbox/control.ts)), a wake nudge socket `<stateDir>/mailbox/<sessionId>.sock` (a Windows named pipe on win32), and staged child-launch records under `<stateDir>/mailbox/.launch/<token>.{json,taken,child}` (24-hour TTL). Intake claims an envelope by hard-linking it into `claimed/`, ensuring at-most-once processing. Receivers wake via socket nudge, `fs.watch`, or periodic poll; keystrokes are never injected into a peer's terminal.

What the host admits reaches the model through `mail-delivery.ts`, by how busy the session is:

- **Idle**: the mail starts a machine turn (attended sessions only).
- **Busy, at the next steering slot**: mail its sender marked `urgent`, a task receipt delivered to the task's assigner (`blocked`, `done`, `failed`, `timeout`; `claimed` stays silent), and every `reply` enter the steering queue, so a session in a long turn reads an answer it is waiting on before that turn ends.
- **Urgent creator or operator mail interrupts foreground commands**: explicit `urgent` `message` or `reply` mail from the session's ledger-recorded direct creator, or an explicit `urgent` host-side operator `message`, sets `interruptCommand: true` (`grantsCommandInterrupt` in [mail-host.ts](../../src/domains/agentives/mail-host.ts)); same-workspace peers and non-urgent mail never receive command-interrupt authority. While the steering queue is unheld, that marked steer fires `CommandInterruptChannel` ([turn-queues.ts](../../src/session-control/turn-queues.ts)), which stops an active foreground `bash` (non-`background`) call ([bash.ts](../../src/tools/bash.ts)) or `run_script` call ([run-script.ts](../../src/tools/run-script.ts)), or aborts it before launch if urgent mail is already pending, so the session reads the urgent mail without waiting for a long-running command to finish.
- **Child active-tool progress sidecar**: `mail-delivery.ts` tracks active tool calls and publishes a reduced snapshot to `<stateDir>/mailbox/<sessionId>/active-tool.json` through [mail-tool-activity.ts](../../src/domains/agentives/mail-tool-activity.ts), fenced against `owner.json` so a closed or replaced session never overwrites a successor's file. The sidecar records only an allow-listed tool label (`bash`, `run_script`, `verify`, `monitor`, `dispatch`, `gateway`, or `tool`), start and last-output timestamps, cumulative output bytes when exposed (`bash` and `run_script`), and the count of other concurrent calls, never command arguments, paths, output text, or credentials; output-only counter updates throttle to once per second, and the sidecar is unlinked when idle or closed.
- **Busy, at the turn boundary**: every other delivery (a message, a task assignment, a host notice) enters the follow-up queue. The seam records each such delivery with its queue entry and steers one waiting-mail notice: a single line that counts the waiting mail, names each by kind, sender short id and name, and task id or the first 60 characters of its text, and gives the call that reads it now, `gateway(op="call", capability="agents", args={action:"inbox"})`. While that notice is still queued, a later arrival withdraws it and steers an updated one, so notices never stack; once the run has taken it, the next arrival gets a fresh notice.
- **`action:"inbox"`**: returns the full rendered text of every mail still waiting for the turn boundary and counts it delivered. The seam removes each still-queued follow-up entry, drains deliveries no queue has taken yet, withdraws a waiting-mail notice that is still queued, and marks a task read this way as injected, so it is settled from the run in flight as a task the run took from the queue is. With nothing waiting it answers `No mail is waiting.`
- **Withdraw**: a sender takes back a `message` or `reply` with a `withdraw` envelope whose body names the mail id (`agents` `action:"withdraw"`, or `replaces` on a send or reply, which withdraws first and then sends). The receiving host settles it inside its wake, before it answers the claim, and never hands it to the model. Admission is the original mail's reach plus one rule: the named mail must be a message or reply that same sender sent to this session, not a task, a receipt or an operator message. The host then asks the seam through `MailHostOptions.withdraw(mailId)`. The seam gives the mail up only while the model cannot have read it: from its own list of deliveries no queue has taken, or by removing the follow-up or steering queue entry it recorded for that mail. It then brings the waiting-mail notice in line (re-steered without the mail, or removed) and emits `[PanCode] <origin> was withdrawn by its sender before this session read it.` An entry the run took, a mail `inbox` handed over and a mail a machine turn carries are delivered and stay so; with no seam the answer is delivered too. The receipt stays `accepted` and carries `outcome: "withdrawn" | "delivered"`, so too late is not a refusal. Both halves are ledger lines like any envelope (`out` on the sender, `in` with the outcome on the receiver), and a mail withdrawn once answers `withdrawn` to a repeat.
- **Waiting tools yield on mail**: every entry the mail seam steers (urgent mail, a receipt, a reply, the waiting-mail notice) wakes the wait-yield channel a pending operator steer wakes, at once and without the triage grace. `monitor` wait and collect, job waits and an attached `dispatch` return early with `A message is waiting (operator or agent mail); the wait yielded early so you can read it. Background runs continue independently.` Follow-up entries and held queues never yield a wait.

### One-hop creation-tree reach

Admission separates **strictly one-hop task control** from **same-workspace peer messaging** (`kinOf` and `reachRefusal` in [mail-reach.ts](../../src/domains/agentives/mail-reach.ts)), checked identically by the sender before writing an envelope and by the receiver at admission, using each session's own agent ledger:

- A session has at most one **boss** (its direct creator, recorded when a newly created session claims its launch token; resumed sessions never claim launch tokens) and a **direct team** (children recorded in its own ledger).
- A boss may `message`, `reply`, `assign`, and `close` its direct children, but may not send task receipts to a child.
- A child may `message`, `reply`, and send task `receipt`s to its boss (for tasks that boss assigned), but may never `assign` tasks to or `close` its boss.
- **Same-workspace peer messaging**: `kinOf` checks direct kin (`creator` and `child`) before workspace checks. Other live sessions belonging to the same trusted canonical workspace (`workspaceKeyOf` in [workspace.ts](../../src/domains/agentives/workspace.ts) over `canonicalCheckout` in [project-root.ts](../../src/core/project-root.ts)) classify as `peer` and may exchange `message` and `reply` envelopes across sibling or multi-hop pairs. `canonicalCheckout` folds vouched linked worktrees into their main checkout's project key, resolves a non-Git directory to its nearest qualifying marked ancestor when present (or otherwise treats the directory as its own project root), and fails closed on forged `.git` pointers or unreadable linked-worktree metadata (while an unreadable `.git` file itself falls back to `kind: "main"`), and `workspaceKeyOf` also fails closed on missing or blank `cwd`. Task control (`assign`, `receipt`, `close`) stays strictly one hop and is refused between workspace peers with a message naming the owning creator to instruct instead, or noting that the operator started the target session.
- Sessions in different, unknown, or untrusted workspaces (`unrelated`) are refused on every operation, with the refusal naming the owning creator to instruct instead or noting that the operator started the target session.
- Heartbeat `createdBy` metadata is read-only: it lays out the full visible tree (`treeOrder`) and surfaces orphans in `agents` listings, and never grants send authority. While same-workspace peers can message and reply across hops, task control stays strictly one hop and only host-side operator actions (`operatorSend`) cross arbitrary unrelated hops; operators act directly on sessions through PanCode window and session controls.

### Cross-host agent mail relay and task watching

Sessions on different machines communicate over a single-pipe SSH relay (`RELAY_PROTOCOL = 3`, [relay.ts](../../src/lib/mailbox/relay.ts), [mail-relay.ts](../../src/domains/agentives/mail-relay.ts), [mail-remote.ts](../../src/domains/agentives/mail-remote.ts)) using explicit `session:<id>@<hostId>` addresses (`agents` `list` accepts `to="@<hostId>"` for remote discovery):

- **Registered-host pinning** ([registered.ts](../../src/lib/mailbox/registered.ts)): every outbound dial, launch staging, discovery lookup, pair open, watch subscription, and boot resume reads `fleet.hosts` exclusively from the user's `settings.yaml`, never from project settings, caller-supplied endpoints, or wire frames. Each registration is pinned by `{ hostId, endpointHash }` (SHA-256 over normalized connection fields). Deleting or modifying a registered host immediately fences active relays, stops reconnect timers, cancels waiters and watchers, invalidates routes, and explicitly settles queued outbox mail.
- **Single-pipe SSH relay and mutual HMAC-SHA256** ([relay.ts](../../src/lib/mailbox/relay.ts), [control.ts](../../src/lib/mailbox/control.ts)): each lead opens one outbound `ssh -T <host> <pancodeEntry> --mail` pipe running the domain-free `pancode worker --mail` helper over NDJSON frames capped at 256 KiB (`hello`, `list`/`listed`, `open`/`opened`/`confirm`/`denied`, `launch`/`staged`/`claim`/`claimed`, `mail`/`receipt`, `watch`/`snapshot`/`unwatch`/`end`, `error`). Both ends exchange 32-byte nonces (`leadNonce`, `challenge`) in `hello` and never trust wire-claimed `host`, `workspace`, `cwd`, `createdBy`, or `kin`. Direct creator/child pairs prove identity with directional mutual HMAC-SHA256 over their ledger-recorded 128-bit launch token (`computeChildListProof`, `computeOpenProof`), while cross-host same-workspace peers prove identity with directional mutual HMAC-SHA256 over each side's locally derived `crossHostWorkspaceKeyOf(cwd)` ([workspace.ts](../../src/domains/agentives/workspace.ts), hashing only the normalized network `origin` URL and sorted root commit hashes while failing closed on non-Git directories, shallow clones, credentialed or local remotes, and empty repositories) under 60-second renewable peer leases (`PEER_LEASE_MS`).
- **Two-sided mail-reach parity and side-isolated storage**: both ends enforce `reachRefusal` over a strictly restricted `createRoutedCreationTree` ([mail-remote.ts](../../src/domains/agentives/mail-remote.ts)) that never reads heartbeat `createdBy` or `cwd`. Inbound relayed envelopes receive locally constructed `RelayedProvenance` wrappers and never carry operator mail. Transport routes (`mailbox/.routes/<peer>/<local>.<side>.json`, where `<side>` is `lead` or `return`) and durable outboxes (`mailbox/.outbox/<peer>/<local>/<side>/<id>.json`, 24-hour absolute retry TTL) stay isolated per `(local, peer, side)`. Background receipt watching and boot reconciliation ([mail-receipt-watcher.ts](../../src/domains/agentives/mail-receipt-watcher.ts)) reconcile pending and routed envelopes against durable 48-hour receipts without requiring a surviving route, emitting one non-interrupting host notice on late refusals or unconfirmed delivery.
- **Cross-host and attach task watching** ([watch.ts](../../src/lib/mailbox/watch.ts), [control.ts](../../src/lib/mailbox/control.ts), [host.ts](../../src/domains/attach/host.ts)): `pancode worker --mail` uses owner-fenced `mailbox/<sessionId>/control/{req,res}/` requests for discovery (`list`), pair opening (`open`), and watching (`watch`); ordinary relayed mail bypasses control requests and is delivered directly to the target mailbox via `postRelayedEnvelope` and durable receipts ([relay.ts](../../src/lib/mailbox/relay.ts), [store.ts](../../src/lib/mailbox/store.ts)). Direct creators supply a launch-token HMAC proof (`computeWatchProof`) to stream change-detected `SessionView` snapshots carrying the child's live state, surface, sanitized `activeTool` snapshot from `active-tool.json`, and `TaskView` records for tasks that creator assigned (verified before display by `verifyWatchedSessionView`). On the same machine, attach protocol v2 `status` and `brief` frames include the session's merged plan, operator, assigned/held mail tasks, and `activeTool` progress so attached clients and `comms` monitor work without interrupting the main loop.

### Turn admission, receipts, and deadlines

- **Turn intake**: Admitted mail renders under the untrusted-content banner with its sender's address. On an idle attended session, it starts a machine turn (and titles a mail-started session from the mail's subject); on a busy session, receipts, replies and `urgent` mail enter the steering queue and other mail enters the follow-up queue behind a waiting-mail notice (see Mailbox layout and delivery). Headless sessions never start autonomous turns for idle mail. Mail never reaches approval cards.
- **Outcome-only receipts**: Task receipts wake the assigner only on outcome states (`blocked`, `done`, `failed`, `timeout`); `claimed` is recorded silently in the ledger and shown in listings without starting a turn. If the turn carrying a held task ends without an explicit report, `mail-delivery.ts` settles the task from how that turn ended.
- **Deadline cancellation**: When a held task reaches its deadline, queued mail is withdrawn unrun, or an active turn carrying it is stopped through the loop's normal cancel path (`Esc`), naming any surviving detached worker batches in the timeout receipt. Other tasks carried by that same stopped turn are spared (not failed) and handed back to the model once the turn settles.
