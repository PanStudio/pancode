// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { parseRunCliArgs } from "./args.js";
import { handleRunStdoutErrors } from "./output-guard.js";
import { answerRunLookup } from "./run-keyed.js";

export const RUN_USAGE =
	'usage: pancode run [--cwd <dir>] [--route <role=target>] [--routes <set>] [--model <wireId>] [--thinking <level>] [--autonomy <level>] [--systemone <engine|off>] [--read-only] [--record] [--output-format text|json|stream-json] [--output <path>] [--resume <id|prefix|name>|--continue] [--fork] [--name <text>] [--fail-on-noop] [--timeout <duration>] [--verify "<cmd>" [--verify-timeout <duration>]] [--fail-on-verify] [--exit-code] [--max-cost-usd <N>] [--max-requests <N>] [--max-tool-calls <N>] [--sandbox required] [--require-priced] [--answers <file.yaml>] [--idempotency-key <key> [--idempotency-ttl <duration>]] [--agent <recipe-id> [--continue <runId>] [--review <runId|pancode/task/<runId>>]] [--] "<task>" [-]\n   or: pancode run [flags] -\n   or: pancode run --task-file <path|-> [--trust-task-file] [flags]\n   or: pancode run --status <key:<key>|handle:<handle>>\n   or: pancode run --result handle:<handle>\n';

export const RUN_HELP = `pancode run [flags] [--] "<task>"

Run one headless main-agent turn. Fleet dispatch is explicit with --agent.
Everything after "--" is the task text, even when it starts with "-" or "@".
Stdin is read only when you pass -: run - takes the task from stdin, run "<task>" - appends stdin as a <stdin>
block after the task, and a pipe without - is ignored. No task text and no - is exit 2 (empty_task).

Flags:
  --task-file <path|->      read the run from a version 1 JSON task envelope (pancode schema task), or from stdin
                            with -; its keys mirror these flags, a key also given on the command line is exit 2,
                            and the task (text, @file or -) goes in the envelope, not on the command line
  --trust-task-file         accept envelope keys that widen what the host does (verify, yolo autonomy, cwd,
                            output.lastMessage, steerChannel, and attachments outside the run directory);
                            without it they are exit 2 (task_authority)
  --cwd <dir>               run as if started in <dir>; applies to --agent too
  --route <role=target>     one-run route override (repeatable), e.g. main=litellm/model or coder=claude/sonnet
  --routes <set>            activate a named route set from routeSets for this run
  --model <wireId>          one-run main model override
  --thinking <level>        one-run main thinking level: off|minimal|low|medium|high|xhigh|max
  --attach observe|approve|pair  Admit local attach clients to the main run (Unix only). Permission asks stay denied.
  --autonomy <level>        main-agent autonomy: default|yolo. At default the safety judge (safety.judge.enabled)
                            settles each ask first: it runs a call the task names, even a write outside the
                            workspace, recorded as safety-judge:allow:operator-named under
                            safety.judgeAllowedAttempts, and blocks one it judges unsafe; only the asks it leaves
                            reach --on-permission. Operator-only asks skip the judge: a dispatch plan (two or more
                            tasks, compete, council or a remote host) with a writer in it is refused at default and
                            runs at yolo; a plan whose every task is read-only and placed locally runs at either,
                            and one placed on a remote host asks for approval at default
  --systemone <route|off>   System One (routes.decide) for this run: connection[/model] (comma-separated list), main, or off
  --read-only               refuse writes, edits and asks; shell commands run only in a read-only sandbox,
                            where a write fails, and delegations run read-only; with --agent, the dispatch is read-only
  --record                  save a bounded redacted display asciicast for --agent dispatch
  --turn-mode <mode>        main-agent workflow: answer|proposal|change; not an authorization grant
  --allow-tools <names>     main-agent capability allowlist, comma-separated; none disables all tools
  --deny-tools <names>      remove these capabilities from the main agent's tools, comma-separated, also from an
                            --allow-tools list (denying all of it is exit 2); without --delegate-tools workers lose them too
  --no-delegate             forbid main-agent dispatch for this task and its continuations
  --delegate-tools <names>  tools dispatched workers may hold, independent of --allow-tools; none gives workers no tools
                            in these three lists a * glob names every matching tool, e.g. mcp_radius__*
  --temperature <N>         one-run sampler override for supported local/OpenAI-compatible runtimes
  --top-p <N>               one-run nucleus sampling override (0..1)
  --top-k <N>               one-run top-k override
  --min-p <N>               one-run min-p override (0..1)
  --presence-penalty <N>    one-run presence penalty override
  --frequency-penalty <N>   one-run frequency penalty override
  --repeat-penalty <N>      one-run repeat penalty override
  --max-context-tokens <N>  cap this run's context budget without enlarging the server window
  --output-format <format>  text|json|stream-json: schema v3 output. json writes one {"type":"run_end",
                            "schemaVersion":3,...} envelope with exitCode, outcome and causes[]; stream-json
                            writes a v3 session frame, the event frames, then that envelope
  --full-usage              with --output-format json|stream-json: each usage scope as the read model folds it
                            (callIds, sums, economics); without it each scope carries its facts and economy displays
  -o, --output-last-message <path>
                            with --output-format json|stream-json, write the final answer there on exit 0
  --output <path>           repeatable: a file the run must write; the prompt gets an "output: <path>" line,
                            finish(done) is refused once while it is absent, and a run that ends without it
                            exits 1 with cause missing_output
  --output-schema <file.json>
                            the final answer must be one JSON object valid against this schema (root type
                            object, $ref only to #/$defs/, at most 64 KiB; else exit 2 schema_unsupported).
                            The host validates it; the main agent gets one repair turn with no tools; --agent
                            checks a free-text answer or a mutation report's summary once, and a recipe
                            sealing any other report exits 2 schema_unsupported; a mismatch is exit 1
                            schema_mismatch
  --steer-channel <path>    read live steering lines from a FIFO or appended regular file
  --resume, -r <session>    append this turn to an existing session, by id, unique id prefix or name;
                            exit 2 when another process holds it open
  --continue                append this turn to the most recent session for this cwd; after a yolo
                            autonomous-cap (exit 4), judge-streak (exit 3) or exploration_stalled (exit 1) stop it
                            resumes with a fresh window; with --agent, --continue <runId> continues that ACP
                            delegation in its peer's session
  --fork                    with --resume or --continue: branch a new session from that one's last committed
                            turn and run there; the parent is read, never written, and may be open elsewhere
  --name <text>             name this run's session (the new, resumed or forked one)
  --fail-on-noop            also exit 1 when tools ran and none succeeded; a text-only answer or an answer/proposal
                            turn is not a no-op (see below)
  --timeout <duration>      wall-clock limit for the whole run: 90, 90s, 15m, 2h or 500ms (a bare number is
                            seconds); exit 124 on expiry
  --verify "<cmd>"          an acceptance check for this run only, repeatable: bash runs it in the run's cwd after
                            the turn, and the finish gate counts the agent's own run of it (see below)
  --verify-timeout <dur>    limit for each --verify check (default 300s), a duration as --timeout; a check that
                            runs over fails
  --fail-on-verify          exit 1 (cause verify_failed) when a --verify check failed, timed out or could not run,
                            also one the run's starting commit fails the same way (not_implicated); a check a
                            cancellation or the deadline skipped never counts
  --exit-code               exit 1 (cause incomplete) when the run ends 0 but completion is assessed partly_done or
                            not_done; done and an undeclared run keep 0, and without the flag every such run exits 0
  --on-permission deny|fail deny (default) refuses an ask a headless run cannot approve and lets the turn go on;
                            fail ends the run at the first one: exit 3, cause permission_required. An ask the
                            safety judge allowed or blocked is settled and never reaches either (see --autonomy)
  --dry-run                 print what the run would do (route, tools, autonomy, sandbox, limits, --verify checks
                            with authority host, and each unit of the system prompt with its source, bytes and
                            estimated tokens) and exit 0: no session, no model call, no check runs; with
                            --output-format json it is the run_end envelope with outcome previewed and plan
  --show-system-prompt      with --dry-run: the plan also carries the whole system prompt, as prompt.text
  --sandbox required        tighten-only, this run: safety.sandbox required for its workers and a default or
                            contained-yolo main agent (unconfined yolo stays unsandboxed); a host without an OS
                            sandbox exits 2 before boot
  --require-priced          refuse unpriced routes this run can reach (exit 2 naming them): chat and compaction
                            with --no-delegate, the fleet routes too otherwise, the previewed route with --agent;
                            each dispatch is also refused at admission when its resolved route is unpriced
  --max-requests <N>        provider requests the main agent loop may send in this run, once per attempt (retries,
                            compaction, side calls and workers do not count); exit 4, cause max_requests
  --max-tool-calls <N>      tool calls the main agent may make in this run, refused ones and each call of a parallel
                            batch included; a batch that would pass it does not run; exit 4, cause max_tool_calls.
                            safety.limits.chatToolCallsPerTurn still applies per turn. Both are refused with --agent
  --max-cost-usd <N>        priced spend this run may add: main agent, compaction and dispatched workers are each
                            admitted only while under it, and running workers are stopped when it is reached; exit 4
                            when it stops the run. Spend can pass it by the model calls already in flight then: one per
                            running worker plus the main agent's. Unpriced routes are not bounded; stderr names each
                            configured one: main, compaction, agent routes, active route set,
                            roster members and every connection at its default model. A model the main agent names for one
                            dispatch is not checked. With --agent: the worker's route is admitted only when its
                            conservative cost estimate is under N
  --answers <file.yaml>     answer the questions only the author may answer (extension interviews, operator_only
                            ask_user questions) from this file; an unanswered one ends the run with exit 5 (see below)
  --idempotency-key <key>   start this request at most once: the key is claimed before any model call, and starting it
                            again returns the first run instead of running again; a different request under the same key
                            is exit 2 (idempotency_conflict). Needs --output-format json (see below)
  --idempotency-ttl <dur>   how long a keyed run is kept after it ends (default 24h, at most 596h). After that the key
                            is forgotten: starting with it again is a new run, paid for again
  --status key:<key>|handle:<handle>
                            print a keyed run's status and start nothing; exit 1 when no such run is kept
  --result handle:<handle>  print a keyed run's run_end document and exit with its code; exit 75 while it still runs.
                            Only the submitter is given the handle, but this does not protect the result against other
                            programs running as the same user: they can read the stored files
  --agent <recipe-id>       dispatch a fleet agent instead of the main agent
  --runtime <id>            require a configured connection using this runtime
  --tool-profile <name>     restrict dispatched-agent tools: minimal-local|science-local|full-agent
  --require <capability>    capability the dispatch connection must advertise (repeatable)
  --worktree                run the --agent worker in a PanCode-created task worktree, kept on its branch for review
  --review <run>            review a fleet run's kept task branch (run id or pancode/task/<run id>): the --agent
                            worker runs read-only in that branch's worktree, with branch, base, destination and
                            commits prepended to the task; a branch with no kept worktree or a running run is exit 2
  --skill <path>            make one explicit skill available for this run, repeatable
  --no-skills               disable skill discovery while still honoring --skill

Run 'pancode help run --topics' for --cwd, sessions, --verify, --answers, --idempotency-key, no-op, --timeout and exit
codes.
`;

/** The run topics `pancode help run --topics` prints (SPEC 6.15). */
export const RUN_TOPICS = `--cwd enters <dir> before anything reads the working directory: settings
layers, context files, skills, @file references, the session ledger, and every
tool path. A run started with --cwd <dir> behaves as if it had been started in
<dir>, so relative paths in other arguments resolve there too. A directory the
process cannot enter is a usage error (exit 2) and no model is called.
PANCODE_HOME, PANCODE_CONFIG_DIR, PANCODE_DATA_DIR,
PANCODE_STATE_DIR, and PANCODE_CACHE_DIR are not resolved before the
chdir, so a relative value lands under <dir>. Pass absolute paths in them
when using --cwd.

A headless turn starts a fresh session unless --resume or --continue names one
to append to. A named session that cannot be resumed fails the run: an answer
written without the history the caller asked for is worse than no answer. The
session id is reported on stderr, and as the "session" event under
--output-format stream-json.

--verify declares a check for this run alone, named run-acceptance (then
run-acceptance-2, ...); nothing is written to .pancode/verifiers.yaml. The
finish gate treats it like a declared verifier: when the agent changes files
and then runs the command through bash, as a whole && segment, it counts as a
check. After the turn, the run itself runs each check with bash and reports it
as {id, command, exitCode, passed, durationMs, timedOut, ranAfterLastEdit,
confinement} in
a {"type":"verify"} frame under --output-format stream-json, in the run_end
envelope's "verify" under --output-format json|stream-json, and on stderr in
text mode. ranAfterLastEdit says whether
the agent ran the check after its last edit. A check is the operator's own
command and runs on the host, outside PanCode's sandbox (confinement "host"). A failed check does not change
the run's exit code. An interrupted run skips the checks.

There is no operator in a headless run: permission asks are denied, and the
ask_user interview tool is not registered. Skills that interview fall back to
their stated defaults; supply decisions in the task prompt instead.

--answers <file.yaml> scripts the author for this run. It answers only the
questions the author alone may answer: an extension's interview steps (its gate
questions) and ask_user questions the model marks operator_only. The file is a
mapping with one key, answers: a list whose entries each name exactly one rule
(id: an extension question's checkpoint id; header: the question's header,
exactly; match: a regular expression over the header and question text,
excluding option bodies) and give a choice (an option label, or a list of
labels for a multi-select question), a note (typed text beside the choice, or
the whole answer to a question without options; use header + note when option
labels may be reworded between runs), or both. With it, ask_user is registered and extension interviews are
asked; the first entry in file order that matches answers each author question
as the operator, and the session records the answer as scripted, naming the
file and the entry. Rules never match the model's ordinary ask_user questions:
such a call is refused as having no operator, as in a run without the file, and
the model goes on from its stated defaults. An author question no entry
matches, or whose matching choice is not offered, is never answered for you:
its round is canceled as "unscripted", the turn stops, and the run exits 5
with outcome "failed" and outcomeDetail "unscripted", naming the question's
header or id so the file can be extended. Permission asks stay denied. A file
that cannot be read or fails validation is a usage error (exit 2) naming the
file and the offending entry. Main agent only.

--idempotency-key <key> makes a start safe to repeat. The accepted run writes
one line to stderr before any model call:
{"type":"run_accepted","schemaVersion":1,"handle":"...","repeated":false}. The
same key with the same request (task, attachments, flags and directory) writes
that line again with the same handle and "repeated":true, then answers as
--result does: the first run's run_end line and exit code once it ended, else
its status. An accepted run finishes and keeps its result even when its caller
closes stdout or stderr. Limits, tools and retries apply as without a key.

--status and --result print one {"type":"run_status"} line whose state is
running, finished (with outcome and exitCode), died (the process ended without a
result), unreachable (it was started on another host or container and has no
result yet) or not_found. A run that was stopped, canceled or timed out is
finished with that outcome. None of these runs again under its key while it is
kept, and once accepted a refusal is kept too: use a new key to try again.
--result exits 75 for running and unreachable, 1 for died and not_found.

A keyed run is kept for --idempotency-ttl after it ends or dies; a running one is
never dropped, and an unreachable one is kept for at least 5 minutes after its
last sign of life. After that --status and --result no longer find it, the next
keyed start deletes its files, and its key starts a new run. A host suspended for
longer than a short --idempotency-ttl can lose its claim to a start on another
host. On macOS and Windows a dead run whose process id was reused can read as
running.

The key reads only the status. The result needs the random handle, so a key may
be logged and a handle should not be. Keys belong to one state directory, whose
keyed-runs/ files are readable only by your account, and so by every program
running as you.

The main agent's terminal frame records safety refusals under
safety.blockedAttempts, tool guard blocks under safety.guardBlockedAttempts,
the asks the safety judge allowed under safety.judgeAllowedAttempts (each
reasonCode safety-judge:allow:<rule>), and a noop flag. A run is a no-op when a block remains unresolved and no write
succeeded, or when it ran tools and none succeeded; a run that called no tool
is not. The main agent's own write-class calls count as writes, and so does a
dispatch whose task worktree merged; an artifact report, bash, and other
dispatch work do not. A later successful read or
command can recover a block of the same action class. Native observation does
not certify that a blocked execution or write requirement was fulfilled.
Bookkeeping and reports cannot recover blocks. An unresolved blocked run with no successful write exits 1 with outcome
"failed" and outcomeDetail "noop".
A successful limitation call also fails, with outcomeDetail "limitation".
--fail-on-noop additionally fails runs whose tools all failed without a block.
With --turn-mode answer or proposal the task asked for no change, so it never fails as a no-op, --fail-on-noop
included: blocked or failed calls leave it at exit 0 with its answer, and stderr names any blocked calls in one line.
The flag applies to the main agent only.

--timeout <seconds> bounds the whole run, boot included. On expiry the run
starts the same coordinated shutdown a SIGTERM does: the turn is aborted, a
running bash tool's process group is signaled, and the run is recorded with
outcome "timed_out" before the process exits 124, the code timeout(1) uses. An
external SIGTERM still seals "canceled" with exit 143. A timeout during boot,
before the turn starts, exits 124 with no run recorded. With --agent, expiry
aborts the dispatched worker, which is recorded as "canceled".

For the main agent, a provider error exits 1, a missing configured route exits 2,
--on-permission fail exits 3 when a tool needs approval, and Ctrl-C (SIGINT)
exits 130. JSON output carries the cause separately from the stderr diagnostic.

With --agent the exit code is the dispatched run's: 0 on success, 2 for a
usage or admission error, 3 when the worker stopped on a refused permission
(outcome "failed" with permission_required detail), 4 when the session cost ceiling ended the
run, and 1 for every other failure.

Writing an artifact (plan/review/report) leaves the turn open so the model
writes a closing reply; --output-format stream-json also carries the artifact
tool event in the stream.
`;

/**
 * Answer `run --help`, `--status` and `--result` without loading the run command's module graph, so leaf help comes back
 * about as fast as the other leaves' and a lookup writes no run state. Returns null when the arguments ask for a run.
 */
export function answerRunHelp(args: ReadonlyArray<string>): number | null {
	const { help, lookup } = parseRunCliArgs(args);
	if (lookup === undefined && !help) return null;
	handleRunStdoutErrors((code) => process.exit(code));
	if (lookup !== undefined) return answerRunLookup(lookup);
	process.stdout.write(RUN_HELP);
	return 0;
}
