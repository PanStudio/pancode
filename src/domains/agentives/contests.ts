// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
/**
 * G1 coordinator helpers for contests (competitors / slot audience), councils (peers / round audience), and gated
 * reviews (serialized / gate verdict). Each opens an `AgentLedger` collective, records host facts, enforces D7 judge
 * blinding (judges and reviewers never receive a ledger binding or candidate entries), and records D15 isolation
 * honestly (`unenforced` whenever the OS sandbox is off or unproved, never "sealed").
 */
import { createHash } from "node:crypto";
import type { BodyOf, LedgerAuthor } from "../../lib/worker-wire/agentives.js";
import type { CollectiveView } from "./fold.js";
import { hostLedger, openCollectives, releaseHostLedger } from "./host.js";
import { AgentLedger } from "./ledger.js";

export type ContestIsolation = "enforced" | "unenforced";
export type AttemptOutcome = BodyOf<"attempt.end">["outcome"];
export type NoRunReason = NonNullable<BodyOf<"attempt.end">["noRun"]>;
export type CloseOutcome = BodyOf<"collective.close">["outcome"];

export interface SandboxIsolationReceipt {
	readonly mode: string;
	readonly backend: string | null;
	readonly available?: boolean | null;
	readonly unconfined?: boolean;
}

const HEX_64 = /^[0-9a-f]{64}$/;
const INVALID_LEDGER_CHARS = /[^A-Za-z0-9._-]+/g;

function sha256Hex(value: string): string {
	return createHash("sha256").update(value).digest("hex");
}

function toDigest(value: string | undefined, fallback: string): string {
	if (value !== undefined) {
		const stripped = value.startsWith("sha256:") ? value.slice(7) : value;
		if (HEX_64.test(stripped)) return stripped;
	}
	return sha256Hex(fallback);
}

function clampText(value: string, max: number, fallback: string): string {
	const trimmed = value.trim();
	if (trimmed.length === 0) return fallback;
	return trimmed.length <= max ? trimmed : `${trimmed.slice(0, max - 1)}…`;
}

function clampPaths(paths: readonly string[] | undefined): string[] {
	if (!paths || paths.length === 0) return [];
	return paths
		.filter((entry) => entry.trim().length > 0)
		.slice(0, 8)
		.map((entry) => clampText(entry, 200, "."));
}

/** Map a session or group identifier to a safe agent ledger id (`^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$`). */
export function normalizeLedgerId(raw: string): string {
	const cleaned = raw.replace(INVALID_LEDGER_CHARS, "-").replace(/^-+/, "");
	const prefixed = /^[A-Za-z0-9]/.test(cleaned) ? cleaned : `g-${cleaned}`;
	return prefixed.slice(0, 128) || "g-default";
}

/** Map a dispatch run outcome string to an agent ledger `attempt.end` outcome. */
export function ledgerOutcomeOf(status: string): AttemptOutcome {
	if (status === "succeeded") return "succeeded";
	if (status === "timed_out") return "timed_out";
	if (status === "aborted" || status === "cancelled" || status === "canceled") return "canceled";
	if (status === "denied_by_policy") return "denied_by_policy";
	if (status === "spawn_failed") return "spawn_failed";
	if (status === "stalled") return "stalled";
	if (status === "abandoned") return "abandoned";
	return "failed";
}

/**
 * D15: isolation is `enforced` only when every candidate receipt proves an active, non-off, non-unconfined OS sandbox
 * backend. Otherwise it is `unenforced` and must never be described as "sealed".
 */
export function contestIsolationOf(
	receipts: ReadonlyArray<{ readonly sandbox?: SandboxIsolationReceipt | undefined }>,
): ContestIsolation {
	if (receipts.length === 0) return "unenforced";
	for (const item of receipts) {
		const sb = item.sandbox;
		if (sb === undefined) return "unenforced";
		if (sb.mode === "off") return "unenforced";
		if (sb.backend === null || sb.backend === "") return "unenforced";
		if (sb.available !== true) return "unenforced";
		if (sb.unconfined === true) return "unenforced";
	}
	return "enforced";
}

/**
 * Coordinator-only summary of a contest, council, or review collective. Never sent to candidates, judges, or reviewers.
 * Surfaces `isolation: unenforced` explicitly whenever isolation is unenforced and never calls a collective "sealed".
 */
export function renderCollectiveBoard(view: CollectiveView, isolationOverride?: ContestIsolation): string {
	const isolation = isolationOverride ?? view.policy.isolation;
	const lines: string[] = [
		`collective ${view.id} (${view.policy.form}, audience=${view.policy.audience}, status=${view.status}, isolation=${isolation})`,
	];
	for (const task of view.tasks) {
		lines.push(`  task ${task.id}: ${task.state} (${task.attempts.length} attempts)`);
	}
	for (const barrier of view.barriers) {
		const present = barrier.present.join(", ") || "none";
		const missing =
			barrier.missing.length > 0 ? ` missing=[${barrier.missing.map((m) => `${m.member}:${m.reason}`).join(", ")}]` : "";
		lines.push(`  round ${barrier.round} barrier: present=[${present}]${missing}`);
	}
	for (const verdict of view.verdicts) {
		const parts = [`verdict ${verdict.id}: ${verdict.outcome}`, `cycle=${verdict.cycle}`];
		if (verdict.winner) parts.push(`winner=${verdict.winner}`);
		parts.push(`packet=${verdict.packet.slice(0, 12)}`);
		if (verdict.decisions.length > 0) {
			parts.push(`decisions=[${verdict.decisions.map((d) => d.act).join(",")}]`);
		}
		lines.push(`  ${parts.join(" ")}`);
	}
	if (view.close) {
		lines.push(`  closed: ${view.close.outcome}`);
	}
	return lines.join("\n");
}

function safeRecord(ledger: AgentLedger, draft: Parameters<AgentLedger["record"]>[0]): string | null {
	try {
		return ledger.record(draft).id;
	} catch {
		return null;
	}
}

async function openBoardLedger(ledgerId: string, root: string | undefined): Promise<AgentLedger | null> {
	try {
		return root === undefined
			? await hostLedger(ledgerId)
			: await AgentLedger.open({ ledger: ledgerId, owned: () => true, root });
	} catch {
		return null;
	}
}

async function closeBoardLedger(ledger: AgentLedger, ledgerId: string, root: string | undefined): Promise<void> {
	if (root !== undefined) {
		await ledger.close().catch(() => {});
		return;
	}
	await ledger.flush().catch(() => {});
	if (ledger.state !== "open" || openCollectives(ledger).length === 0) {
		await releaseHostLedger(ledgerId).catch(() => {});
	}
}

function defaultMemberCapabilities(peerData: boolean): BodyOf<"member.join">["capabilities"] {
	return {
		hostFacts: true,
		readBoard: peerData,
		propose: false,
		peerData,
		directive: false,
		abort: true,
	};
}

export interface MemberJoinInput {
	run: string;
	agent: string;
	role?: string;
	node?: string;
	target?: string;
	model?: string;
}

export interface AttemptEndInput {
	outcome: AttemptOutcome;
	run?: string;
	noRun?: NoRunReason;
	evidence?: string;
	preview?: string;
	settlement?: string;
}

export interface ContestBoardOptions {
	ledgerId: string;
	root?: string | undefined;
	origin: string;
	confirm: "operator" | "policy";
	isolation: ContestIsolation;
	candidateCount: number;
	writes?: readonly string[] | undefined;
	title: string;
	brief: string;
	plan?: string | undefined;
}

export interface ContestBoard {
	readonly ledger: AgentLedger;
	readonly ledgerId: string;
	readonly collective: string;
	readonly task: string;
	readonly isolation: ContestIsolation;
	seatForSlot(slot: number): string;
	hasMemberRun(slot: number, runId: string): boolean;
	assignCandidate(slot: number): string | null;
	joinCandidate(slot: number, attempt: string, join: MemberJoinInput): string | null;
	endCandidate(slot: number, attempt: string, end: AttemptEndInput): string | null;
	recordVerdict(input: {
		outcome: "winner" | "no-winner" | "exhausted";
		winnerSlot?: number;
		cycle?: number;
		decision: string;
		packet: string;
	}): string | null;
	recordDecision(verdictEntryId: string, act: "confirm" | "apply", author?: LedgerAuthor): string | null;
	renderBoard(isolationOverride?: ContestIsolation): string | null;
	close(outcome: CloseOutcome, manifestSeed: string): Promise<void>;
}

/** Open a `competitors` / `slot` collective for `dispatch(compete)`. Returns null if the store cannot open. */
export async function openContestBoard(options: ContestBoardOptions): Promise<ContestBoard | null> {
	const ledgerId = normalizeLedgerId(options.ledgerId);
	const ledger = await openBoardLedger(ledgerId, options.root);
	if (ledger === null) return null;

	const collective = ledger.nextCollectiveId();
	const task = ledger.nextTaskIds(1)[0] ?? "t1";
	const workers = Math.max(1, options.candidateCount);
	const opened = safeRecord(ledger, {
		collective,
		body: {
			kind: "collective.open",
			form: "competitors",
			audience: "slot",
			carry: "none",
			failure: "continue",
			settle: { kind: "winner", confirm: options.confirm },
			limits: { workers, writers: workers },
			origin: clampText(options.origin, 200, "compete"),
			...(options.plan ? { plan: toDigest(options.plan, options.origin) } : {}),
			isolation: options.isolation,
		},
	});
	if (opened === null) {
		await closeBoardLedger(ledger, ledgerId, options.root);
		return null;
	}
	safeRecord(ledger, {
		collective,
		body: {
			kind: "graph.revise",
			add: [
				{
					task,
					def: {
						title: clampText(options.title, 200, "contest"),
						dependsOn: [],
						writes: clampPaths(options.writes),
						brief: toDigest(undefined, options.brief),
					},
				},
			],
			revise: [],
			cancel: [],
			rewire: [],
		},
	});

	let closed = false;
	const seatForSlot = (slot: number): string => `m${Math.max(1, Math.floor(slot))}`;

	return {
		ledger,
		ledgerId,
		collective,
		task,
		isolation: options.isolation,
		seatForSlot,
		hasMemberRun(slot, runId) {
			const seat = seatForSlot(slot);
			return ledger.collective(collective)?.attempts.some((a) => a.member === seat && a.run === runId) === true;
		},
		assignCandidate(slot) {
			const attempt = `a${slot}`;
			const id = safeRecord(ledger, {
				collective,
				task,
				body: { kind: "task.assign", member: seatForSlot(slot), attempt, slot },
			});
			return id === null ? null : attempt;
		},
		joinCandidate(slot, attempt, join) {
			return safeRecord(ledger, {
				collective,
				task,
				body: {
					kind: "member.join",
					member: seatForSlot(slot),
					attempt,
					agent: clampText(join.agent, 200, "candidate"),
					role: clampText(join.role ?? "candidate", 64, "candidate"),
					run: clampText(join.run, 128, attempt),
					node: clampText(join.node ?? "local", 128, "local"),
					route: {
						target: clampText(join.target ?? "default", 200, "default"),
						model: clampText(join.model ?? "default", 200, "default"),
					},
					capabilities: defaultMemberCapabilities(false),
				},
			});
		},
		endCandidate(slot, attempt, end) {
			return safeRecord(ledger, {
				collective,
				task,
				body: {
					kind: "attempt.end",
					member: seatForSlot(slot),
					attempt,
					...(end.run ? { run: clampText(end.run, 128, attempt) } : { noRun: end.noRun ?? "cancelled-before-spawn" }),
					outcome: end.outcome,
					...(end.settlement ? { settlement: toDigest(end.settlement, attempt) } : {}),
					...(end.evidence ? { evidence: clampText(end.evidence, 400, end.outcome) } : {}),
					...(end.preview ? { preview: clampText(end.preview, 1000, "") } : {}),
				},
			});
		},
		recordVerdict(input) {
			return safeRecord(ledger, {
				collective,
				task,
				body: {
					kind: "verdict",
					outcome: input.outcome,
					...(input.outcome === "winner" && input.winnerSlot !== undefined ? { winner: seatForSlot(input.winnerSlot) } : {}),
					cycle: Math.max(1, input.cycle ?? 1),
					decision: clampText(input.decision, 200, input.outcome),
					packet: toDigest(input.packet, input.decision),
				},
			});
		},
		recordDecision(verdictEntryId, act, author) {
			return safeRecord(ledger, {
				collective,
				refs: [verdictEntryId],
				...(author ? { author } : {}),
				body: { kind: "decision", act },
			});
		},
		renderBoard(isolationOverride) {
			const snap = ledger.snapshot({ role: "coord" });
			const view = snap.state.collectives.find((c) => c.id === collective);
			return view ? renderCollectiveBoard(view, isolationOverride) : null;
		},
		async close(outcome, manifestSeed) {
			if (!closed) {
				closed = true;
				safeRecord(ledger, {
					collective,
					body: {
						kind: "collective.close",
						outcome,
						manifest: toDigest(undefined, manifestSeed),
					},
				});
			}
			await closeBoardLedger(ledger, ledgerId, options.root);
		},
	};
}

export interface CouncilBoardOptions {
	ledgerId: string;
	root?: string;
	origin: string;
	rounds: number;
	synthesis: "none" | "vote" | "judge";
	isolation: ContestIsolation;
	rosterSize: number;
	title: string;
	brief: string;
}

export interface CouncilBoard {
	readonly ledger: AgentLedger;
	readonly ledgerId: string;
	readonly collective: string;
	readonly tasks: readonly string[];
	readonly isolation: ContestIsolation;
	seatForIndex(seatIndex: number): string;
	assignSeat(round: number, seatIndex: number): string | null;
	joinSeat(round: number, seatIndex: number, attempt: string, join: MemberJoinInput): string | null;
	endSeat(round: number, seatIndex: number, attempt: string, end: AttemptEndInput): string | null;
	recordBarrier(
		round: number,
		presentSeats: string[],
		missingSeats: Array<{ member: string; reason: string }>,
	): string | null;
	renderBoard(isolationOverride?: ContestIsolation): string | null;
	close(outcome: CloseOutcome, manifestSeed: string): Promise<void>;
}

/** Open a `peers` / `round` collective for `dispatch(council)`. Returns null if the store cannot open. */
export async function openCouncilBoard(options: CouncilBoardOptions): Promise<CouncilBoard | null> {
	const ledgerId = normalizeLedgerId(options.ledgerId);
	const ledger = await openBoardLedger(ledgerId, options.root);
	if (ledger === null) return null;

	const collective = ledger.nextCollectiveId();
	const rounds = Math.max(1, options.rounds);
	const tasks = ledger.nextTaskIds(rounds);
	const workers = Math.max(1, options.rosterSize);
	const opened = safeRecord(ledger, {
		collective,
		body: {
			kind: "collective.open",
			form: "peers",
			audience: "round",
			carry: "output",
			failure: "continue",
			settle: { kind: "synthesis", synthesis: options.synthesis },
			limits: { workers, writers: 0 },
			origin: clampText(options.origin, 200, "council"),
			isolation: options.isolation,
		},
	});
	if (opened === null) {
		await closeBoardLedger(ledger, ledgerId, options.root);
		return null;
	}
	const briefDigest = toDigest(undefined, options.brief);
	safeRecord(ledger, {
		collective,
		body: {
			kind: "graph.revise",
			add: tasks.map((task, idx) => {
				const prev = idx > 0 ? tasks[idx - 1] : undefined;
				return {
					task,
					def: {
						title: clampText(`${options.title} (round ${idx + 1})`, 200, `round ${idx + 1}`),
						dependsOn: prev !== undefined ? [prev] : [],
						writes: [],
						brief: briefDigest,
					},
				};
			}),
			revise: [],
			cancel: [],
			rewire: [],
		},
	});

	let closed = false;
	const seatForIndex = (seatIndex: number): string => `m${Math.max(1, seatIndex + 1)}`;
	const taskForRound = (round: number): string =>
		tasks[Math.max(0, Math.min(tasks.length - 1, round - 1))] ?? tasks[0] ?? "t1";

	return {
		ledger,
		ledgerId,
		collective,
		tasks,
		isolation: options.isolation,
		seatForIndex,
		assignSeat(round, seatIndex) {
			const attempt = `r${round}a${seatIndex + 1}`;
			const id = safeRecord(ledger, {
				collective,
				task: taskForRound(round),
				body: { kind: "task.assign", member: seatForIndex(seatIndex), attempt },
			});
			return id === null ? null : attempt;
		},
		joinSeat(round, seatIndex, attempt, join) {
			return safeRecord(ledger, {
				collective,
				task: taskForRound(round),
				body: {
					kind: "member.join",
					member: seatForIndex(seatIndex),
					attempt,
					agent: clampText(join.agent, 200, "member"),
					role: clampText(join.role ?? "council", 64, "council"),
					run: clampText(join.run, 128, attempt),
					node: clampText(join.node ?? "local", 128, "local"),
					route: {
						target: clampText(join.target ?? "default", 200, "default"),
						model: clampText(join.model ?? "default", 200, "default"),
					},
					capabilities: defaultMemberCapabilities(true),
				},
			});
		},
		endSeat(round, seatIndex, attempt, end) {
			return safeRecord(ledger, {
				collective,
				task: taskForRound(round),
				body: {
					kind: "attempt.end",
					member: seatForIndex(seatIndex),
					attempt,
					...(end.run ? { run: clampText(end.run, 128, attempt) } : { noRun: end.noRun ?? "cancelled-before-spawn" }),
					outcome: end.outcome,
					...(end.settlement ? { settlement: toDigest(end.settlement, attempt) } : {}),
					...(end.evidence ? { evidence: clampText(end.evidence, 400, end.outcome) } : {}),
					...(end.preview ? { preview: clampText(end.preview, 1000, "") } : {}),
				},
			});
		},
		recordBarrier(round, presentSeats, missingSeats) {
			return safeRecord(ledger, {
				collective,
				body: {
					kind: "round.barrier",
					round,
					present: presentSeats,
					missing: missingSeats.map((m) => ({
						member: m.member,
						reason: clampText(m.reason, 200, "missing"),
					})),
				},
			});
		},
		renderBoard(isolationOverride) {
			const snap = ledger.snapshot({ role: "coord" });
			const view = snap.state.collectives.find((c) => c.id === collective);
			return view ? renderCollectiveBoard(view, isolationOverride) : null;
		},
		async close(outcome, manifestSeed) {
			if (!closed) {
				closed = true;
				safeRecord(ledger, {
					collective,
					body: {
						kind: "collective.close",
						outcome,
						manifest: toDigest(undefined, manifestSeed),
					},
				});
			}
			await closeBoardLedger(ledger, ledgerId, options.root);
		},
	};
}

export interface ReviewBoardOptions {
	ledgerId: string;
	root?: string | undefined;
	origin: string;
	cycles: number;
	isolation: ContestIsolation;
	title: string;
	brief: string;
	writes?: readonly string[] | undefined;
}

export interface ReviewBoard {
	readonly ledger: AgentLedger;
	readonly ledgerId: string;
	readonly collective: string;
	readonly task: string;
	readonly seat: string;
	assignCycle(cycle: number): string | null;
	joinBuilder(attempt: string, join: MemberJoinInput): string | null;
	endBuilder(attempt: string, end: AttemptEndInput): string | null;
	recordVerdict(input: {
		outcome: "passed" | "failed" | "exhausted";
		cycle: number;
		decision: string;
		packet: string;
	}): string | null;
	renderBoard(isolationOverride?: ContestIsolation): string | null;
	close(outcome: CloseOutcome, manifestSeed: string): Promise<void>;
}

/** Open a `serialized` / `gate` collective for `dispatch(review)`. Returns null if the store cannot open. */
export async function openReviewBoard(options: ReviewBoardOptions): Promise<ReviewBoard | null> {
	const ledgerId = normalizeLedgerId(options.ledgerId);
	const ledger = await openBoardLedger(ledgerId, options.root);
	if (ledger === null) return null;

	const collective = ledger.nextCollectiveId();
	const task = ledger.nextTaskIds(1)[0] ?? "t1";
	const seat = "m1";
	const opened = safeRecord(ledger, {
		collective,
		body: {
			kind: "collective.open",
			form: "serialized",
			audience: "all",
			carry: "none",
			failure: "halt-on-quality",
			settle: { kind: "gate", cycles: Math.max(1, options.cycles) },
			limits: { workers: 1, writers: 1 },
			origin: clampText(options.origin, 200, "review"),
			isolation: options.isolation,
		},
	});
	if (opened === null) {
		await closeBoardLedger(ledger, ledgerId, options.root);
		return null;
	}
	safeRecord(ledger, {
		collective,
		body: {
			kind: "graph.revise",
			add: [
				{
					task,
					def: {
						title: clampText(options.title, 200, "review"),
						dependsOn: [],
						writes: clampPaths(options.writes),
						brief: toDigest(undefined, options.brief),
					},
				},
			],
			revise: [],
			cancel: [],
			rewire: [],
		},
	});

	let closed = false;

	return {
		ledger,
		ledgerId,
		collective,
		task,
		seat,
		assignCycle(cycle) {
			const attempt = `a${cycle}`;
			const id = safeRecord(ledger, {
				collective,
				task,
				body: { kind: "task.assign", member: seat, attempt },
			});
			return id === null ? null : attempt;
		},
		joinBuilder(attempt, join) {
			return safeRecord(ledger, {
				collective,
				task,
				body: {
					kind: "member.join",
					member: seat,
					attempt,
					agent: clampText(join.agent, 200, "builder"),
					role: clampText(join.role ?? "builder", 64, "builder"),
					run: clampText(join.run, 128, attempt),
					node: clampText(join.node ?? "local", 128, "local"),
					route: {
						target: clampText(join.target ?? "default", 200, "default"),
						model: clampText(join.model ?? "default", 200, "default"),
					},
					capabilities: defaultMemberCapabilities(true),
				},
			});
		},
		endBuilder(attempt, end) {
			return safeRecord(ledger, {
				collective,
				task,
				body: {
					kind: "attempt.end",
					member: seat,
					attempt,
					...(end.run ? { run: clampText(end.run, 128, attempt) } : { noRun: end.noRun ?? "cancelled-before-spawn" }),
					outcome: end.outcome,
					...(end.settlement ? { settlement: toDigest(end.settlement, attempt) } : {}),
					...(end.evidence ? { evidence: clampText(end.evidence, 400, end.outcome) } : {}),
					...(end.preview ? { preview: clampText(end.preview, 1000, "") } : {}),
				},
			});
		},
		recordVerdict(input) {
			return safeRecord(ledger, {
				collective,
				task,
				body: {
					kind: "verdict",
					outcome: input.outcome,
					cycle: Math.max(1, input.cycle),
					decision: clampText(input.decision, 200, input.outcome),
					packet: toDigest(input.packet, input.decision),
				},
			});
		},
		renderBoard(isolationOverride) {
			const snap = ledger.snapshot({ role: "coord" });
			const view = snap.state.collectives.find((c) => c.id === collective);
			return view ? renderCollectiveBoard(view, isolationOverride) : null;
		},
		async close(outcome, manifestSeed) {
			if (!closed) {
				closed = true;
				safeRecord(ledger, {
					collective,
					body: {
						kind: "collective.close",
						outcome,
						manifest: toDigest(undefined, manifestSeed),
					},
				});
			}
			await closeBoardLedger(ledger, ledgerId, options.root);
		},
	};
}
