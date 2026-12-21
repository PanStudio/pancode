# Artifact Placement

PanCode assigns generated harness artifacts a home according to who reads them.
The placement convention is that **the repo working tree holds files a human asked for.**
The `artifact` tool defaults to the project-local `.pancode/` directory; other
harness stores use the project-local or XDG paths listed below. This convention
does not constrain every file an admitted `write`, `bash`, or script call can create.
PanCode writes `.pancode/.gitignore` itself, so generated files stay out of Git and
what an operator authors there can be committed.

This page is the contract. [artifact-paths.ts](../../src/core/artifact-paths.ts) is the code that
implements the part of it the `artifact` tool owns, and [xdg.ts](../../src/core/xdg.ts) resolves the
four per-machine roots.

## Three audiences

| Audience | What it means | Where it goes |
| --- | --- | --- |
| Human deliverable | A file the user asked to keep, and will read and commit | Repo working tree, at the path the user named |
| Human transient | Something a human may want to read once; losing it costs nothing | Project-local `.pancode/` (normally gitignored) |
| Agent-to-agent state | Machine-read plumbing between turns, workers, and sessions | `.pancode/` for per-project state; XDG data/state/cache for per-machine state |

A class is human-facing only if a person is expected to open it. A plan an
agent wrote for its own next step is agent-to-agent state even though it is
Markdown.

## Placement by class

| Class | Location | Audience |
| --- | --- | --- |
| `artifact` tool plan / review / report | `.pancode/artifacts/PLAN.md`, `REVIEW.md`, `REPORT.md` | Human transient |
| Any artifact the user named a path for | that path, inside the workspace | Human deliverable |
| RCA write-ups for fixes | An issue comment posted only with the operator's confirmation, never a committed file (the `fix-issue` skill) | Human deliverable |
| Codemap index | `.pancode/codemap.json` | Agent-to-agent |
| Markdown wiki | `.pancode/wiki/` | Human transient |
| Codebase maps: native `context map` HTML | `.pancode/artifacts/maps/` | Human transient |
| Session exports from `/export` | `.pancode/exports/<sessionId>-<date>.html`, and `<sessionId>-<date>-prompts.md` or `prompts-<date>.md` for `/export --prompts` and `pancode session prompts`, unless a path is named | Human transient |
| Session context state | `.pancode/state.json` | Agent-to-agent |
| Handbook ledger from `context init` and `context init --verify` | `.pancode/state/handbook-ledger.json`: under `entries`, every sibling handbook unit `context init` judged, with its source file and line, citations, verdict (`verified`, `stale`, `unverifiable`, `contradicted`), reason and commit; under `verification`, `verifiedCommit` and `verifiedAt`, the last `--verify` verdicts for the effective handbook, which `pancode context` and the session hint read and a later `context init` keeps. Written atomically. | Agent-to-agent and provenance |
| Compiled handbook for a repository without `PANCODE.md` | `.pancode/state/compiled-handbook.md` and `compiled-handbook.json` (inputs fingerprint, the size and mtime of each file compiled from, source files, rule count), written by a background compile | Agent-to-agent |
| Task-memory handoffs | `.pancode/handoffs/handoff-YYYY-MM-DD[-slug].md` | Agent-to-agent |
| `PANCODE.md` proposals from `context init` | `.pancode/proposals/PANCODE-<timestamp>-<uuid>.md` with a `.json` provenance sidecar | Human transient |
| Task worktrees | `.pancode/worktrees/<runId>/` by default; `fleet.worktrees.root` can move the working tree to tmpfs or another directory, except when fleet hosts are configured | Agent-to-agent |
| Compete worktrees | `.pancode/worktrees/<group>/candidate-<n>/`, always under the project root | Agent-to-agent |
| Arena matches | The arena pack's project data, `.pancode/data/arena/<matchId>/` (`match.json`, `contender-<n>.ndjson`, `contender-<n>.diff`, `vote.json`, and `vote.json.lock` only while a vote is being written) and the append-only `.pancode/data/arena/votes.jsonl`; contender worktrees are the pack's, under `.pancode/worktrees/ext-arena/`, and are removed after the match | Human transient |
| Research worktrees | The research pack's base and per-iteration worktrees under `.pancode/worktrees/ext-research/`, removed when the iteration is graded unless `--keep` | Agent-to-agent |
| Research campaigns | The research pack's project data, `.pancode/data/research/<id>/` at the top of the repository: `campaign.json` (the frozen objective, budget, gates, scope, protected paths and check specs), `journal.jsonl` (one event per step, appended and synced), `samples/` (raw base and candidate measurements), `slate.json` (each iteration's hypothesis) and `run.lock` while a run holds the campaign, read by `pancode research` when `extension:research` is installed; the best commit is the branch `pancode/research/<id>` ([README](../../hub/packs/extensions/research/README.md)) | Human transient and provenance |
| Script runs | `.pancode/runs/<runId>/` | Human transient and provenance |
| Board fact files | XDG state `board/projects/<key>/facts/<kind>-<id>.json`, keyed by the project root's real path: `pancode.board.fact/v1` records that analysis scripts write for the board's views through `PANCODE_BOARD_FACTS`, which the main session's sandbox keeps writable ([board views](board-views.md#board-fact-files)) | Agent-to-agent |
| Tool-result and harness scratch | XDG state `scratch/`, with tool offloads grouped by session | Agent-to-agent |
| PanTerm configuration | XDG state `panterm/`, the `--config-dir` of the PanTerm that PanCode's desktop entry starts: `pancode gui launcher install` writes `config.toml`, `themes/pancode-dark.toml`, `themes/pancode-light.toml`, and Linux `launch.sh` under per-prefix private directories (`panterm/prefixes/<id>/panterm/` for standalone `--prefix` installs, `panterm/instances/<id>/panterm/` for background installs, or `panterm/` with a single-owner `launcher.owner.json` mode `0600` when created from absent); a `start-maximized` marker file is reconciled beside `config.toml` when `interface.windowStartState` is `maximized`, a `restore-on-launch` marker file is reconciled beside `config.toml` when `window.restoreOnLaunch` is `true`, and PanTerm keeps its own window geometry and native sidebar state (`window-state.toml`, `workspace.json`, `sidebar.json`) beside them | Agent-to-agent |
| Run evidence | XDG state `telemetry/runs/<runId>/`, the run's sealed telemetry scope | Human transient (`pancode evidence`) |
| Approved memory | XDG data `memory/records.json` | Human transient (`pancode memory`) |
| Session ledgers | XDG state `sessions/` | Agent-to-agent |
| Telemetry journals, objects and seals | XDG state `telemetry/` | Human transient (`pancode telemetry`) |
| Interview transcripts | XDG state `interviews/` | Agent-to-agent |
| Home folder map | XDG state `home-map.json`, mode `0600` ([home-map.ts](../../src/domains/context/home-map.ts)) | Agent-to-agent |
| Caches | XDG cache | Agent-to-agent |

`pancode paths` prints the resolved XDG directories for your machine. The
`/views` command browses a session's artifacts.

## The four roots

`pancode paths [--json]` prints `config`, `data`, `state` and `cache` and creates nothing
(`src/cli/paths.ts`). Each root resolves in this order: the root's own variable
(`PANCODE_CONFIG_DIR`, `PANCODE_DATA_DIR`, `PANCODE_STATE_DIR`,
`PANCODE_CACHE_DIR`), then `PANCODE_HOME/<role>`, then the platform default.

| Platform | config | data | state | cache |
| --- | --- | --- | --- | --- |
| Linux | `$XDG_CONFIG_HOME/pancode` (`~/.config/pancode`) | `$XDG_DATA_HOME/pancode` (`~/.local/share/pancode`) | `$XDG_STATE_HOME/pancode` (`~/.local/state/pancode`) | `$XDG_CACHE_HOME/pancode` (`~/.cache/pancode`) |
| macOS | `~/Library/Application Support/pancode/config` | `.../pancode/data` | `.../pancode/state` | `~/Library/Caches/pancode` |
| Windows | `%APPDATA%\pancode\config` | `%APPDATA%\pancode\data` | `%LOCALAPPDATA%\pancode\state` | `%LOCALAPPDATA%\pancode\cache` |

The roots must be absolute, distinct and non-nesting; every writer refuses an
unsafe layout before it creates or removes a root, and `pancode doctor` names the
problem.

### Config root: files an operator authors, and the records that vouch for them

| Path | Contents |
| --- | --- |
| `settings.yaml` | Saved settings |
| `credentials.yaml` | Credentials managed by `pancode auth`, mode `0600` |
| `profile.yaml` | Operator profile, overridden field by field by the project `.pancode/profile.yaml` |
| `agents/`, `skills/`, `prompts/`, `playbooks/`, `extensions/`, `runtimes/` | User-tier resources of each kind |
| `plugins/` | Hub plugin pack state (`state.json`) and one directory per installed pack |
| `hub.yaml`, `skill-promotion-declines.json` | The user hub catalog and declined skill promotions |
| `mcp.yaml`, `mcp-trust.json` | User MCP servers and the trust records for project-declared servers |
| `hooks.yaml` | User middleware hooks, trusted as the operator's own and loaded ahead of project hooks |
| `PANCODE.md` | User handbook, loaded ahead of project handbooks in every session; `interop adopt` writes marked sections into it |
| `workspace-trust/` | Per-workspace approvals from `pancode config trust` |

### Data root: durable artifacts

| Path | Contents |
| --- | --- |
| `memory/records.json`, `memory/decisions.jsonl` | Reviewed long-term memory records (`records.json`) and the append-only memory lifecycle decisions journal (`decisions.jsonl`, with 30-day `before` snapshots for cross-process undo and forget tombstones); see [evidence-and-memory.md](evidence-and-memory.md) |
| `store/projects/<key>/` | The project store behind the `store` tool, written owner-only (`0600` files, `0700` directories) and keyed by the first 16 hex of the SHA-256 of the main checkout's real path, or of `project-id:<id>` when the project's tracked settings set `store.projectId`: `tags/<tag>/` with each tag's `blobs/` and records, and `locks/`, the cross-process lock files (`<id>.lock`, linked into place) that hold one blob or tag record across a write; a lock is taken over only when its holder ran on this host and is gone, and `pancode store locks break <id>` clears any other ([lock.ts](../../packages/store/src/lock.ts)). Each project keeps `project.json`; every root keeps `root.json`, its id, from the first write there ([identity.ts](../../packages/store/src/identity.ts)); the primary root also keeps `locks/` and `placement.json`, the frozen map from each tag to the root it was created on, so a tag never moves when `store.placement` changes ([paths/index.ts](../../packages/store/src/paths/index.ts)) |
| `<root path>/projects/<key>/tags/<encoded tag>/` | A tag placed on another root configured under `store.roots`; that root holds only its tags' blobs and `tag.json`, never records or locks. See [the store guide](../guide/panstore.md#roots-and-placement). |
| `tools/<id>/<version>/<binary>` | Pinned external programs installed by `pancode programs install`, such as `asciinema`. The version is part of the path, so a pin bump installs beside the old copy. |
| `tools/ext/<id>/` | Programs an installed extension pins under `runtime.binaries`, downloaded when the extension is installed or updated and checked against the manifest's sha256. Removing the extension's last copy deletes the folder ([binaries.ts](../../src/domains/extensions/services/binaries.ts)). |
| `components/<id>/<version>/` | Components `pancode programs install` provisions as packages rather than single programs. `components/browser/<version>/` holds `playwright-core` under `node_modules/` and the headless Chromium shell under `browsers/` for the browser tool. A `campaign run` entry reads the operator's components from `PANCODE_OPERATOR_COMPONENTS_DIR` and installs none of its own ([components.ts](../../src/domains/install/components.ts)). |

### State root: machine-produced state

| Path | Contents |
| --- | --- |
| `sessions/<cwdHash>/<sessionId>/` | `meta.json`, `current.jsonl` and `details/<ref>.txt`, the full detail behind a compact tool result that the gateway `detail` capability fetches (`gateway(op="call", capability="detail", args={ref})`) ([tool-details.ts](../../src/domains/session/tool-details.ts)), and `board-facts.json`, the figures, datasets and queries the session's turns produced, created when the session's board first opens, which a fork copies and a session delete removes ([store.ts](../../src/domains/board-facts/store.ts)), in `0700` directories with `0600` files. `<cwdHash>` is the first 16 hex characters of the SHA-256 of the resolved working directory. |
| `threads/<id>.json` | One goal thread header per materialized goal (goal, title, disposition, revision, links, folders, config), `<id>` being `t_<founding session id>`; a session's `meta.json` `threadId` is the only membership pointer, and `catalog.lock` serializes moves and edits ([thread-store.ts](../../src/domains/session/thread-store.ts)) |
| `telemetry/` | Every telemetry journal, object, seal and bundle, plus `consent.json`, `install.json`, `prune.stamp` and `imported/`; see [telemetry.md](telemetry.md#layout) |
| `runs.json`, `fleet-runs/<runId>.json` | The run ledger (written mode `0600`) and fleet run records |
| `agentives/<ledgerId>/<n>.seg` | The agent ledgers, one directory per session or fleet root: numbered segments of framed canonical JSON lines, each line chained to the one before by its SHA-256, a segment closed past 4 MiB. One process writes a ledger, under its lock; the ledger is the durable record of dispatch assignments, attempts and detached batches, and of the session's half of its agent mail (`t: "mail"` lines no collective reads) ([segment.ts](../../src/domains/agentives/segment.ts), [store.ts](../../src/domains/agentives/store.ts)) |
| `mailbox/<sessionId>/` | Agent mail for one session on this machine: `owner.json` (live owning process pid, birth token, host and opening token), `incoming/` (local envelopes or locally wrapped relayed envelopes), `claimed/` (hard-linked until the receiver's ledger records them), `receipts/` (first-wins admission receipts retained for 48 hours so late cross-host reconciliation always finds them), `active-tool.json` (owner-fenced ephemeral active-tool progress sidecar holding only an allow-listed tool label, start and last-output timestamps, cumulative output bytes when exposed, and concurrent-call count, never arguments or output text; [mail-tool-activity.ts](../../src/domains/agentives/mail-tool-activity.ts)), and `control/req/<id>.json` plus `control/res/<id>.json` (owner-fenced local control bridge between `pancode worker --mail` and the session's mail host for `list`, `open`, and `watch` requests; [control.ts](../../src/lib/mailbox/control.ts)); `mailbox/<sessionId>.sock` nudges the receiver (a named pipe on Windows) and `mailbox/.launch/<token>.{json,taken,child}` carries a staged child launch and claim (24-hour TTL). Owner-only (`0700` directories, `0600` files); owner, incoming, claimed, and control state are removed on close or swept once the owner is gone while `receipts/` stays until the 48-hour TTL expires ([store.ts](../../src/lib/mailbox/store.ts)) |
| `mailbox/.routes/<peer>/<local>.<side>.json` | Pinned v2 cross-host transport route between session `<local>` on this machine and session `<peer>` on another (`<side>` is `lead` or `return`, carrying `hostId`, `endpointHash`, and `kind` `"launch"` or `"peer"`; transport only, never granting kin authority). `mailbox/.routes/<lead>/<token>.launch` on a fleet host marks a launch the lead staged there until the lead acknowledges its claim. Owner-only; swept after 7 days without a relay ([store.ts](../../src/lib/mailbox/store.ts), [relay.ts](../../src/lib/mailbox/relay.ts)) |
| `mailbox/.outbox/<peer>/<local>/<side>/<id>.json` | Isolated per-`(local, peer, side)` durable v2 outbox record waiting to cross a relay (24-hour absolute retry TTL, recording `attempted` before wire transmission); settled with a first-wins durable receipt under `mailbox/<peer>/receipts/` before unlinking ([store.ts](../../src/lib/mailbox/store.ts)) |
| `mailbox/.relay/<lead>/<host>.json` | Pinned v2 lead relay record (`{ v: 2, pin, launches }`) storing the registered host pin (`hostId`, `endpointHash`) and launches staged there that no child has claimed, carrying no executable authority (outbound SSH endpoints come exclusively from user `settings.yaml`). Owner-only; swept after 7 days without a relay ([mail-relay.ts](../../src/domains/agentives/mail-relay.ts), [registered.ts](../../src/lib/mailbox/registered.ts)) |
| `gate-decisions/<id>.json` | Review and compete gate decisions; undecided ones sit in `gate-decisions/pending/` |
| `dispatch-admission.json` | Cross-process dispatch capacity admission store (schema version `2`, serialized under `dispatch-admission.json.lock`), tracking live worker capacity leases (`leases`), active wave reservations (`reservations`), operator drain state (`draining`), and main-session prompt cache lanes (`cacheLanes`) across processes sharing this state root ([capacity-lease.ts](../../src/domains/dispatch/capacity-lease.ts)) |
| `checkout-writer-leases/`, `cancel-requests/`, `code-steps/`, `write-boundaries/` | Checkout writer sets, cancel requests, code-step output logs and executed commands, and write-boundary records |
| `runs/<runId>/` | Per-run recordings and single-host SSH recovery v1 home-side state (`0700` directories, `0600` files): `delivery.json` (closed versioned delivery snapshot), `receipt-key.pem` (exclusive Ed25519 PKCS#8 private key), `token.enc` (AES-256-GCM wrapped delivery token), `recovery.claim` (exclusive process-owner claim lock), `apply-intent.json` (write-ahead work-return apply and crash-reconcile transaction; [delivery-return.ts](../../src/domains/dispatch/delivery-return.ts)), and `stage/` (`seed.enc` encrypted non-secret recovery seed, `return.enc` encrypted work-return policy and local task-worktree identity, `controls.enc` encrypted control decision log in [delivery-controls.ts](../../src/domains/dispatch/delivery-controls.ts), `meta.json`, and staged `<deliveryId>/<lane>/<seq>.rec` lane records) ([delivery-state.ts](../../src/domains/dispatch/delivery-state.ts)), alongside `feed-outputs.jsonl` below |
| `runs/<runId>/feed-outputs.jsonl` | Per-run sidecar carrying redacted, size-bounded worker tool diffs and command output previews for the PanTerm worker view (`0600` file, capped at 2 MiB; [run-feed-outputs.ts](../../src/domains/dispatch/run-feed-outputs.ts)) |
| `worker-control/<sessionId>/` | Ephemeral owner-authenticated request/receipt mailbox (`owner.json`, `requests/`, `receipts/`, mode `0700`/`0600`) for PanTerm worker view tabs to steer or cancel runs owned by that session; removed on shutdown or swept once its owner is gone ([worker-control-mailbox.ts](../../src/domains/dispatch/worker-control-mailbox.ts)) |
| `dispatch-verification-memo.json`, `artifacts/<runId>/verification/` | Host verification memo and its captured artifacts |
| `dispatch-verification-base/<key>.json` | Host verification's base replays of failing whole-repo checks, one per base commit and check (newest 64) |
| `settings-changes.jsonl` | One line per settings change or rollback `configure_pancode` saved after operator approval: time, session, change id, paths, changed `path: old → new` lines, and `before`/`absentBefore` snapshots for rollback (or `action: "rollback"` and `rolledBackId`); never a secret ([configure-pancode.ts](../../src/tools/configure-pancode.ts)) |
| `handbooks/<key>/` | The handbook compile of another repository a run worked in (`<hash>.json`, one per input set) and its verification `ledger.json`. `<key>` is the first 16 hex characters of the SHA-256 of that repository's real path, so nothing is written into it ([sister-repository.ts](../../src/domains/context/sister-repository.ts)) |
| `claims/<sha256(project root)>.jsonl` | The append-only claims log of one project, read by `pancode claims`. It holds eight line types: `claim` (a judged reproduce or numeric-compare verdict with its conditions), `edge`, `regression`, `dispute`, `import`, `hypothesis`, `check-start` and `hypothesis-test` ([store.ts](../../src/domains/claims/store.ts)). The project root is the realpath of the repository root, so every subdirectory shares one log. A line over 64 KiB is never written, and on read it counts as unreadable without being parsed. |
| `memory/banks/<sessionId>.json` | Same-session task-bank snapshot, consumed on resume; newest 64 retained ([task-bank-store.ts](../../src/domains/memory/task-bank-store.ts)) |
| `memory/observations/<sessionId>/` | Source-linked continuity notes of one session, one immutable JSON batch per file (at most 64 read), that compaction can offer in place of raw history ([observation-store.ts](../../src/domains/memory/observation-store.ts)) |
| `memory/history-candidates/` | Lesson candidates saved for filing that an interrupted process or a failed store write left pending; a later process replays and removes them ([lesson-feedback.ts](../../src/domains/memory/lesson-feedback.ts)) |
| `memory/recall-use-v1.json` | Per-record recall and use counts that demote memory a session keeps carrying unused ([recall-use.ts](../../src/domains/memory/recall-use.ts)) |
| `memory/delivery-unsettled-v1.json` | Per-lesson sessions that were reminded of a lesson since its last verdict; three in a row return it to the notes ([delivery-ledger.ts](../../src/domains/memory/delivery-ledger.ts)) |
| `memory/scratchpad/<repoKey>.json` | Panos-owned per-repository working scratchpad for confirmed, non-shallow Git repositories, separate from operator durable memory (`memory/records.json`). `<repoKey>` is the first 32 hex characters of the SHA-256 of `<canonical root>\0<first root commit>`. Stored as mode `0600` JSON inside a mode `0700` `memory/scratchpad/` directory and serialized under `<repoKey>.json.lock`; holds at most 64 entries (LRU eviction on overflow, 512-character text cap, 256 KiB file cap) with a 30-day default and 90-day maximum TTL, and refuses secrets ([scratchpad.ts](../../src/domains/memory/scratchpad.ts)) |
| `scratch/<sessionId>/`, `scratch/<runId>/` | Offloaded tool output and harness scratch; tool offloads are `0600` files in `0700` directories. `run --verify` keeps a failing check's whole output under its run id while the base replay compares it, and removes the directory when the checks end |
| `reports/` | Reports to the maintainers: `drafts/<id>.json` with the rendered Markdown beside it, `bundles/` for kept diagnostic bundles, `crashes/` for crash records, and the `offers.json`, `reply-check.json` and `outbox.json` ledgers. Drafts are written mode `0600`. |
| `interviews/` | Interview transcripts |
| `editor-drafts/` | The `0600` file an external editor opens for a settings, prompt or handoff draft, removed when the editor returns ([external-editor.ts](../../src/core/external-editor.ts)) |
| `welcome/seen/<sha256(project root)>` | Empty marker written after a project's first launchpad painted on a terminal; its absence is what shows the full wordmark on first boot ([welcome-seen.ts](../../src/core/welcome-seen.ts)) |
| `tui/` | The terminal renderer's crash dump `pi-tui-crash.log` (every rendered row, so the transcript), in a directory created mode `0700` |
| `context-observations/`, `context-seeds/` | Recallable observations and worker context seeds |
| `protected-artifact-pending/<key>/` | Write-ahead records for pending protected artifacts |
| `gui/` | Graphical application state: `workspaces.json`, `children.json` with `<name>.locks/` directories, private `foreground.json` for discovery of live GUI listeners, `tailnet-devices.json` (mode `0600`, SHA-256 credential hashes, labels and last-seen times of remembered Tailscale browsers), and `background/` (`server.json`, `owner.json` and the generated `pancode-gui-<id>.service` unit) |
| `home.json`, `restart-intent-<pid>.json`, `restart-continuation-<sessionId>.json` | Install metadata, a pending relaunch scoped to its writer pid, and the task it continues scoped to its session id |
| `home-map.json` | Bounded per-machine map of folders under home and `context.homeMap.extraRoots` (schema version `1`, mode `0600`), storing sanitized folder metadata (project markers, sanitized Git remote names, and first-line README titles) for prompt orientation, start-screen suggestions, and `/cwd` completion when `context.homeMap.enabled` is `true` ([home-map.ts](../../src/domains/context/home-map.ts)) |
| `analytics.json` | Product analytics choice for this home, separate from workspace consent for local research telemetry |
| `live/`, `running-builds/`, `launches/` | Open-session heartbeats (`<sessionId>.json`, carrying each open session's process owner, live activity state, and pending approval/question card) with each session's `<sessionId>.attach.sock` (the owner-only Unix socket `session attach` connects through, present only while the session admits clients with `/attach`; there is no TCP listener), the builds running processes loaded, and the installer launcher's receipts |
| `jobs/`, `provider-checkpoints/`, `sandbox/`, `fleet-preflight.json` | Background job records, provider checkpoints, sandbox state (including `sandbox/startup-mounts.json`, the locked holder record of PanCode-created bubblewrap startup-path mount points shared within one state directory; [startup-paths.ts](../../src/core/sandbox/startup-paths.ts)) and the last fleet preflight |
| `snapshots/<sessionId>/` | Workspace snapshots of one session: `log.json`, the private staging `index`, and `objects/` when the repository's own object store cannot be written; snapshot commits are kept under `refs/pancode/snapshots/<session>/<n>` in the repository. A session id that cannot name a ref uses `snapshots/invalid/` ([store.ts](../../src/domains/workspace-snapshots/store.ts)) |
| `extensions/` | Extension runtime state: `<id>/store.json` and `<id>/files/` (the extension's own store), `<id>/sessions/<sessionId>.json` (its per-session state), and `.pinned/<sha256(sessionId)>.json` (pinned context blocks). Deleting a session removes its per-session files ([runtime-state.ts](../../src/domains/extensions/runtime-state.ts), [session-state.ts](../../src/domains/extensions/session-state.ts)) |
| `extension-workspaces/`, `extension-dev-roots.json` | Extension working directories and registered dev roots |
| `run-answers/` | The scripted answers a `/campaign` run hands its child `pancode run`, one owner-only `run-answers-*/answers.txt` per run, removed when the run ends |
| `keyed-runs/` | Runs started with `pancode run --idempotency-key`, two `0600` files per key in a `0700` directory: `<id>.json`, the claim (handle, request digest, owning process, acceptance time, retention), and `<id>.<handle digest>.run-end.json`, the stored `run_end` line. `<id>` and the handle digest are the first 32 hex characters of the SHA-256 of the key and of the handle. A damaged claim is never deleted, and its key is refused. Claims are made under `claims.lock`; a keyed start deletes the ones past `--idempotency-ttl`, 24 hours after the run ended by default ([run-keyed.ts](../../src/cli/run-keyed.ts)) |
| `hub-receipts.json` | Hub lifecycle receipts: one per install, update, enable, disable, remove, register, import and archive import, with the pack's kind, id, version, content and envelope digests, scope, source and actor; the newest 512 are kept and a file over 1 MiB is refused ([hub-receipts.ts](../../src/core/hub-receipts.ts)) |
| `hub-trust.json`, `hub-index/` | The verified hub remote index: `hub-trust.json` (`version: 2`) records the kept index, Ed25519 certificate and ML-DSA-65 certificate sequences, both signing key ids, commit, expiry, index digest and the index's revocations; `hub-index/` holds the kept `signing.json`, `index.envelope.json`, `index.mldsa65.json` and `index.yaml`, and `last-refusal.json` for the most recent refused refresh. A refused refresh never changes the kept files ([hub-trust.ts](../../src/domains/hub/hub-trust.ts)) |
| `settings-shortcuts.json`, `recent-models.json`, `harness-profile.json`, `interop.json`, `endpoint-slots.json`, `tool-choice-routes.json`, `quota-cache.json`, `quota-pool.key` | Small per-machine stores; `quota-cache.json` holds each account's last quota reading and the failed reads and rate-limit holds every process honors, scoped by a one-way fingerprint of the credential and written under `quota-cache.json.lock` ([shared-state.ts](../../src/domains/quota/shared-state.ts)); `quota-pool.key` (mode 0600) is the random per-install key that turns a provider's billing identity into a reading's pool pseudonym ([pool-reading.ts](../../src/domains/quota/pool-reading.ts)) |
| `lmstudio-ownership/`, `residency-locks/`, `git-hooks/v13/`, `git-hooks/v13-shim/`, `self-bin/`, `run/pancode-tool-tmux-<uid>/`, `git/no-hooks/` | Runtime ownership markers, locks, the managed Git hooks and git shim, the per-build `pancode` PATH shim and mode `0700` private tmux socket directory for tool shells ([tool-env-controls.ts](../../src/core/tool-env-controls.ts)), and the empty hooks directory PanCode's own Git runs use after hook drift |
| `run/mux-launch/` | Private `0700` directory holding `0600` one-shot `pc-*` Node `--env-file` sensitive launch-token files (`PANCODE_MAIL_LAUNCH`, `PANCODE_WORKER_CONTROL_TOKEN`) and Zellij single-pane KDL layouts for the `tmux` and `zellij` multiplexer adapters, with 60-second delayed cleanup and a 5-minute stale-file sweep (falling back to `TMPDIR` when the state root is unavailable; [common.ts](../../src/lib/mux/common.ts)) |
| `board/` | Per-project board fact files (`board/projects/<key>/facts/`) read by the in-process Board panel, `/views board`, and the GUI ([fact-files.ts](../../src/domains/board-facts/fact-files.ts)) |
| `remote-tabs/<ref>/` | Host-owned persistent remote-tab session records (`meta.json`, `lease.json`, private `herdr.toml` and `launch.sh` mode `0700`) keyed by opaque safe ref under `0700` directories ([remote-tab-host.ts](../../src/lib/herdr/remote-tab-host.ts)) |

The verification slot is not under the state root. `dispatch-verification-slot.lock`
lives in `PANCODE_VERIFICATION_SLOT_DIR` when that is an absolute path, else in
`$XDG_RUNTIME_DIR/pancode`, else in a per-user `pancode-<uid>` directory in the
OS temp dir, so one host-verification check or base replay runs at a time per machine,
across PanCode homes. The directory must be the user's own with mode `0700`; otherwise
checks run without the slot (`src/domains/dispatch/verification-slot.ts`).

A goal thread with no folder runs in `pancode-scratch/<id>/` beside the state root, not under it
(`$XDG_STATE_HOME/pancode-scratch` on Linux), because PanCode's own roots are read-only to every
session. Both levels are owner-only and the folder is created when the thread first starts a session
there ([thread-store.ts](../../src/domains/session/thread-store.ts)).

The clean-exit session summary is built from an in-memory snapshot and is not
persisted. Route history is a fold over `run.settled` records in the run journals
(`src/domains/telemetry/route-history.ts`); its only file is the disposable
`route-history.json` in the cache root.

### Cache root: disposable derived files

| Path | Contents |
| --- | --- |
| `v8-compile-cache/` | Node compile cache |
| `provider-connection-models/<key>.json` | Per-connection model discovery snapshots |
| `provider-connection-checks/<key>.json` | The last setup test request a connection's model answered; read for 24 hours so a just-tested route starts as checked |
| `copilot-sdk/sessions/<session id>/` | The Copilot runtime's records for one `copilot-sdk` conversation, written through the SDK's `sessionFs`; removed when PanCode closes the conversation, unless a record under `copilot-sdk/conversations/` keeps it resumable |
| `copilot-sdk/conversations/<hash>.json` | One resumable Copilot conversation per PanCode session (SDK session id, system prompt hash, transcript fingerprints), so a continued session resumes it; removed when that session is deleted, and swept to the newest 32 and none idle over 7 days |
| `component-npm/` | npm's cache and logs for `pancode programs install claude-sdk`, `copilot-sdk` and `browser`, so a component install writes nothing under `~/.npm` ([components.ts](../../src/domains/install/components.ts)) |
| `mcp-catalogs/<key>.json` | Cached MCP tool catalogs |
| `system-one/julia-1-<revision>/tokenizer.json` | The Julia-1 tokenizer, downloaded when a `julia-1` engine is bound |
| `grammars/<package>@<version>/` | The Ruby and C# tree-sitter grammars for the code index, downloaded on first use and pinned by SHA-256. A failed download is recorded beside the cache path, and no process retries it for 10 minutes while that record exists; an unwritable cache directory lets the next process try again ([fetched-grammars.ts](../../src/domains/context/codewiki/fetched-grammars.ts)). |
| `codewiki-digests/<hash>.json` | Per-file content digests for the code index fingerprint, one file per workspace keyed by a hash of its path, reused while a file's size, times and inode are unchanged so an unchanged tree is checked without reading files ([fingerprint.ts](../../src/domains/context/fingerprint.ts)). Deleting it only makes the next check read every file. |
| `data-readers/<package>@<version>/` | The HDF5, NetCDF and Parquet readers of the `data` tool, fetched as pinned npm tarballs on first use, with the same 10-minute retry window after a failure ([assets.ts](../../packages/scidata/src/assets.ts)) |
| `store/<key>/<tag>/<blob>` | The copies `store get` hands back ([paths/index.ts](../../packages/store/src/paths/index.ts)) |
| `store/index/<key>.db` | The store's listing and lineage index of one project (`node:sqlite`). It is only a cache: a scope whose stat fingerprint changed is rescanned, nothing that writes or checks a grant reads it, and the store works with it deleted ([index-db](../../packages/store/src/index-db/index.ts)) |
| `sandbox-cache/` | The persistent cache of contained commands: the sandbox points `XDG_CACHE_HOME`, `npm_config_cache`, `PIP_CACHE_DIR`, `UV_CACHE_DIR`, `PLAYWRIGHT_BROWSERS_PATH`, `JUPYTER_CONFIG_DIR`, `IPYTHONDIR` and `MPLCONFIGDIR` here, so a contained command does not write the operator's `~/.cache` or `~/.npm`; pruned to `safety.sandboxCacheMaxGiB`, least recently used tool directory first ([sandbox-cache.ts](../../src/core/sandbox/sandbox-cache.ts)) |
| `sandbox-cache-leases/` | One lock per process that ran a contained command (`<host>-<pid>.lock`, held until it exits), the pruner's lock and its daily stamp; the pruner removes nothing from `sandbox-cache/` while a lease is live |
| `sandbox-npmrc` | The empty npm user config contained commands read when the operator's `~/.npmrc` is masked |
| `route-history.json` | Each sealed run's route history entry, keyed by the stat of every file its seal covers, so a new process takes a run it folded before without reading and verifying its journal again; dropped whole when the PanCode build or state root changes ([route-history.ts](../../src/domains/telemetry/route-history.ts)) |
| `skill-frontmatter.json` | Parsed `SKILL.md` frontmatter keyed by file path, mtime and size; dropped whole when the PanCode version changes ([frontmatter-cache.ts](../../src/domains/agents/frontmatter-cache.ts)) |
| `update-<fingerprint>.json` | Update-check state |
| `update-logs/` | One log per deferred update run, the newest five kept |
| `semantic/<sha256(project id)>/<profile>/` | The semantic search index of one project and embedding profile ([service.ts](../../src/domains/semantic/service.ts)) |
| `fleet-install-*` | Temporary directories while a fleet host installs PanCode |
| `run/agy/` | Per-run private temp directories (`run-*/tmp` with an `owner.json` marker, mode `0700`) for `agy acp` peers, removed on exit or swept on the next launch once both PanCode and the child are gone ([antigravity-launch.ts](../../src/acp/antigravity-launch.ts)) |

## The project `.pancode/` directory

Generated content is listed in the placement table above and stays under the
working directory. A project also keeps authored files there, which the operator
writes and may commit deliberately. Inside a Git repository each authored entry
comes from the nearest `.pancode/` that has it, from the working directory up
to the repository root, and a new one is written at the root (`pancodeProjectRoot`
in `src/core/project-root.ts`). A `.pancode/` holding only generated files never
hides the root's configuration. Outside a repository the project root is the
nearest ancestor holding a `.pancode/` directory or a `PANCODE.md` file, below the
home directory and owned by this user and writable by no one else on POSIX
(`projectLookupDirs`); with none, only the working directory counts. `verifiers.yaml` stays with the working directory because its commands run there:

| Path | Contents |
| --- | --- |
| `settings.yaml`, `settings.local.yaml` | Project settings layer and its local, uncommitted counterpart |
| `safety.yaml` | Project safety policy |
| `rules/` | Path-scoped project rules |
| `profile.yaml` | Project operator profile |
| `agents/`, `skills/`, `prompts/`, `playbooks/`, `extensions/`, `plugins/` | Project-tier resources; `playbooks/commands.yaml` holds the playbook command registry |
| `hub.yaml` | Project hub catalog |
| `hooks.yaml`, `hooks.local.yaml` | Project hooks and their local counterpart |
| `mcp.yaml` | Project MCP servers, which need an explicit trust record |
| `verifiers.yaml`, `validation.yaml` | Declared project checks and the validation contract |
| `user-tasks.json` | The operator task list |
| `model-catalog.d/` | Project model-catalog overlays |

## The `artifact` tool default

`gateway(op="call", capability="artifact", args={kind: "plan"|"review"|"report", content: ...})` without a `path` writes to
`.pancode/artifacts/` under the workspace root. Passing `path` writes exactly
there instead, working tree included. The tool accepts the caller's explicit path; it does not establish that the operator requested that path.
Normal tool admission still applies, and a path that escapes the workspace is refused.

The default is a pure function of `kind`, and has to stay that way. The action
classifier, the policy engine's write-root check, and the protected-artifacts
guard all predict where a pathless call will write, from its arguments alone,
before the tool runs. A default keyed on a session id or a timestamp would make
that prediction impossible and leave the safety layer guarding a path nobody
writes. The consequence is one file per kind: a second report overwrites the
first. Keep several by naming explicit paths.

## Task worktree placement

`fleet.worktrees.root` (default `disk`) chooses where a dispatched task's working tree lives
(`src/tools/worktree-root.ts`). `disk` is `<root>/.pancode/worktrees/<runId>`. `tmpfs`
uses `<base>/pancode-<uid>/worktrees/<sha256(root)[:16]>/<runId>` on `/dev/shm`, or on
`$XDG_RUNTIME_DIR` when that is an absolute path. `auto` uses tmpfs when it exists and has room,
and the project root otherwise. An absolute path uses `<path>/<sha256(root)[:16]>/<runId>`. Any
off-disk root needs free space for twice the tracked tree plus 256 MiB. Only the working tree moves; git
objects, the index and the branch stay with the repository on disk. A tmpfs that is missing or
too small falls back to the project root with a notice (`auto` with no tmpfs at all falls back silently), and any configured fleet host keeps
every task worktree under the project root, because a remote host reaches a worktree by the
project-root path alone.

## Script run records and retention

`run_script` creates `.pancode/runs/<runId>/` with `stdout.log`, `stderr.log`, and an atomically written `run.json` manifest (version 1). The id is a UTC timestamp plus six random hexadecimal characters. Source: [run-records.ts](../../src/core/run-records.ts) and [run-script.ts](../../src/tools/run-script.ts).

The manifest records script path, canonical path, byte size and SHA-256, interpreter name/resolved path/arguments, exact argv, workspace-relative cwd, timeout, start/end times and duration, environment key names, outcome, effective `exitCode`, observed `leaderExit`, signal, stream byte counts, log paths, input identities, output status, `cleanup`, and `pipeDrainIncomplete`. Environment values are never recorded there. Regular-file hashes cover at most 64 MiB; omitted hashes carry `too-large`, `cancelled`, or `unreadable`. These are observed identities, not immutable snapshots. Logs stream to disk and have no total byte ceiling; bounded terminal tails are not the full log.

Failure does not erase partial logs or outputs. Outcomes include `cleanup-incomplete` and `pipe-drain-incomplete`, with effective failure even if the leader exited zero. The first means original-group teardown could not be confirmed; the second means the one-second post-exit drain bound expired. Escaped processes can remain alive and outputs can still change. See [execution and cleanup](../guide/tool-usage.md#runscript-stream-a-scientific-processing-step-to-disk).

After each run, `sweepRunRecords` keeps the newest 100 completed records by completion time. Recent manifest-less directories are treated as active; those at least 24 hours old are orphan candidates. Retention reads at most 64 KiB per manifest. Oversized or malformed regular manifests fall back to opened-file mtime for ordering. Nonregular manifests, symlinked run directories, changed identities, and inaccessible entries are explicitly skipped and counted, not followed or silently removed. The sweep reports `removed`, `kept`, `active`, and `skipped`. This bounds metadata reads, not total directory enumeration or disk usage. Preserve needed evidence outside this retention tree before it ages out.

## `.pancode/` and git

PanCode writes `.pancode/.gitignore` the first time it generates a file there, and
at session start for a `.pancode/` without one (`ensureProjectIgnore` in
`src/core/project-root.ts`). It ignores everything except `settings.yaml`, `safety.yaml`,
`hooks.yaml`, `mcp.yaml`, `verifiers.yaml`, `quality.yaml`, `validation.yaml`, `validation.yml`,
`profile.yaml`, `hub.yaml`, `rules/`, `agents/`,
`skills/`, `prompts/`, `playbooks/` and `model-catalog.d/`, and `*.local.yaml`
stays ignored inside those too. An allow-list means a generated path added later stays
out of Git by default. The file ignores itself, so a project with only generated files
shows nothing in `git status`. PanCode never replaces an existing copy, so an edit is kept.
The `grep` and `find` tools ignore this file for a search rooted inside `.pancode/`, because
it keeps generated files out of Git rather than out of reach.

PanCode never edits the project's own `.gitignore`. A blanket `.pancode/` rule there still
wins, because Git does not descend into an excluded parent. `context init` names such a rule; remove the line to commit authored files.

`pancode context reset` removes the accumulated context state
(`.pancode/codemap.json`, `codewiki.json`, `state.json`, `state/compiled-handbook*`,
`state/handbook-ledger.json`, `handoffs/` and `proposals/`) and
keeps `PANCODE.md`, `PANCODE.override.md`, `rules/`, `profile.yaml`, `agents/`, `skills/`,
`prompts/`, `playbooks/`, `wiki/` and `artifacts/`.

## Finding what was hidden

Hiding transient output from the working tree must not mean losing it.

- `.pancode/artifacts/` is a plain directory; open it.
- `pancode evidence` lists and inspects run evidence from the sealed run scopes.
- `pancode telemetry` reads, verifies and shares the telemetry journals.
- `pancode memory` lists proposed and approved memory.
- `pancode paths` locates every XDG root.

Related: [evidence-and-memory.md](evidence-and-memory.md),
[telemetry.md](telemetry.md#layout), [observability.md](observability.md#views),
[artifact-versions.md](artifact-versions.md),
[CONTRIBUTING.md](../../CONTRIBUTING.md) for contribution rules.
