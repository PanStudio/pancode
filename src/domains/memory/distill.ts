// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
/**
 * Distillation (DESIGN 4.6, decision D1): the one paid step over the durable store. Notes nobody decided on pile up
 * when no gate can approve them (no claim, or a quote only) and no operator reviews them one by one; several of them
 * often say one thing. Clusters of such notes are chosen without a model, one `memory.consolidate` call per cluster
 * writes a single note in their place, and the host files it as a proposal: an unapproved record that names the notes
 * it would replace (`supersedes`) and leaves them untouched. Only an operator approving it applies the consolidation
 * (`forgetMemory`, `into.proposalId`); rejecting it drops the proposal and tombstones its cluster. Nothing here ever
 * removes or rewrites a record.
 */

import { sha256Hex } from "../../core/hash.js";
import { memoryRouteJson } from "../../lib/secrets/memory-route.js";
import { createRedactionTally, redactSecretsPreservingMarkers } from "../../lib/secrets/redact.js";
import { MEMORY_DISTILL_SYSTEM_PROMPT } from "../prompts/memory-intervention.js";
import {
	distillClusterKey,
	findBlockingTombstone,
	isMemoryRecordExpiredByField,
	readMemoryDecisions,
	readMemoryTombstones,
} from "./forget.js";
import { operatorDecided } from "./guardian-gate.js";
import { lessonSubject } from "./lesson-evidence.js";
import { repositoryApplies } from "./operations.js";
import { OPERATOR_STATEMENT_MAX_CHARS, operatorStatementHoldsSecret } from "./operator-statement.js";
import { memoryRevision } from "./promotion.js";
import { memoryGateTerms } from "./relevance.js";
import { mutateMemoryRecords } from "./store.js";
import { rejectStoredContent } from "./task-memory-output.js";
import type { TaskMemoryModelClient, TaskMemoryStepUsage } from "./task-memory-policy.js";
import {
	MEMORY_DISTILLED_FROM_MAX,
	type MemoryDistilledSource,
	type MemoryRecord,
	type MemoryRepositoryIdentity,
	OPERATOR_STATED_KINDS,
	type OperatorStatedKind,
} from "./types.js";
import { validateMemoryRecord } from "./validate.js";

/** Fewer notes than this are a rewording, not a distillation. */
const DISTILL_MIN_MEMBERS = 3;
/** Note text one call reads, at most; the newest members fill it first. */
const DISTILL_MAX_INPUT_CHARS = 2_000;
const DISTILL_MAX_OUTPUT_TOKENS = 300;
/** Distinctive subject terms two notes must share to be linked when no command, path or variable links them. */
const DISTILL_MIN_SHARED_TERMS = 2;
/** Notes of one applicability considered per pass, newest first: linking is quadratic in them. */
const DISTILL_NOTES_PER_GROUP = 200;
const DISTILL_EVIDENCE_REFS_MAX = 16;
const DISTILL_CONDITIONS_MAX = 8;
/** An answer longer than this is not the one JSON object the prompt asks for. */
const DISTILL_ANSWER_MAX_CHARS = 16_384;

/** Notes of one applicability that look like one subject, newest first. */
export interface DistillCluster {
	/** Digest of the members' ids and revisions: a cluster is asked about once per process and revision. */
	readonly key: string;
	readonly members: ReadonlyArray<MemoryRecord>;
}

export type DistillOutcome =
	| { readonly kind: "proposed"; readonly record: MemoryRecord }
	/** The model answered and nothing was filed: no overlap, a refused answer, or a source changed meanwhile. */
	| { readonly kind: "declined"; readonly why: string };

/**
 * The next cluster worth one call: undecided notes of this repository, or global ones, that no live proposal already
 * names, that no operator declined to fold at their current revision, and that are not expired. Notes are linked by a
 * shared command, path or environment variable (`lessonSubject`), or by `DISTILL_MIN_SHARED_TERMS` distinctive terms;
 * a cluster of at least `DISTILL_MIN_MEMBERS` is trimmed to the newest that fit `DISTILL_MAX_INPUT_CHARS`. Clusters
 * holding more notes the gate can never approve come first. `skip` names clusters already asked about.
 */
export function nextDistillCluster(
	records: ReadonlyArray<MemoryRecord>,
	options: {
		repository: MemoryRepositoryIdentity | null;
		now: Date;
		declined: ReadonlySet<string>;
		skip: (key: string) => boolean;
	},
): DistillCluster | null {
	const spoken = new Set(
		records.flatMap((record) =>
			liveProposal(record, options.now) ? (record.supersedes ?? []).map((ref) => ref.id) : [],
		),
	);
	const groups = new Map<string, MemoryRecord[]>();
	for (const record of records) {
		if (!distillable(record, options.now) || spoken.has(record.id)) continue;
		if (options.declined.has(sourceRevision(record))) continue;
		const applicability =
			record.scope === "global"
				? "global"
				: record.scope === "repo" && options.repository !== null && repositoryApplies(record, options.repository)
					? "repo"
					: null;
		if (applicability === null) continue;
		groups.set(applicability, [...(groups.get(applicability) ?? []), record]);
	}
	const clusters = [...groups.values()].flatMap((group) =>
		linkedComponents(group.sort(newestFirst).slice(0, DISTILL_NOTES_PER_GROUP)).flatMap((component) => {
			const members = fitInput(component.sort(newestFirst));
			if (members.length < DISTILL_MIN_MEMBERS) return [];
			const key = distillClusterKey(members.map((record) => ({ id: record.id, revision: memoryRevision(record) })));
			return options.skip(key) ? [] : [{ key, members }];
		}),
	);
	clusters.sort(
		(left, right) =>
			unapprovable(right.members) - unapprovable(left.members) || right.members.length - left.members.length,
	);
	return clusters[0] ?? null;
}

/**
 * Sources an operator or expiry declined to fold: the `supersedes` of every distillation proposal the journal shows
 * rejected, dropped or expired (and not since undone), as `id@revision`. A source that changed since may be folded.
 */
export function declinedDistillSources(dataDir: string): Set<string> {
	const decisions = readMemoryDecisions(dataDir);
	const undone = new Set<string>();
	for (const decision of decisions)
		if (decision.op === "undo" && decision.undoes !== undefined) undone.add(decision.undoes);
	const declined = new Set<string>();
	for (const decision of decisions) {
		if (undone.has(decision.id)) continue;
		if (decision.op !== "reject" && decision.op !== "drop" && decision.op !== "expire") continue;
		for (const item of decision.items)
			if (item.before?.provenance?.sourceKind === "distilled")
				for (const ref of item.before.supersedes ?? []) declined.add(`${ref.id}@${ref.revision}`);
	}
	return declined;
}

/**
 * One `memory.consolidate` call over a cluster, and the proposal it yields filed in one locked write. The proposal is
 * refused, and nothing is written, when its cluster key is tombstoned, another live proposal names one of its notes,
 * or a note it replaces was rewritten, decided or removed since the cluster was read. Occupancy, budget and route
 * errors from the client propagate to the caller, which maps them to its scheduling outcome.
 */
export async function distillCluster(
	dataDir: string,
	cluster: DistillCluster,
	client: TaskMemoryModelClient,
	options: { signal: AbortSignal; timeoutMs: number; onUsage?: (usage: TaskMemoryStepUsage) => void; now?: Date },
): Promise<DistillOutcome> {
	const ids = new Set(cluster.members.map((record) => record.id));
	const notes = cluster.members.map((record) => {
		const verdicts = record.observations ?? [];
		return {
			id: record.id,
			note: record.lesson,
			evidence: record.claim?.kind ?? "none",
			held: verdicts.filter((item) => item.kind === "held").length,
			contradicted: verdicts.filter((item) => item.kind === "contradicted").length,
		};
	});
	if (options.signal.aborted) throw options.signal.reason;
	const now = options.now ?? new Date();
	const userPrompt = memoryRouteJson({ notes });
	const signal = AbortSignal.any([
		options.signal,
		AbortSignal.timeout(Math.max(1, options.timeoutMs) + (client.loadAllowanceMs?.() ?? 0)),
	]);
	const completion = client.complete({
		purpose: "memory.consolidate",
		systemPrompt: MEMORY_DISTILL_SYSTEM_PROMPT,
		userPrompt,
		maxTokens: DISTILL_MAX_OUTPUT_TOKENS,
		signal,
		...(options.onUsage === undefined ? {} : { onUsage: options.onUsage }),
	});
	// The race below abandons a late completion of an abort-ignoring client; its rejection is already handled there.
	void completion.catch(() => {});
	let onAbort: (() => void) | undefined;
	const aborted = new Promise<never>((_, reject) => {
		if (signal.aborted) {
			reject(signal.reason);
			return;
		}
		onAbort = () => reject(signal.reason);
		signal.addEventListener("abort", onAbort, { once: true });
	});
	let response: Awaited<typeof completion>;
	try {
		response = await Promise.race([completion, aborted]);
	} finally {
		if (onAbort !== undefined) signal.removeEventListener("abort", onAbort);
	}
	const answer = readDistillAnswer(response.text, ids, cluster.members.map((record) => record.lesson).join("\n"));
	if ("refused" in answer) return { kind: "declined", why: answer.refused };
	const dropped = cluster.members.filter((record) => answer.drop.includes(record.id));
	const proposal = proposalRecord(dropped, answer, client, now);
	const checked = validateMemoryRecord(proposal);
	if (!checked.valid) return { kind: "declined", why: `invalid proposal: ${checked.issues[0]?.message ?? "unknown"}` };
	return mutateMemoryRecords<DistillOutcome>(
		dataDir,
		(records) => {
			if (findBlockingTombstone(readMemoryTombstones(dataDir), checked.record) !== null)
				return { result: { kind: "declined", why: "an operator rejected or forgot this distillation" } };
			const stale = dropped.find((source) => {
				const current = records.find((record) => record.id === source.id);
				return (
					current === undefined ||
					current.approved ||
					operatorDecided(current) ||
					memoryRevision(current) !== memoryRevision(source)
				);
			});
			if (stale !== undefined) return { result: { kind: "declined", why: `${stale.id} changed meanwhile` } };
			const taken = new Set(dropped.map((record) => record.id));
			if (
				records.some(
					(record) =>
						record.id === proposal.id ||
						(liveProposal(record, now) && (record.supersedes ?? []).some((ref) => taken.has(ref.id))),
				)
			)
				return { result: { kind: "declined", why: "another proposal already names these notes" } };
			return { records: [...records, checked.record], result: { kind: "proposed", record: checked.record } };
		},
		{ signal: options.signal },
	);
}

/** An undecided note that may be folded: not a lesson, not the operator's, not a proposal, not expired. */
function distillable(record: MemoryRecord, now: Date): boolean {
	return (
		!record.approved &&
		!operatorDecided(record) &&
		record.provenance?.sourceKind !== "distilled" &&
		!isMemoryRecordExpiredByField(record, now)
	);
}

function liveProposal(record: MemoryRecord, now: Date): boolean {
	return (
		!record.approved &&
		record.provenance?.sourceKind === "distilled" &&
		record.supersedes !== undefined &&
		!isMemoryRecordExpiredByField(record, now)
	);
}

function sourceRevision(record: MemoryRecord): string {
	return `${record.id}@${memoryRevision(record)}`;
}

/** Notes no gate can ever approve alone: no claim, or a quote only. Distillation is the only way they consolidate. */
function unapprovable(members: ReadonlyArray<MemoryRecord>): number {
	return members.filter((record) => record.claim === undefined || record.claim.kind === "source").length;
}

function newestFirst(left: MemoryRecord, right: MemoryRecord): number {
	return lastSeen(right).localeCompare(lastSeen(left)) || left.id.localeCompare(right.id);
}

function lastSeen(record: MemoryRecord): string {
	let latest = record.lastDeliveredAt ?? record.createdAt;
	for (const item of record.observations ?? []) if (item.at > latest) latest = item.at;
	return latest;
}

/** The newest members whose text fits one call's input, at most `MEMORY_DISTILLED_FROM_MAX`. */
function fitInput(members: ReadonlyArray<MemoryRecord>): MemoryRecord[] {
	const kept: MemoryRecord[] = [];
	let chars = 0;
	for (const record of members) {
		if (kept.length >= MEMORY_DISTILLED_FROM_MAX) break;
		if (chars + record.lesson.length > DISTILL_MAX_INPUT_CHARS) continue;
		chars += record.lesson.length;
		kept.push(record);
	}
	return kept;
}

/** Connected components of notes linked by a shared subject handle or enough shared distinctive terms. */
function linkedComponents(notes: ReadonlyArray<MemoryRecord>): MemoryRecord[][] {
	const parent = notes.map((_, index) => index);
	const root = (index: number): number => {
		let at = index;
		while (parent[at] !== at) at = parent[at] ?? at;
		return at;
	};
	const join = (left: number, right: number) => {
		parent[root(left)] = root(right);
	};
	const byHandle = new Map<string, number>();
	const terms = notes.map((record) => memoryGateTerms(record.lesson));
	notes.forEach((record, index) => {
		const subject = lessonSubject(record.lesson);
		const handles = [
			...subject.commands.map((command) => `command:${command.replace(/\s+/gu, " ")}`),
			...subject.paths.map((path) => `path:${path.replace(/^\.\//u, "")}`),
			...subject.envVars.map((name) => `env:${name}`),
		];
		for (const handle of handles) {
			const first = byHandle.get(handle);
			if (first === undefined) byHandle.set(handle, index);
			else join(index, first);
		}
		const own = terms[index] ?? new Set<string>();
		for (let other = 0; other < index; other += 1) {
			let shared = 0;
			for (const term of terms[other] ?? []) if (own.has(term) && ++shared >= DISTILL_MIN_SHARED_TERMS) break;
			if (shared >= DISTILL_MIN_SHARED_TERMS) join(index, other);
		}
	});
	const components = new Map<number, MemoryRecord[]>();
	notes.forEach((record, index) => {
		const at = root(index);
		components.set(at, [...(components.get(at) ?? []), record]);
	});
	return [...components.values()];
}

/**
 * The one JSON object the prompt asks for, checked: text within the operator statement bound, holding no secret and
 * no leaked template or reasoning, and at least two ids, each from the cluster. Anything else is refused whole.
 */
function readDistillAnswer(
	raw: string,
	ids: ReadonlySet<string>,
	reference: string,
): { text: string; kind: OperatorStatedKind; drop: string[] } | { refused: string } {
	// Small local models wrap an answer in a reasoning block or a fence; neither changes what they decided.
	const body = raw
		.slice(0, DISTILL_ANSWER_MAX_CHARS)
		.replace(/<think>[\s\S]*?<\/think>/gu, "")
		.replace(/```(?:json)?/gu, "");
	const start = [...body.matchAll(/\{\s*"text"/gu)].at(-1)?.index ?? body.indexOf("{");
	let value: unknown = null;
	for (let end = body.lastIndexOf("}"); start >= 0 && end > start; end = body.lastIndexOf("}", end - 1)) {
		try {
			value = JSON.parse(body.slice(start, end + 1));
			break;
		} catch {
			// A trailing sentence or a brace inside the text; try the next shorter candidate.
		}
	}
	if (value === null || typeof value !== "object" || Array.isArray(value)) return { refused: "no JSON object" };
	const { text, kind, drop } = value as Record<string, unknown>;
	if (typeof text !== "string" || !Array.isArray(drop)) return { refused: "text or drop missing" };
	const tally = createRedactionTally();
	const words = redactSecretsPreservingMarkers(text, tally).replace(/\s+/gu, " ").trim();
	if (words.length === 0 || drop.length === 0) return { refused: "the notes do not overlap" };
	if (words.length > OPERATOR_STATEMENT_MAX_CHARS) return { refused: `longer than ${OPERATOR_STATEMENT_MAX_CHARS}` };
	if (tally.count > 0 || operatorStatementHoldsSecret(text)) return { refused: "it looks like a secret" };
	const leaked = rejectStoredContent(words, reference);
	if (leaked !== null) return { refused: leaked };
	const named = [...new Set(drop.filter((id): id is string => typeof id === "string"))];
	if (named.length !== drop.length || named.some((id) => !ids.has(id))) return { refused: "an id outside the cluster" };
	if (named.length < 2) return { refused: "fewer than two notes replaced" };
	const stated = typeof kind === "string" && (OPERATOR_STATED_KINDS as readonly string[]).includes(kind) ? kind : "fact";
	return { text: words, kind: stated as OperatorStatedKind, drop: named };
}

/**
 * The proposal record: the distilled text in the sources' applicability, their command and source evidence joined,
 * their standing summarized in `distilledFrom` and their exact revisions in `supersedes`. It has no claim, so no gate
 * speaks for it: only an operator approval makes it a lesson.
 */
function proposalRecord(
	sources: ReadonlyArray<MemoryRecord>,
	answer: { text: string; kind: OperatorStatedKind },
	client: TaskMemoryModelClient,
	now: Date,
): MemoryRecord {
	const [first] = sources;
	const supersedes = sources.map((record) => ({ id: record.id, revision: memoryRevision(record) }));
	const distilledFrom: MemoryDistilledSource[] = sources.map((record) => {
		const verdicts = record.observations ?? [];
		return {
			id: record.id,
			revision: memoryRevision(record),
			key: record.key,
			...(record.provenance === undefined ? {} : { sourceKind: record.provenance.sourceKind }),
			...(record.approval === undefined ? {} : { approvedBy: record.approval.by }),
			held: verdicts.filter((item) => item.kind === "held").length,
			contradicted: verdicts.filter((item) => item.kind === "contradicted").length,
		};
	});
	const union = (values: ReadonlyArray<string>, max: number) => [...new Set(values)].slice(0, max);
	return {
		id: `mem-${sha256Hex(distillClusterKey(supersedes)).slice(0, 16)}`,
		scope: first?.scope ?? "global",
		key: `distilled:${answer.kind}`,
		lesson: answer.text,
		// The sources' command and source evidence, which delivery keeps checking, then the sessions they came from.
		evidenceRefs: union(
			[
				...sources.flatMap((record) => record.evidenceRefs.filter((ref) => /^(?:command|source):/u.test(ref))),
				...sources.flatMap((record) => record.evidenceRefs.filter((ref) => !/^(?:command|source):/u.test(ref))),
			],
			DISTILL_EVIDENCE_REFS_MAX,
		),
		appliesWhen: union(
			sources.flatMap((record) => record.appliesWhen),
			DISTILL_CONDITIONS_MAX,
		),
		avoidWhen: [],
		confidence: Math.max(...sources.map((record) => record.confidence)),
		createdAt: now.toISOString(),
		approved: false,
		...(first?.repository === undefined ? {} : { repository: { ...first.repository } }),
		provenance: {
			sourceKind: "distilled",
			distilledFrom,
			distilledBy: client.route === undefined ? "memory" : `${client.route.connectionId}/${client.route.modelId}`,
		},
		supersedes,
	};
}
