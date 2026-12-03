// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas

import { existsSync } from "node:fs";
import { relative, resolve } from "node:path";
import type { PancodeSettings } from "../../core/config.js";
import type { FlowRestrictionSet } from "../../core/flow-restrictions.js";
import { relativePathEscapes } from "../../core/path-containment.js";
import { readLayeredSettings } from "../../core/settings-layers.js";
import type { LedgerEntry, LedgerProposal, LedgerRefusalCode } from "../../lib/worker-wire/agentives.js";
import { measureCommitInCleanCheckout, withCleanCommitCheckout } from "../../tools/verify/measure-commit.js";
import {
	type AgentLedger,
	type AttemptEnd,
	assignSeat,
	createPeerDelivery,
	endSeat,
	hostLedger,
	joinSeat,
	type LedgerIngress,
	type LedgerSeatRef,
	type LedgerViewEntry,
	memberPageSource,
	recordSubmission,
	type SeatJoin,
	type SubmissionFact,
	submissionCheckSummary,
	submissionGitFactsAsync,
	visibleEntries,
} from "../agentives/index.js";
import { type AgentLedgerPostView, recordAgentLedgerDispute } from "../claims/index.js";
import { AdmissionTimedOutError } from "./admission-error.js";
import type { DispatchRequest, DispatchSelectRule } from "./contract.js";
import { reportDispatchDiagnostic } from "./dispatch-diagnostic.js";
import type { EffectiveSettings } from "./envelope-stage.js";
import { runHostVerification } from "./host-verification.js";
import type { RunResult } from "./types.js";
import type { WorkerLedgerLink } from "./worker-channel/ledger-pager.js";
import { captureCommitSnapshotAsync } from "./workspace-checkpoint.js";

/**
 * One attempt's seat on its collective. The seat is assigned before the worker spawns, joined once the run has an
 * envelope, and ended when the run seals. Every authored field comes from this process's admission record; the
 * worker contributes only a proposal body.
 */
export interface AttemptLedgerSeat {
	readonly ledger: AgentLedger;
	readonly ref: LedgerSeatRef;
	readonly member: string;
	readonly attempt: string;
	/** The member reads and posts to the board; false for a seat whose facts only the host records. */
	readonly board: boolean;
	ingress: LedgerIngress | null;
	run: string | null;
	/** The ledger head once the seat joined: addressed messages after it reach the worker as peer data. */
	joinedAt: number;
	/** Reads the worker's last acknowledged `ledger_cursor` when a paged ledger link was attached. */
	confirmedCursor?: () => number;
}

export type LedgerProposalAnswer = { id: string } | { refusal: LedgerRefusalCode; reason: string };

type HeldAttempt = NonNullable<DispatchRequest["heldAttempt"]>;

/**
 * Assign the attempt its seat, or take the held one while it is unended. A ledger that cannot be opened leaves the run
 * without one rather than failing it.
 */
export async function seatAttempt(
	ref: LedgerSeatRef,
	board = true,
	held?: HeldAttempt,
): Promise<AttemptLedgerSeat | null> {
	try {
		const ledger = await hostLedger(ref.id);
		const open = ledger
			.collective(ref.collective)
			?.attempts.some((view) => view.id === held?.attempt && view.member === held.member && view.end === undefined);
		const { member, attempt } = open === true && held !== undefined ? held : assignSeat(ledger, ref);
		return { ledger, ref, member, attempt, board, ingress: null, run: null, joinedAt: 0 };
	} catch (error) {
		reportDispatchDiagnostic(`seat run on agent ledger ${ref.id}`, error);
		return null;
	}
}

/** The request's seat: a peer seat with a board, or a host-recorded seat without one. */
export function seatRequest(
	req: Pick<DispatchRequest, "ledger" | "seat" | "heldAttempt">,
): Promise<AttemptLedgerSeat | null> {
	if (req.ledger !== undefined) return seatAttempt(req.ledger, true, req.heldAttempt);
	return req.seat === undefined ? Promise.resolve(null) : seatAttempt(req.seat, false, req.heldAttempt);
}

/** Assign a scheduled retry its attempt on the failed attempt's collective; its launch takes it through `heldAttempt`. */
export function holdRetrySeat(seat: AttemptLedgerSeat | null): AttemptLedgerSeat | null {
	if (seat === null) return null;
	try {
		return { ...seat, ...assignSeat(seat.ledger, seat.ref), ingress: null, run: null, joinedAt: 0 };
	} catch (error) {
		reportDispatchDiagnostic(`hold retry seat on agent ledger ${seat.ref.id}`, error);
		return null;
	}
}

/** End a held retry attempt that will not launch. A no-op once its launch has ended it. */
export function suppressRetrySeat(
	seat: AttemptLedgerSeat | null | undefined,
	outcome: "canceled" | "failed" | "denied_by_policy",
	detail: string,
): void {
	if (seat === null || seat === undefined) return;
	endAttemptSeat(seat, { outcome, outcomeDetail: detail }, true, "retry-suppressed");
}

/** Record the seat's run; from here its proposals are admitted. */
export function joinAttemptSeat(seat: AttemptLedgerSeat, join: Omit<SeatJoin, "member" | "attempt">): boolean {
	try {
		seat.ingress = joinSeat(seat.ledger, seat.ref.collective, { ...join, member: seat.member, attempt: seat.attempt });
		seat.run = join.run;
		seat.joinedAt = seat.ledger.source.entries.at(-1)?.seq ?? 0;
		return true;
	} catch (error) {
		reportDispatchDiagnostic(`join run ${join.run} to agent ledger ${seat.ref.id}`, error);
		return false;
	}
}

/** Record the host stop for the envelope limit that ends this seat; a ledger failure is only a diagnostic. */
export function recordEnvelopeStop(
	seat: AttemptLedgerSeat,
	limit: "deadline" | "tokens" | "runs",
	reason: string,
): void {
	try {
		seat.ledger.record({ collective: seat.ref.collective, body: { kind: "stop", target: seat.member, reason, limit } });
	} catch (error) {
		reportDispatchDiagnostic(`record envelope stop for ${seat.member} on ${seat.ref.collective}`, error);
	}
}

function seatIngress(seat: AttemptLedgerSeat): LedgerIngress | { refusal: LedgerRefusalCode; reason: string } {
	if (!seat.board) return { refusal: "invalid", reason: "this run's collective has no shared board" };
	if (seat.ingress === null) return { refusal: "invalid", reason: "the run has not joined its collective yet" };
	return seat.ingress;
}

/**
 * Admit one proposal from the seat's worker. A failing review is also kept past the dispatch as a dispute in the
 * project's claims log (#406).
 */
export function proposeFromSeat(
	seat: AttemptLedgerSeat,
	proposal: LedgerProposal,
	flow: FlowRestrictionSet | undefined,
	projectCwd: string,
): LedgerProposalAnswer {
	const ingress = seatIngress(seat);
	if ("refusal" in ingress) return ingress;
	const admitted = seat.ledger.propose(ingress, proposal, flow);
	if (!admitted.ok) return { refusal: admitted.code, reason: admitted.reason };
	if (admitted.entry.body.kind === "review" && !admitted.entry.body.passed)
		recordDispute(seat, admitted.entry, projectCwd);
	return { id: admitted.entry.id };
}

export interface MeasureSubmissionSelectOptions {
	root: string;
	select: DispatchSelectRule;
	commit: string;
	baseline: string;
	settings: Readonly<Pick<PancodeSettings, "safety" | "connections">>;
	signal?: AbortSignal;
}

/** Measure one worktree submission commit against a batch's `select` rule in a clean, sandboxed checkout. */
export async function measureSubmissionSelect(
	options: MeasureSubmissionSelectOptions,
): Promise<NonNullable<SubmissionFact["check"]>> {
	const { root, select, commit, baseline, settings, signal } = options;
	const measured = await measureCommitInCleanCheckout({
		root,
		commit,
		check: select.resolved,
		metric: select.metric,
		baseline,
		settings,
		...(signal !== undefined ? { signal } : {}),
	});
	return {
		id: select.check.slice(0, 128),
		status: measured.ok ? "passed" : "failed",
		metric: select.metric,
		direction: select.direction,
		...(measured.ok ? { value: measured.value } : {}),
		...(measured.ran ? { receipt: measured.receipt } : {}),
	};
}

export interface SubmitFromSeatContext {
	projectCwd: string;
	taskWorktree?: DispatchRequest["taskWorktree"];
	candidateWorktree?: DispatchRequest["candidateWorktree"];
	resolvedVerification?: DispatchRequest["resolvedVerification"];
	select?: DispatchSelectRule;
	settings?: EffectiveSettings;
	signal?: AbortSignal;
}

/**
 * Answer a member's mid-run `submit` proposal: validate eligibility via the ledger's admission rules, require an
 * isolated worktree with changes relative to base, snapshot without modifying HEAD or the index, measure
 * `snapshot.commit` in a clean, sandboxed checkout (via `measureCommitInCleanCheckout` when `select` is declared or
 * `runHostVerification` for declared host checks), admit the `submit` entry through `proposeFromSeat`, and
 * synchronously append the host-stamped `submission` whose exposure entry is that `submit`.
 */
export async function submitFromSeat(
	seat: AttemptLedgerSeat,
	proposal: LedgerProposal,
	flow: FlowRestrictionSet | undefined,
	context: SubmitFromSeatContext,
): Promise<LedgerProposalAnswer> {
	const ingress = seatIngress(seat);
	if ("refusal" in ingress) return ingress;
	if (flow !== undefined && flow.restrictions.length > 0) {
		return { refusal: "invalid", reason: "mid-run submit is not allowed for a seat with restricted data flow" };
	}
	const precheck = seat.ledger.validateProposal(ingress, proposal);
	if (precheck !== null) return { refusal: precheck.code, reason: precheck.reason };
	const worktree = context.taskWorktree ?? context.candidateWorktree;
	if (worktree === undefined || !existsSync(worktree.path)) {
		return { refusal: "invalid", reason: "mid-run submit requires a member running in its own worktree" };
	}
	const runId = seat.run ?? seat.attempt;
	// Capture exposure cursor before snapshotting/measuring so entries posted during measurement cannot count as exposed.
	const seen = seat.confirmedCursor?.();
	// Pinning stays in this one call (no ref by default; pass a ref here if snapshot pinning is enabled later).
	const snapshot = await captureCommitSnapshotAsync(worktree.path, `pancode mid-run submission ${runId}`);
	const facts = await submissionGitFactsAsync(worktree.path, worktree.base, snapshot.commit);
	if (facts === null) {
		return { refusal: "invalid", reason: "worktree has no changes relative to base; edit files before submitting" };
	}
	let check: ReturnType<typeof submissionCheckSummary>;
	const resolvedVerification = context.resolvedVerification;
	if (context.select !== undefined) {
		const settings = context.settings ?? readLayeredSettings(worktree.root).settings;
		check = await measureSubmissionSelect({
			root: worktree.root,
			select: context.select,
			commit: snapshot.commit,
			baseline: worktree.base,
			settings,
			...(context.signal !== undefined ? { signal: context.signal } : {}),
		});
	} else if (resolvedVerification !== undefined && resolvedVerification.length > 0) {
		const settings = context.settings ?? readLayeredSettings(worktree.root).settings;
		const hv = await withCleanCommitCheckout(
			{ root: worktree.root, commit: snapshot.commit, settings },
			async (checkout) => {
				const remapped = resolvedVerification.map((entry) => {
					const rel = relative(worktree.path, entry.cwd);
					return {
						...entry,
						argv: [...entry.argv],
						cwd: relativePathEscapes(rel) ? entry.cwd : resolve(checkout.path, rel),
					};
				});
				return await runHostVerification({
					runId: `${runId}-submit-${snapshot.commit.slice(0, 12)}`,
					request: {
						resolvedVerification: remapped,
						...(context.taskWorktree !== undefined
							? { taskWorktree: { ...context.taskWorktree, path: checkout.path } }
							: { candidateWorktree: { ...worktree, path: checkout.path } }),
					},
					workerSuccessful: true,
					...(checkout.shellSandbox !== undefined ? { shellSandbox: checkout.shellSandbox } : {}),
					...(checkout.env !== undefined ? { env: checkout.env } : {}),
					onDiagnostic: (error: unknown) => reportDispatchDiagnostic(`mid-run submit host checks for ${runId}`, error),
				});
			},
		);
		check = submissionCheckSummary(hv);
	}
	const admitted = proposeFromSeat(seat, proposal, flow, context.projectCwd);
	if ("refusal" in admitted) return admitted;
	const builtOn = proposal.body.kind === "submit" ? proposal.body.builtOn : undefined;
	const submissionId = recordSubmission(
		{ ledger: seat.ledger, collective: seat.ref.collective, member: seat.member },
		{
			commit: snapshot.commit,
			tree: facts.tree,
			base: worktree.base,
			run: runId,
			end: admitted.id,
			midRun: true,
			retention: "unreferenced",
			...(seen === undefined ? {} : { seen }),
			patch: facts.patch,
			hunks: facts.hunks,
			...(check === undefined ? {} : { check }),
			...(builtOn === undefined ? {} : { builtOn }),
		},
	);
	return { id: submissionId ?? admitted.id };
}

function recordDispute(seat: AttemptLedgerSeat, review: LedgerViewEntry, projectCwd: string): void {
	const entries = visibleEntries(seat.ledger.source, { role: "coord", flowAdmits: () => true });
	const view = seat.ledger.collective(seat.ref.collective);
	const agentOf = (member: string | undefined): string =>
		view?.members.find((seat) => seat.id === member)?.join?.agent ?? member ?? "main";
	const posts = entries.flatMap((entry) => {
		const post = postView(entry, agentOf);
		return post === null ? [] : [post];
	});
	const reviewPost = posts.find((post) => post.id === review.id);
	if (reviewPost === undefined) return;
	void recordAgentLedgerDispute({ ledgerId: seat.ref.id, review: reviewPost, entries: posts, projectCwd }).catch(
		(error) => reportDispatchDiagnostic(`record agent ledger dispute for ${seat.run ?? seat.attempt}`, error),
	);
}

function postView(entry: LedgerEntry, agentOf: (member: string | undefined) => string): AgentLedgerPostView | null {
	const body = entry.body;
	if (body.kind !== "claim" && body.kind !== "finding" && body.kind !== "review" && body.kind !== "message") return null;
	return {
		id: entry.id,
		runId: entry.author.run ?? entry.author.principal,
		agentId: agentOf(entry.author.member),
		...(entry.refs === undefined ? {} : { refs: entry.refs }),
		body,
		...(entry.flow === undefined ? {} : { restricted: true }),
	};
}

/**
 * The member's own page source and a wake on every append. A joined seat whose runtime takes peer data is also handed
 * the messages addressed to it after the join (spec 5.3). Returns the unsubscribe.
 */
export function followSeat(
	seat: AttemptLedgerSeat,
	link: Pick<WorkerLedgerLink, "attach" | "wake"> & Partial<Pick<WorkerLedgerLink, "confirmed">>,
	flowAdmits: (set: FlowRestrictionSet) => boolean,
	peerData: boolean,
): () => void {
	if (!seat.board) return () => {};
	if (link.confirmed !== undefined) seat.confirmedCursor = () => link.confirmed?.() ?? 0;
	const delivery =
		peerData && seat.ingress !== null
			? createPeerDelivery({
					recipient: { kind: "member", collective: seat.ref.collective, member: seat.member },
					after: seat.joinedAt,
				})
			: null;
	link.attach(
		memberPageSource(seat.ledger, {
			role: "member",
			collective: seat.ref.collective,
			member: seat.member,
			flowAdmits,
		}),
		delivery === null ? undefined : (entries) => delivery.select(entries),
	);
	return seat.ledger.onAppend(() => link.wake());
}

const PREVIEW_MAX_CHARS = 1000;
const PREVIEW_MARKER = "… [preview truncated]";

/**
 * End a seat whose attempt failed before it could settle (route, spec, spawn or run setup threw). The worker never
 * reached a run that seals, so this is its one end; a run that did join ends naming it.
 */
export function failAttemptSeat(
	seat: AttemptLedgerSeat | null | undefined,
	error: unknown,
	canceled: boolean | undefined,
): void {
	if (seat === null || seat === undefined) return;
	const detail = error instanceof Error ? error.message : String(error);
	if (error instanceof AdmissionTimedOutError)
		endAttemptSeat(seat, { outcome: "timed_out", outcomeDetail: detail }, true, "queue-timeout");
	else endAttemptSeat(seat, { outcome: canceled === true ? "canceled" : "failed", outcomeDetail: detail }, true);
}

export const SETTLEMENT_DIGEST = /^[0-9a-f]{64}$/u;

/**
 * Record how the attempt ended, citing the settlement: the digest of the journaled run.settled record. The preview is
 * the final report's head; a run whose output carries flow restrictions ends without one, so the end itself stays
 * visible to every reader of the collective.
 */
export function endAttemptSeat(
	seat: AttemptLedgerSeat,
	receipt: Pick<RunResult, "outcome" | "outcomeDetail" | "output"> & {
		digest?: string;
		command?: AttemptEnd["command"];
	},
	restricted: boolean,
	noRun: NonNullable<AttemptEnd["noRun"]> = "cancelled-before-spawn",
): void {
	try {
		const seen = seat.confirmedCursor?.();
		endSeat(seat.ledger, seat.ref.collective, {
			member: seat.member,
			attempt: seat.attempt,
			...(seat.run === null ? { noRun } : { run: seat.run }),
			outcome: receipt.outcome,
			...(receipt.digest !== undefined && SETTLEMENT_DIGEST.test(receipt.digest) ? { settlement: receipt.digest } : {}),
			...(receipt.command === undefined ? {} : { command: receipt.command }),
			...(restricted || seat.run === null ? {} : { preview: reportPreview(seat.run, receipt) }),
			...(seen === undefined ? {} : { seen }),
		});
	} catch (error) {
		reportDispatchDiagnostic(`end attempt ${seat.attempt} on agent ledger ${seat.ref.id}`, error);
	}
}

function reportPreview(run: string, receipt: Pick<RunResult, "outcome" | "outcomeDetail" | "output">): string {
	const output = receipt.output;
	const text =
		output?.state === "final" && output.text.trim().length > 0
			? output.text
			: (receipt.outcomeDetail ?? "No final output was captured.");
	const incomplete = output?.truncated || output?.state === "partial" ? " (incomplete output)" : "";
	const full = `${receipt.outcome}${incomplete}; full report: fleet view ${run}. ${text}`;
	if (full.length <= PREVIEW_MAX_CHARS) return full;
	let cut = PREVIEW_MAX_CHARS - PREVIEW_MARKER.length;
	const last = full.charCodeAt(cut - 1);
	if (last >= 0xd800 && last <= 0xdbff) cut -= 1;
	return full.slice(0, cut) + PREVIEW_MARKER;
}
