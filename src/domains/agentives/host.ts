// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
/**
 * A collective's life on the host writer (`writer-registry.ts`): dispatch opens a collective, admits each attempt as a
 * seat, records how the attempt ended and the broker outcomes for it, and closes the collective. Every fact here is
 * decided by a host authority (dispatch admission, the attempt lifecycle, the scheduler, the grant broker) and appended
 * with `record`; the only proposals are the ones `AgentLedger.propose` admits.
 */
import { canonicalJson } from "../../core/canonical-json.js";
import { sha256Hex } from "../../core/hash.js";
import { withoutRepositoryEnv } from "../../core/internal-git.js";
import { gitExecFileAsync, gitSpawn } from "../../core/internal-git-run.js";
import { dropHostTerminalEnv, TOOL_SESSION_SPAWN } from "../../core/tool-env-controls.js";
import type { BodyOf, LedgerTaskDef } from "../../lib/worker-wire/agentives.js";
import type { LedgerReader } from "./audience.js";
import { createSubmissionDiffDigester, type SubmissionRecord } from "./derivation.js";
import type { CollectiveView, GrantView } from "./fold.js";
import { grantOpen } from "./fold.js";
import type { AgentLedger, LedgerIngress } from "./ledger.js";
import type { WorkerLedgerPage } from "./view.js";
import { workerPage } from "./view.js";
import { heldLedger, hostLedger, readCollective, releaseHostLedger } from "./writer-registry.js";

const GRAPH_EDIT_MAX_TASKS = 64;

interface PeerTask {
	title: string;
	/** The task's brief text; the ledger keeps its digest, the run record keeps the text. */
	brief: string;
	writes?: ReadonlyArray<string>;
	/** Indexes of earlier tasks in the same open that this one takes its input from. */
	dependsOn?: ReadonlyArray<number>;
}

export interface PeerCollective {
	ledger: string;
	collective: string;
	/** One task id per requested task, in order. */
	tasks: string[];
}

interface OpenPeerCollectiveInput {
	ledger: string;
	/** Who opened it, for the record: a tool call, a plan, a detached batch. */
	origin: string;
	tasks: ReadonlyArray<PeerTask>;
	/** How many seats may write at once; every seat by default. */
	writers?: number;
	plan?: string;
	isolation?: "enforced" | "unenforced";
	root?: BodyOf<"collective.open">["root"];
	resumes?: BodyOf<"collective.open">["resumes"];
	envelope?: Pick<BodyOf<"collective.open">["limits"], "deadlineAt" | "tokens" | "runs">;
}

export function oneLine(value: string, max: number): string {
	const text = value.replace(/\s+/gu, " ").trim();
	const clipped = text.length > max ? `${text.slice(0, max - 1)}…` : text;
	return clipped.length > 0 ? clipped : "untitled";
}

type CollectivePolicy = Pick<BodyOf<"collective.open">, "form" | "audience" | "carry" | "failure" | "settle"> & {
	/** How many members run at once. */
	workers: number;
};

interface OpenCollectiveInput extends OpenPeerCollectiveInput {
	policy: CollectivePolicy;
}

/**
 * Open one peers collective: everyone reads everything, a failed member does not stop the rest, and the collective
 * settles when every task has. Its tasks are added with no edges, because peers run at the same time.
 */
export function openPeerCollective(input: OpenPeerCollectiveInput): Promise<PeerCollective> {
	const workers = Math.max(1, input.tasks.length);
	return openCollective({
		...input,
		tasks: input.tasks.map(({ dependsOn: _, ...task }) => task),
		policy: { form: "peers", audience: "all", carry: "none", failure: "continue", settle: { kind: "all" }, workers },
	});
}

/**
 * Open one collective and its initial graph. The host records every form this way; only a peers collective's members
 * read the board, so a serialized or competing form's facts stay with the host and the operator (spec 13 F1).
 */
export async function openCollective(input: OpenCollectiveInput): Promise<PeerCollective> {
	const ledger = await hostLedger(input.ledger);
	const collective = ledger.nextCollectiveId();
	const { workers: requested, ...policy } = input.policy;
	const workers = Math.max(1, requested);
	ledger.record({
		collective,
		body: {
			kind: "collective.open",
			...policy,
			limits: {
				workers,
				writers: Math.min(workers, Math.max(0, input.writers ?? workers)),
				...(input.envelope?.deadlineAt !== undefined ? { deadlineAt: input.envelope.deadlineAt } : {}),
				...(input.envelope?.tokens !== undefined ? { tokens: input.envelope.tokens } : {}),
				...(input.envelope?.runs !== undefined ? { runs: input.envelope.runs } : {}),
			},
			origin: oneLine(input.origin, 200),
			...(input.plan === undefined ? {} : { plan: input.plan }),
			isolation: input.isolation ?? "unenforced",
			...(input.root === undefined ? {} : { root: input.root }),
			...(input.resumes === undefined ? {} : { resumes: input.resumes }),
		},
	});
	const ids = ledger.nextTaskIds(input.tasks.length);
	const add = input.tasks.map((task, index) => {
		const def: LedgerTaskDef = {
			title: oneLine(task.title, 200),
			dependsOn: (task.dependsOn ?? []).flatMap((at) => (at < index && ids[at] !== undefined ? [ids[at]] : [])),
			writes: (task.writes ?? []).slice(0, 8).map((path) => oneLine(path, 200)),
			brief: sha256Hex(task.brief),
		};
		return { task: ids[index] as string, def };
	});
	for (let start = 0; start < add.length; start += GRAPH_EDIT_MAX_TASKS) {
		ledger.record({
			collective,
			body: {
				kind: "graph.revise",
				add: add.slice(start, start + GRAPH_EDIT_MAX_TASKS),
				revise: [],
				cancel: [],
				rewire: [],
			},
		});
	}
	return { ledger: input.ledger, collective, tasks: ids };
}

/** A collective member's place on the ledger, as dispatch threads it onto a request. */
export interface LedgerSeatRef {
	id: string;
	collective: string;
	task: string;
	/** Pre-assigned member seat (e.g. a contest slot seat `m1`); when omitted, the next free seat is allocated. */
	member?: string;
	/** 1-based slot index for a contested task (`competitors` / `slot` audience). */
	slot?: number;
}

/** Give an attempt its seat before it spawns. The member id goes into the worker's spec. */
export function assignSeat(ledger: AgentLedger, ref: LedgerSeatRef): { member: string; attempt: string } {
	const view = ledger.collective(ref.collective);
	// A seat survives its task's retries (spec 1): a retry takes a seat of the task none of whose attempts is still live.
	const free = view?.members.find(
		(seat) => !seat.live && view.attempts.some((attempt) => attempt.member === seat.id && attempt.task === ref.task),
	);
	const member = ref.member ?? free?.id ?? ledger.nextSeat(ref.collective);
	const attempt = `a${(view?.attempts.length ?? 0) + 1}`;
	ledger.record({
		collective: ref.collective,
		task: ref.task,
		body: { kind: "task.assign", member, attempt, ...(ref.slot === undefined ? {} : { slot: ref.slot }) },
	});
	return { member, attempt };
}

export type SeatJoin = Omit<BodyOf<"member.join">, "kind">;

/** Record the seat's run once it has one; from here the member may propose. Returns the ingress its posts arrive by. */
export function joinSeat(ledger: AgentLedger, collective: string, join: SeatJoin): LedgerIngress {
	ledger.record({ collective, body: { kind: "member.join", ...join } });
	return {
		principal: "member",
		collective,
		member: join.member,
		attempt: join.attempt,
		run: join.run,
		node: join.node,
	};
}

export type AttemptEnd = Omit<BodyOf<"attempt.end">, "kind">;

/** How the attempt ended. Its posts stop being admitted from here. */
export function endSeat(ledger: AgentLedger, collective: string, end: AttemptEnd): void {
	const view = ledger.collective(collective);
	if (view === undefined || view.close !== undefined) return;
	if (view.attempts.some((attempt) => attempt.id === end.attempt && attempt.end !== undefined)) return;
	ledger.record({ collective, body: { kind: "attempt.end", ...end } });
}

/** Where a run's grants go: the seat its run registry row names (spec 7.1, locator). */
interface LedgerSeat {
	ledger: string;
	collective: string;
	member: string;
}

export type GrantFact = Omit<BodyOf<"grant">, "kind" | "member">;

/**
 * Record a broker outcome for a seat on the writer this process already holds (D4). The broker stays the authority;
 * this is its public record, so a ledger this process does not hold, a closed collective, a repeat of the state the
 * ledger already shows, or a request the ledger already shows settled is left as it is. Returns whether it appended.
 */
export function recordGrant(seat: LedgerSeat, fact: GrantFact): boolean {
	const ledger = heldLedger(seat.ledger);
	if (ledger === undefined || ledger.state !== "open") return false;
	const view = ledger.collective(seat.collective);
	if (view === undefined || view.close !== undefined) return false;
	const known = view.grants.find((grant) => grant.request === fact.request);
	if (known !== undefined && (known.state === fact.state || !grantOpen(known))) return false;
	ledger.record({
		collective: seat.collective,
		body: {
			kind: "grant",
			member: seat.member,
			request: fact.request,
			tool: oneLine(fact.tool, 128),
			actionClass: oneLine(fact.actionClass, 64),
			state: fact.state,
		},
	});
	return true;
}

/** One collective's grants as its ledger records them, from this process's writer or the files. */
export function collectiveGrants(ledgerId: string, collective: string): GrantView[] {
	return readCollective(ledgerId, collective)?.grants ?? [];
}

export type SubmissionFact = Omit<SubmissionRecord, "id" | "seq" | "member">;
type SubmissionGitFacts = Pick<SubmissionRecord, "tree" | "patch" | "hunks">;

async function runSubmissionGitRevParse(cwd: string, rev: string): Promise<string> {
	return (
		await gitExecFileAsync(["-C", cwd, "rev-parse", "--verify", rev], {
			encoding: "utf8",
			timeout: 30_000,
			...TOOL_SESSION_SPAWN,
			env: dropHostTerminalEnv(withoutRepositoryEnv()),
		})
	).stdout.trim();
}

async function streamSubmissionDiffDigest(
	gitCwd: string,
	base: string,
	commit: string,
): Promise<{ patch: string; hunks: string[] }> {
	const child = gitSpawn(
		[
			"-C",
			gitCwd,
			"diff",
			"-U0",
			"--full-index",
			"--no-color",
			"--no-ext-diff",
			"--no-textconv",
			"--src-prefix=a/",
			"--dst-prefix=b/",
			`${base}..${commit}`,
		],
		{
			stdio: ["ignore", "pipe", "pipe"],
			...TOOL_SESSION_SPAWN,
			env: dropHostTerminalEnv(withoutRepositoryEnv()),
		},
	);
	const { stdout, stderr: stderrStream } = child;
	if (stdout === null || stderrStream === null) throw new Error("git diff stdio unavailable");
	const digester = createSubmissionDiffDigester();
	let tail = "";
	let stderr = "";
	let timedOut = false;
	const timer = setTimeout(() => {
		timedOut = true;
		child.kill("SIGKILL");
	}, 30_000);
	stdout.setEncoding("latin1");
	stderrStream.setEncoding("utf8");
	stdout.on("data", (chunk: string) => {
		let start = 0;
		for (let nl = chunk.indexOf("\n"); nl !== -1; nl = chunk.indexOf("\n", start)) {
			digester.pushLine(tail + chunk.slice(start, nl));
			tail = "";
			start = nl + 1;
		}
		tail += chunk.slice(start);
	});
	stderrStream.on("data", (chunk: string) => {
		if (stderr.length < 4096) stderr += chunk;
	});
	try {
		await new Promise<void>((resolve, reject) => {
			child.once("error", reject);
			child.once("close", (code, signal) => {
				if (timedOut) reject(new Error("git diff timed out after 30000ms"));
				else if (code === 0) resolve();
				else reject(new Error(`git diff failed (${signal ?? code}): ${stderr.trim()}`));
			});
		});
	} finally {
		clearTimeout(timer);
	}
	if (tail.length > 0) digester.pushLine(tail);
	return digester.finish();
}

/**
 * Compute tree, verbatim patch id and bounded hunk digests for `base..commit`.
 * Returns `null` when `commit` and `base` share the same tree (an empty artifact).
 */
export async function submissionGitFacts(
	gitCwd: string,
	base: string,
	commit: string,
): Promise<SubmissionGitFacts | null> {
	const [tree, baseTree] = await Promise.all([
		runSubmissionGitRevParse(gitCwd, `${commit}^{tree}`),
		runSubmissionGitRevParse(gitCwd, `${base}^{tree}`),
	]);
	if (tree === baseTree) return null;
	return { tree, ...(await streamSubmissionDiffDigest(gitCwd, base, commit)) };
}

/** Summarize declared host verification checks as submission check `{ id, status }`. */
export function submissionCheckSummary(
	hv: { status: string; checks: ReadonlyArray<{ check: string }> } | undefined,
): SubmissionFact["check"] {
	if (hv === undefined || hv.checks.length === 0) return undefined;
	const ids = hv.checks.map((c) => c.check).join(",");
	const status = hv.status === "verified" ? "passed" : hv.status === "skipped" ? "skipped" : "failed";
	return { id: ids.slice(0, 128), status };
}

/** Record a host-stamped worktree submission for one member on an open collective. */
export function recordSubmission(
	seat: Omit<LedgerSeat, "ledger"> & { ledger: string | AgentLedger },
	fact: SubmissionFact,
): string | null {
	const ledger = typeof seat.ledger === "string" ? heldLedger(seat.ledger) : seat.ledger;
	if (ledger === undefined || ledger.state !== "open") return null;
	const view = ledger.collective(seat.collective);
	if (view === undefined || view.close !== undefined) return null;
	return ledger.record({
		collective: seat.collective,
		body: { kind: "submission", member: seat.member, ...fact },
	}).id;
}

/** Record tasks the collective will not run, e.g. the steps after a halted pipeline's failure. */
export function skipTasks(
	ledgerId: string,
	collective: string,
	tasks: ReadonlyArray<string>,
	reason: BodyOf<"task.skip">["reason"],
): void {
	const ledger = heldLedger(ledgerId);
	const view = ledger?.collective(collective);
	if (ledger === undefined || view === undefined || view.close !== undefined) return;
	for (const task of tasks) {
		const state = view.tasks.find((candidate) => candidate.id === task)?.state;
		if (state === "pending" || state === "ready")
			ledger.record({ collective, task, body: { kind: "task.skip", reason } });
	}
}

function closeOutcome(view: CollectiveView, canceled: boolean): BodyOf<"collective.close">["outcome"] {
	if (canceled) return "canceled";
	const ends = view.attempts.flatMap((attempt) => (attempt.end === undefined ? [] : [attempt.end.outcome]));
	const won = view.tasks.filter((task) =>
		view.attempts.some((attempt) => attempt.task === task.id && attempt.end?.outcome === "succeeded"),
	).length;
	if (won === view.tasks.length && ends.length > 0) return "succeeded";
	return won === 0 ? "failed" : "partial";
}

/** The completion manifest: each task in order, its attempts and how each ended. */
function completionManifest(view: CollectiveView): string {
	return sha256Hex(
		canonicalJson({
			collective: view.id,
			tasks: view.tasks.map((task) => ({
				task: task.id,
				rev: task.rev,
				state: task.state,
				attempts: view.attempts
					.filter((attempt) => attempt.task === task.id)
					.map((attempt) => ({
						attempt: attempt.id,
						member: attempt.member,
						run: attempt.run ?? null,
						outcome: attempt.end?.outcome ?? null,
						settlement: attempt.end?.settlement ?? null,
						...(attempt.end?.command === undefined ? {} : { command: attempt.end.command }),
					})),
			})),
		}),
	);
}

/** An outcome the closer decides, overriding the one the attempts imply, with why. */
type CloseVerdict = Pick<BodyOf<"collective.close">, "outcome"> & { reason: string };

/**
 * Close a collective once its work settled, ending any attempt that never reported as abandoned. Closing an already
 * closed collective is a no-op. The writer is released when it holds no open collective.
 */
export async function closeCollective(
	ledgerId: string,
	collective: string,
	canceled = false,
	verdict?: CloseVerdict,
	envelope?: BodyOf<"collective.close">["envelope"],
): Promise<void> {
	const ledger = await hostLedger(ledgerId);
	try {
		const view = ledger.collective(collective);
		if (view === undefined || view.close !== undefined || ledger.state !== "open") return;
		// The call that would have admitted a member's graph.propose has ended, so main's silence is its refusal.
		for (const proposal of view.board.proposals) {
			if (proposal.status !== "pending") continue;
			const lapsed = ledger.propose(
				{ principal: "main" },
				{
					collective,
					refs: [proposal.id],
					body: { kind: "review", passed: false, evidence: "collective closed before main decided" },
				},
			);
			if (!lapsed.ok) throw new Error(`proposal ${proposal.id} could not lapse: ${lapsed.reason}`);
		}
		// Nothing decides or runs a request once its collective closes, so the ledger may not leave one open. A broker
		// that outlived its run already recorded the end; this covers a host that died first.
		for (const grant of view.grants) {
			if (!grantOpen(grant)) continue;
			const { entry: _, ...open } = grant;
			ledger.record({
				collective,
				body: { kind: "grant", ...open, state: grant.state === "pending" ? "revoked" : "failed" },
			});
		}
		for (const attempt of view.attempts) {
			if (attempt.end !== undefined) continue;
			ledger.record({
				collective,
				body: {
					kind: "attempt.end",
					member: attempt.member,
					attempt: attempt.id,
					...(attempt.run === undefined ? { noRun: "cancelled-before-spawn" as const } : { run: attempt.run }),
					outcome: "abandoned",
				},
			});
		}
		const settled = ledger.collective(collective) ?? view;
		ledger.record({
			collective,
			body: {
				kind: "collective.close",
				outcome: verdict?.outcome ?? closeOutcome(settled, canceled),
				manifest: completionManifest(settled),
				...(verdict === undefined ? {} : { reason: verdict.reason }),
				...(envelope === undefined ? {} : { envelope }),
			},
		});
	} finally {
		await ledger.flush();
		await releaseHostLedger(ledgerId);
	}
}

/** A member's pages for the worker wire, read from this process's writer at call time. */
export function memberPageSource(
	ledger: AgentLedger,
	reader: Extract<LedgerReader, { role: "member" }>,
): (after: number) => WorkerLedgerPage {
	return (after) => workerPage(ledger.source, reader, after);
}
