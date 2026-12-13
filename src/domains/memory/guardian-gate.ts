// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
/**
 * The evidence gate that lets a repository lesson become durable without an
 * operator.
 *
 * Until this existed every proposal waited for `pancode memory approve`,
 * and on the maintainer's own machine the store never held one approved
 * record: the background tier wrote candidates nobody reviewed, so no session
 * ever read what an earlier one learned. The gate replaces that review for the
 * narrow case it can judge.
 *
 * A record is a claim (`recordClaim`), and one claim is one record however
 * many sessions file it (`memoryClaimKey`). A session's verdict on it is
 * scoped to the revision it judged, the checkout's branch and head, and
 * whether the session had been shown the note first. A note becomes a lesson
 * on two complete demonstrations of its current revision from distinct
 * sessions other than the one that wrote it, with no contradiction of that
 * revision. A complete demonstration of a fix claim is its failed pattern
 * failing and then its fixed pattern succeeding in one session, prompted or
 * not, because the session observed both halves; a success of a plain command
 * claim counts only when the note had not been delivered first. A
 * contradiction after the gate's own approval demotes the lesson.
 *
 * It only ever speaks for repository scope and for records the task bank or a
 * receipt pair produced. Global, runtime and agent scope widen where a lesson
 * applies, and an operator rejection or approval is a decision the guardian
 * never revisits.
 */

import { COMMAND_EVIDENCE_REF_PREFIX, commandSegments, receiptVouches } from "./command-evidence.js";
import {
	appendMemoryDecisionUnlocked,
	findBlockingTombstone,
	forgetKey,
	type MemoryTombstone,
	tombstoneRefusalMessage,
} from "./forget.js";
import { commandRefKeys } from "./lesson-evidence.js";
import { canonicalMemoryRepositoryIdentity, checkoutPosition, cloneMemoryRecord } from "./operations.js";
import {
	claimNote,
	claimPathRefusal,
	memoryClaimKey,
	memoryRevision,
	recordClaim,
	revisionAuthor,
} from "./promotion.js";
import type { MemoryMutationOptions } from "./store.js";
import { mutateMemoryRecords } from "./store.js";
import {
	MEMORY_OBSERVATIONS_MAX,
	MEMORY_REVISIONS_MAX,
	type MemoryClaim,
	type MemoryClaimCommand,
	type MemoryObservation,
	type MemoryObservationKind,
	type MemoryRecord,
} from "./types.js";

type MemoryGateVerdict = "approve" | "demote" | "hold";

/** Complete demonstrations of one revision, from distinct non-author sessions, that promote a note. */
const MEMORY_GATE_DEMONSTRATIONS = 2;

/** Where a verdict was observed. Absent fields were not read. */
interface MemoryVerdictScope {
	branch?: string;
	head?: string;
	/** The session had been shown the note before the receipt. */
	prompted?: boolean;
}

interface MemoryObservationInput extends MemoryVerdictScope {
	memoryId: string;
	sessionId: string;
	kind: MemoryObservationKind;
}

export interface MemoryGateOutcome {
	approved: MemoryRecord[];
	demoted: MemoryRecord[];
	/** Ids named by an observation that the store no longer holds. */
	missing: string[];
	/**
	 * Each observation as recorded: the record's claim revision after it, and whether an operator decided the record.
	 * Delivery's unsettled-session ledger is fed from this; the record itself carries nothing more.
	 */
	observed: Array<{
		memoryId: string;
		sessionId: string;
		kind: MemoryObservationKind;
		revision: string;
		operator: boolean;
	}>;
}

/**
 * Whether the operator owns a record's standing. No automatic path demotes,
 * merges, expires by age, or rewrites one.
 */
export function operatorDecided(record: MemoryRecord): boolean {
	return record.approval?.by === "operator";
}

/**
 * The records the gate may approve alone: a task-bank knowledge entry, as before claims, and a note composed from a
 * receipt pair (`claimNote`), which DESIGN 4.4 adds (the Note row's "composed by rule from a receipt pair" and the
 * promotion bar of "Promotion and demotion"). A procedural entry records one attempt, and a handoff snapshot or an
 * evidence proposal was filed for the operator; those wait for them.
 */
function gateSpeaksFor(record: MemoryRecord): boolean {
	const provenance = record.provenance;
	if (provenance?.sourceKind === "task-bank-entry") return provenance.sourceEntryKind === "knowledge";
	return (
		provenance?.sourceKind === "evidence" &&
		record.claim !== undefined &&
		provenance.sourceSessionId !== undefined &&
		provenance.evidenceId === `session:${provenance.sourceSessionId}`
	);
}

function recordAuthorSessions(record: MemoryRecord): Set<string> {
	const authors = new Set<string>();
	if (record.provenance?.sourceSessionId !== undefined) authors.add(record.provenance.sourceSessionId);
	const reviser = revisionAuthor(record);
	if (reviser !== undefined) authors.add(reviser);
	return authors;
}

/**
 * Pure verdict over one record's retained verdicts. `store` is the rest of the
 * store as read inside the same locked mutation, so a record approved a moment
 * earlier counts. `tombstones` carries dropped/rejected command keys so a
 * rejected command cannot be promoted under another claim.
 */
export function evaluateMemoryGate(
	record: MemoryRecord,
	store: ReadonlyArray<MemoryRecord> = [],
	tombstones?: ReadonlyMap<string, MemoryTombstone>,
): MemoryGateVerdict {
	if (record.scope !== "repo" || operatorDecided(record) || !gateSpeaksFor(record)) return "hold";
	const observations = record.observations ?? [];
	if (record.approved) {
		const approvedAt = record.approval?.at ?? "";
		return observations.some((item) => item.kind === "contradicted" && item.at > approvedAt) ? "demote" : "hold";
	}
	if ((record.regressions?.length ?? 0) > 0) return "hold";
	const claim = recordClaim(record);
	if (claim === null) return "hold";
	// A quote from a repository file is provenance, not proof, and a source-only
	// lesson reaches no prompt without the operator until delivery checks its
	// span: only a command that could have failed lets the gate approve alone.
	if (claim.kind === "source" || !record.evidenceRefs.some((ref) => ref.startsWith(COMMAND_EVIDENCE_REF_PREFIX)))
		return "hold";
	const revision = memoryRevision(record);
	const current = observations.filter((item) => item.revision === revision);
	// Held and contradicted on one revision is contested: it waits for the operator.
	if (current.some((item) => item.kind === "contradicted")) return "hold";
	const authors = recordAuthorSessions(record);
	const demonstrations = new Set(
		current
			.filter((item) => item.kind === "held" && !authors.has(item.sessionId))
			.filter((item) => claim.kind === "fix" || item.prompted !== true)
			.map((item) => item.sessionId),
	);
	if (demonstrations.size < MEMORY_GATE_DEMONSTRATIONS) return "hold";
	return commandAlreadyClaimed(record, store, tombstones) ? "hold" : "approve";
}

/**
 * A decided record or operator tombstone speaks for its claim and its command.
 * When an approved record or operator tombstone of the same repository has the
 * same claim identity, or carries one of this record's `command:` refs under
 * any claim (a fix claim recommending a command the operator rejected as a
 * plain command), which should stand is the operator's call, so this one waits
 * as a pending note.
 */
function commandAlreadyClaimed(
	record: MemoryRecord,
	store: ReadonlyArray<MemoryRecord>,
	tombstones?: ReadonlyMap<string, MemoryTombstone>,
): boolean {
	const commands = commandKeys(record, true);
	const identity = memoryClaimKey(record);
	const repository = record.repository;
	if (repository === undefined) return false;
	const liveClaimed = store.some(
		(other) =>
			other.id !== record.id &&
			other.approved &&
			other.scope === "repo" &&
			other.repository?.kind === repository.kind &&
			other.repository.key === repository.key &&
			((identity !== null && memoryClaimKey(other) === identity) ||
				[...commandKeys(other, false)].some((key) => commands.has(key))),
	);
	if (liveClaimed || tombstones === undefined) return liveClaimed;
	const claimKey = identity === null ? null : `claim:${identity}`;
	for (const tombstone of tombstones.values()) {
		if (tombstone.by.actor !== "operator") continue;
		if (tombstone.repositoryKey !== undefined && tombstone.repositoryKey !== repository.key) continue;
		if (claimKey !== null && tombstone.key === claimKey) return true;
		if (tombstone.commandKeys?.some((key) => commands.has(key))) return true;
	}
	return false;
}

function commandKeys(record: MemoryRecord, verifiedOnly: boolean): Set<string> {
	const refs = verifiedOnly
		? record.evidenceRefs.filter((ref) => ref.startsWith(COMMAND_EVIDENCE_REF_PREFIX))
		: record.evidenceRefs;
	return commandRefKeys(refs);
}

/** Apply the same verdict whether observations arrive separately or with a new evidence-backed proposal. */
export function applyMemoryGate(
	record: MemoryRecord,
	at: string,
	store: ReadonlyArray<MemoryRecord> = [],
	tombstones?: ReadonlyMap<string, MemoryTombstone>,
): MemoryGateVerdict {
	const verdict = evaluateMemoryGate(record, store, tombstones);
	if (verdict === "approve") {
		record.approved = true;
		record.lastVerifiedAt = at;
		record.approval = { by: "guardian", at };
	} else if (verdict === "demote") {
		record.approved = false;
		Reflect.deleteProperty(record, "approval");
		record.regressions = [...(record.regressions ?? []), `contradicted after guardian approval at ${at}`];
	}
	return verdict;
}

/**
 * Add one observation to a record already cloned for this mutation. A delivery
 * is counted; a verdict joins the window scoped to the record's current
 * revision, once per session, kind and revision, and the window keeps its
 * newest contradiction however many verdicts follow it.
 */
export function observeMemoryRecord(
	record: MemoryRecord,
	input: { sessionId: string; kind: MemoryObservationKind } & MemoryVerdictScope,
	at: string,
): void {
	if (input.kind === "delivered") {
		record.deliveredCount = (record.deliveredCount ?? 0) + 1;
		if (record.lastDeliveredAt === undefined || at > record.lastDeliveredAt) record.lastDeliveredAt = at;
		return;
	}
	const revision = memoryRevision(record);
	const seen = (record.observations ?? []).some(
		(item) => item.sessionId === input.sessionId && item.kind === input.kind && item.revision === revision,
	);
	// A later session that saw an approved lesson hold re-verified it; approval itself does not change.
	if (input.kind === "held" && record.approved) record.lastVerifiedAt = at;
	if (seen) return;
	const observation: MemoryObservation = {
		at,
		sessionId: input.sessionId,
		kind: input.kind,
		revision,
		...(input.branch !== undefined ? { branch: input.branch } : {}),
		...(input.head !== undefined ? { head: input.head } : {}),
		...(input.prompted !== undefined ? { prompted: input.prompted } : {}),
	};
	record.observations = boundedVerdicts([...(record.observations ?? []), observation], record);
}

/**
 * The newest verdicts, at most `MEMORY_OBSERVATIONS_MAX`, pinning the newest
 * contradiction (overall and on the current revision when `record` is given)
 * and the approving unprompted `held` demonstrations so reminder-confirmed
 * sessions cannot push them out of the window.
 */
export function boundedVerdicts(
	verdicts: ReadonlyArray<MemoryObservation>,
	record?: MemoryRecord,
): MemoryObservation[] {
	if (verdicts.length <= MEMORY_OBSERVATIONS_MAX) return [...verdicts];
	const pinned = new Set<MemoryObservation>();
	const newestContradiction = [...verdicts].reverse().find((item) => item.kind === "contradicted");
	if (newestContradiction !== undefined) pinned.add(newestContradiction);
	if (record !== undefined) {
		const revision = memoryRevision(record);
		const authors = recordAuthorSessions(record);
		const currentContradiction = [...verdicts]
			.reverse()
			.find((item) => item.kind === "contradicted" && item.revision === revision);
		if (currentContradiction !== undefined && pinned.size < MEMORY_OBSERVATIONS_MAX) pinned.add(currentContradiction);
		pinHeldDemonstrations(verdicts, revision, authors, pinned);
	} else {
		const seenRevisions = new Set<string>();
		const noAuthors = new Set<string>();
		for (const item of [...verdicts].reverse()) {
			if (pinned.size >= MEMORY_OBSERVATIONS_MAX) break;
			if (seenRevisions.has(item.revision)) continue;
			seenRevisions.add(item.revision);
			pinHeldDemonstrations(verdicts, item.revision, noAuthors, pinned);
		}
	}
	const remaining = MEMORY_OBSERVATIONS_MAX - pinned.size;
	const rest =
		remaining > 0
			? new Set(verdicts.filter((item) => !pinned.has(item)).slice(-remaining))
			: new Set<MemoryObservation>();
	return verdicts.filter((item) => pinned.has(item) || rest.has(item));
}

function pinHeldDemonstrations(
	verdicts: ReadonlyArray<MemoryObservation>,
	revision: string,
	authors: ReadonlySet<string>,
	pinned: Set<MemoryObservation>,
): void {
	const sessions = new Set<string>();
	for (const item of verdicts) {
		if (sessions.size >= MEMORY_GATE_DEMONSTRATIONS || pinned.size >= MEMORY_OBSERVATIONS_MAX) break;
		if (
			item.kind !== "held" ||
			item.prompted === true ||
			item.revision !== revision ||
			authors.has(item.sessionId) ||
			sessions.has(item.sessionId)
		)
			continue;
		sessions.add(item.sessionId);
		pinned.add(item);
	}
}

/**
 * Append observations and apply the gate inside the store's one locked
 * read-modify-write, so concurrent sessions and operator decisions are never
 * overwritten by a copy read before them.
 */
export async function recordMemoryObservations(
	dataDir: string,
	inputs: ReadonlyArray<MemoryObservationInput>,
	now: Date = new Date(),
	options: MemoryMutationOptions = {},
): Promise<MemoryGateOutcome> {
	const outcome: MemoryGateOutcome = { approved: [], demoted: [], missing: [], observed: [] };
	if (inputs.length === 0) return outcome;
	const at = now.toISOString();
	return mutateMemoryRecords(
		dataDir,
		(records, { fold }) => {
			const byId = new Map(records.map((record) => [record.id, record]));
			const touched = new Map<string, MemoryRecord>();
			for (const input of inputs) {
				const current = touched.get(input.memoryId) ?? byId.get(input.memoryId);
				if (current === undefined) {
					outcome.missing.push(input.memoryId);
					continue;
				}
				// An operator-decided record still collects verdicts and deliveries, which delivery holds or withholds it
				// by; `observeMemoryRecord` touches neither its words, its claim nor the decision, and the gate holds it.
				const next = touched.has(current.id) ? current : cloneMemoryRecord(current);
				observeMemoryRecord(next, input, at);
				touched.set(next.id, next);
				outcome.observed.push({
					memoryId: next.id,
					sessionId: input.sessionId,
					kind: input.kind,
					revision: memoryRevision(next),
					operator: operatorDecided(next),
				});
			}
			if (touched.size === 0) return { result: outcome };
			gateTouched(records, touched, at, outcome, fold.tombstones);
			const beforeWrite = journalGateVerdicts(dataDir, outcome.approved, outcome.demoted, at, null);
			return {
				records: records.map((record) => touched.get(record.id) ?? record),
				...(beforeWrite !== undefined ? { beforeWrite } : {}),
				result: outcome,
			};
		},
		options,
	);
}

function gateTouched(
	records: ReadonlyArray<MemoryRecord>,
	touched: ReadonlyMap<string, MemoryRecord>,
	at: string,
	outcome: MemoryGateOutcome,
	tombstones?: ReadonlyMap<string, MemoryTombstone>,
): void {
	for (const record of touched.values()) {
		// Approvals made earlier in this loop are part of the store the next verdict reads.
		const verdict = applyMemoryGate(
			record,
			at,
			records.map((candidate) => touched.get(candidate.id) ?? candidate),
			tombstones,
		);
		if (verdict === "approve") outcome.approved.push(record);
		else if (verdict === "demote") outcome.demoted.push(record);
	}
}

/** One shell call a session made, as the host recorded it. */
export interface ClaimReceipt {
	command: string;
	ok: boolean;
	/** The call's own working directory; absent means the workspace root. */
	cwd?: string;
}

/**
 * What one session's receipts, in order, say about a claim; the session's
 * last word on it decides. A command claim is held by a success of a segment
 * that vouches for it (`receiptVouches`) and contradicted by a later lone
 * invocation of it failing. A fix claim is held by its failed pattern failing
 * and its fixed pattern then succeeding with no success of the failed pattern
 * in between (DESIGN 4.4, rules capture); a later failure of the fixed pattern
 * contradicts it, as does the fixed pattern failing right after the failed
 * one. A failed chain does not say which segment failed, so only a lone
 * invocation counts as a failure. A source claim is not judged by shell
 * receipts. An unrelated success on the same subject vouches for nothing.
 */
export function claimDemonstration(
	claim: MemoryClaim,
	receipts: ReadonlyArray<ClaimReceipt>,
	root: string,
	scratchRoots: ReadonlyArray<string> = [],
): "held" | "contradicted" | null {
	if (claim.kind === "source") return null;
	const vouches = (pattern: MemoryClaimCommand, receipt: ClaimReceipt, ok: boolean): boolean => {
		if (receipt.ok !== ok) return false;
		const segments = commandSegments(receipt.command, root, receipt.cwd);
		if (!ok && segments.length !== 1) return false;
		return segments.some((segment) => receiptVouches(pattern, segment, scratchRoots));
	};
	let verdict: "held" | "contradicted" | null = null;
	if (claim.kind === "command") {
		for (const receipt of receipts) {
			if (vouches(claim.command, receipt, true)) verdict = "held";
			else if (vouches(claim.command, receipt, false)) verdict = "contradicted";
		}
		return verdict;
	}
	let failedOpen = false;
	for (const receipt of receipts) {
		if (vouches(claim.failed, receipt, false)) failedOpen = true;
		else if (vouches(claim.failed, receipt, true)) failedOpen = false;
		else if (failedOpen && vouches(claim.fixed, receipt, true)) {
			verdict = "held";
			failedOpen = false;
		} else if ((failedOpen || verdict === "held") && vouches(claim.fixed, receipt, false)) verdict = "contradicted";
	}
	return verdict;
}

interface ClaimSessionInput {
	sessionId: string;
	/** The session's workspace; its repository files the claim and roots its receipts. */
	cwd: string;
	/** The note's words, written as the current revision when this session demonstrates the claim. */
	lesson: string;
	claim: MemoryClaim;
	/** Conditions the claim holds under beyond its repository; a claim under other conditions is another record. */
	appliesWhen?: ReadonlyArray<string>;
	receipts: ReadonlyArray<ClaimReceipt>;
	/** The note had been delivered to this session before its receipts. */
	prompted?: boolean;
	scratchRoots?: ReadonlyArray<string>;
	now?: Date;
	writeOptions?: MemoryMutationOptions;
}

interface ClaimSessionResult {
	record: MemoryRecord | null;
	created: boolean;
	verdict: "held" | "contradicted" | null;
	gate: MemoryGateVerdict | null;
	refused?: string;
}

/**
 * File one session's receipts against a claim. The record is found by claim
 * identity, so every session that demonstrates one claim lands on one record;
 * the first to demonstrate it writes it and is its author. A note's wording is
 * the current revision; a different wording a demonstrating session brings is
 * a new revision, and only verdicts on it count from then on. An operator's
 * decision and a lesson are never reworded. A session whose receipts neither
 * hold nor contradict the claim writes nothing. A tombstoned claim or text is
 * refused inside the lock.
 */
export async function recordClaimSession(dataDir: string, input: ClaimSessionInput): Promise<ClaimSessionResult> {
	const repository = canonicalMemoryRepositoryIdentity(input.cwd);
	if (repository === null) throw new Error("a claim note requires a canonical repository identity");
	const refusal = claimPathRefusal(input.claim, repository.key, input.scratchRoots ?? []);
	if (refusal !== null) throw new Error(refusal);
	const verdict = claimDemonstration(input.claim, input.receipts, input.cwd, input.scratchRoots ?? []);
	const at = (input.now ?? new Date()).toISOString();
	const candidate = claimNoteRecord(input, repository, at);
	const scope: MemoryVerdictScope = {
		...checkoutPosition(input.cwd),
		...(input.prompted !== undefined ? { prompted: input.prompted } : {}),
	};
	const identity = memoryClaimKey(candidate);
	return mutateMemoryRecords<ClaimSessionResult>(
		dataDir,
		(records, { fold }) => {
			const blocked = findBlockingTombstone(fold.tombstones, candidate);
			if (blocked !== null) {
				return {
					result: { record: null, created: false, verdict, gate: null, refused: tombstoneRefusalMessage(blocked) },
				};
			}
			const existing = records.find((record) => record.id === candidate.id || memoryClaimKey(record) === identity);
			// No receipt verdict, or the operator's decision: nothing is written.
			if (verdict === null || (existing !== undefined && operatorDecided(existing)))
				return { result: { record: existing ?? null, created: false, verdict, gate: null } };
			if (existing === undefined && verdict !== "held")
				return { result: { record: null, created: false, verdict, gate: null } };
			const record = existing === undefined ? candidate : cloneMemoryRecord(existing);
			if (existing !== undefined && verdict === "held" && !record.approved)
				reviseMemoryLesson(record, candidate.lesson, record.evidenceRefs, input.sessionId, at);
			observeMemoryRecord(record, { sessionId: input.sessionId, kind: verdict, ...scope }, at);
			const next =
				existing === undefined ? [...records, record] : records.map((item) => (item === existing ? record : item));
			const gate = applyMemoryGate(record, at, next, fold.tombstones);
			const beforeWrite = journalGateVerdicts(
				dataDir,
				gate === "approve" ? [record] : [],
				gate === "demote" ? [record] : [],
				at,
				input.sessionId,
			);
			return {
				records: next,
				...(beforeWrite !== undefined ? { beforeWrite } : {}),
				result: { record, created: existing === undefined, verdict, gate },
			};
		},
		input.writeOptions,
	);
}

/** Build a `beforeWrite` hook that journals guardian-gate approvals and demotions inside the store lock. */
export function journalGateVerdicts(
	dataDir: string,
	approved: ReadonlyArray<MemoryRecord>,
	demoted: ReadonlyArray<MemoryRecord>,
	at: string,
	sessionId: string | null,
): (() => void) | undefined {
	if (approved.length === 0 && demoted.length === 0) return undefined;
	const by = { actor: "policy", sessionId, surface: "guardian-gate" } as const;
	return () => {
		if (approved.length > 0) {
			appendMemoryDecisionUnlocked(dataDir, {
				at,
				by,
				op: "approve",
				items: approved.map((record) => ({ id: record.id, key: forgetKey(record) })),
				reason: "guardian gate approved after independent demonstrations",
			});
		}
		if (demoted.length > 0) {
			appendMemoryDecisionUnlocked(dataDir, {
				at,
				by,
				op: "demote",
				items: demoted.map((record) => ({ id: record.id, key: forgetKey(record) })),
				reason: "contradicted after guardian approval",
			});
		}
	};
}

/**
 * Give a note new words or evidence. A change is a new current revision, written by `sessionId`; the earlier ones
 * stay listed, the oldest dropped first. Unchanged words and evidence change nothing.
 */
export function reviseMemoryLesson(
	record: MemoryRecord,
	lesson: string,
	evidenceRefs: ReadonlyArray<string>,
	sessionId: string,
	at: string,
): void {
	const before = memoryRevision(record);
	if (memoryRevision({ lesson, evidenceRefs: [...evidenceRefs] }) === before) return;
	const history = record.revisions ?? [
		{ revision: before, lesson: record.lesson, at: record.createdAt, sessionId: revisionAuthor(record) ?? sessionId },
	];
	record.lesson = lesson;
	record.evidenceRefs = [...evidenceRefs];
	record.revisions = [...history, { revision: memoryRevision(record), lesson, at, sessionId }].slice(
		-MEMORY_REVISIONS_MAX,
	);
}

function claimNoteRecord(
	input: ClaimSessionInput,
	repository: NonNullable<ReturnType<typeof canonicalMemoryRepositoryIdentity>>,
	at: string,
): MemoryRecord {
	return claimNote({
		sessionId: input.sessionId,
		lesson: input.lesson,
		claim: input.claim,
		repository,
		at,
		...(input.appliesWhen !== undefined ? { appliesWhen: input.appliesWhen } : {}),
	});
}
