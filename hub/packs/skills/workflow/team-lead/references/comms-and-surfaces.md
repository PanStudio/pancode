# Comms, Surfaces and Brief Contracts

Exact PanCode v099 tool contracts and non-PanCode fallbacks for `team-lead`.

## One-hop, see-all reach

Every session has at most one direct creator (`boss`) and zero or more direct children (`team`) recorded in its own agent ledger.

- **Boss to direct child**: may `send`, `reply`, `assign`, and close its PanTerm surface (`terminal` `action="close"`).
- **Child to boss**: may `send`, `reply`, and report receipts (`status` with `state`) for tasks that boss assigned. A child cannot `assign` to or close its boss.
- **Receipts**: go only to the assigner. Passing `reportTo` naming any other session is refused.
- **Visibility**: `agents` `action="list"` shows the whole creation tree on this machine read-only, including grandchildren, other machine sessions and orphaned sessions (sessions whose creator has no live heartbeat).
- **Refusals and deeper hops**: messaging, assigning or closing a grandchild, sibling or foreign session is refused with a message naming the owner to go through. To reach a grandchild, instruct its direct owner.
- **Orphans and operator authority**: only the operator acts on an orphaned session, and the operator can message or manage any session from the rail.
- **Workers**: dispatched workers appear in `list` as `worker:<runId>` (and collective seats address as `worker:<runId>/m<n>`). Their dispatcher can reach them with `action="send"` (delivered at the next turn boundary). `action="assign"` targets sessions only; assign a session with `role` when you want it to dispatch a worker.

## `terminal` tool

Reached through `gateway(op="call", capability="terminal", args=...)` in coordinator sessions (or direct where attached). Available only in an attended PanCode TUI inside PanTerm; headless `pancode run` and ACP return `unavailable` with a reason. Owned surfaces are capped at 8 open at once before another `open` asks the operator.

- `action="list"`: lists every surface by name (`self` for this pane, chosen names for owned surfaces, `ext-<n>` for others).
- `action="open", kind="panos", name="<lane>", cwd="<dir>", where?="tab"|"right"|"down", near?, ratio?, task?`: opens a peer PanCode session sharing this PanCode home. `where` defaults to `"tab"` (which rejects `near` and `ratio`); `name` is 1 to 40 chars of `[A-Za-z0-9._-]` starting with a letter or digit, never `self`, `all` or `ext-<n>`. The host stages `PANCODE_MAIL_LAUNCH` so the child joins your direct team (`createdBy`), waits up to 10 seconds for check-in and returns `session` (`session:<id>`); if check-in takes longer, read `session:<id>` from `agents` `action="list"` instead of re-opening. Optional `task` (max 4000 chars) sends a plain first `task.assign` mail without deadline or dependencies; omit `task` and use `agents` `action="assign"` whenever you need `timeoutSeconds`, `deadlineAt`, `dependsOn`, `role` or `acceptance`.
- Other `open` kinds: `worker-view` (`run`), `dashboard` (`run?`, defaults to this session's ledger), `pancode-view` (`session`), and `command` (`command` plus `unsandboxed_reason`, which prompts the operator like unsandboxed bash).
- `action="focus"|"title"|"resize"|"close", name="<lane>", ...`: free on owned surfaces (`self` accepts only `focus` and `resize`). `title` takes `text` (<=120 chars) on tabs only; `resize` takes `ratio` (0.1 to 0.9) on panes or single-pane tabs; `close` asks the operator if an owned tab also holds foreign panes, and `name="all"` closes every owned surface.
- `action="send", name=..., text=...`: free only on read-only PanCode views opened by this process. Typing into a live PanCode session or any non-owned surface asks the operator; never type work into a PanCode session.
- **Resume**: if a session restarts or crashes, resume the same session so its ledger, team graph, held tasks and tagged surfaces stay intact.

## `agents` tool (via `gateway`)

Invoke as `gateway(op="call", capability="agents", args={...})`.

| Action | Required args | Optional args and behavior |
| --- | --- | --- |
| `list` | none | Shows the full creation tree read-only (`session:<id>`, relation, state, surface, cwd, latest task, `orphaned`). |
| `assign` | `to`, `title` (<=200 chars) | `note` (<=4000 chars, defaults to `title`), `taskId` (default `t1`, `t2`, ...), `acceptance` (<=1000 chars), `role` (only when the peer should dispatch that worker role, e.g. `coder`; omit for direct peer work), `dependsOn` (up to 16 task ids you assigned, including across direct children; a `refused` dep refuses `assign`, and a `failed`/`timeout` dep fails the dependent task without starting), `timeoutSeconds` (1 to 86400) OR `deadlineAt` (ISO; not both), `reportTo` (must be this session), `notifyOn` (subset of `claimed`, `blocked`, `done`, `failed`, `timeout`; all by default). |
| `send` | `to`, `text` (<=4000 chars) | `to` accepts `session:<id>`, unique id prefix (>=4 chars), unique name, `"creator"`, or `"worker:<runId>"` (`worker:<runId>/m<n>` for a collective seat). `urgent: true` delivers at the next steering slot instead of the next turn boundary. |
| `reply` | `inReplyTo`, `text` (<=4000 chars) | `inReplyTo` is the mail id shown in `[PanCode mail <id>]`. Optional `urgent: true`. |
| `status` | none (to inspect) or `taskId` + `state` (to report) | Without `state`, lists tasks assigned and held. With `state` (`claimed`, `blocked`, `done`, `failed`), optional `note` (<=2000 chars) and `assigner`, reports a held task to its assigner (refused if still `waiting` or already terminal). |

Receipt delivery: `blocked`, `done`, `failed` and `timeout` wake the assigner as incoming mail; `claimed` is silent and appears only in `status` and `list`. At a deadline, the assignee's host cancels the active turn and sends a `timeout` receipt. Mail arrives under the untrusted-content banner (`<mail>...</mail>`), never inside an approval card.

## Non-PanCode or non-PanTerm fallback

When `terminal` is unavailable or you are outside PanCode:

1. Create each lane's branch and worktree as usual.
2. Run each lane in an isolated tmux session/window (with explicit target `-t <session>:<window>`, never an assumed active pane) or execute lanes sequentially in their worktrees.
3. Exchange briefs and handoff reports through files in the scratch directory rather than typing into live interactive prompts.

## Lane brief template

```markdown
# Lane <name>: <short goal>

Worktree: <abs-path> | Branch: <branch> | Base SHA: <sha> | Scratch: <TMPDIR>

## Operator request (verbatim)
> <exact operator words, untouched>

## Lead reading
<your synthesis, constraints and context>

## Owned paths and non-goals
- Owned: <globs/paths>
- Non-goals: <explicit exclusions; shared files owned elsewhere>

## Acceptance observation
<exact command or live observation that proves done>

## Tasks and gates
1. <task 1>
2. [GATE: stop for operator if <condition>]
3. <task 2> (bound: <max time/size>)
```

## Lane report and reviewer verdict

- **Lane `done` note**: exact head SHA, base SHA, checks run with exact counts/exit codes, unverified items and acknowledged mail id. Never land a report that has not answered the newest directive.
- **Lane `blocked` note**: the exact question or blocker and what is waiting on it.
- **Reviewer verdict**: `PASS` or `HOLD` per finding with `path:line`, violated criterion or defect, and reproduction or code evidence.
