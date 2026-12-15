// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { clockLocal, formatElapsed, stampLocal } from "../core/format-time.js";
import {
	describeTaskMemoryActivity,
	eligibleMemoryRecords,
	type ForgetOutcome,
	formatTaskMemorySpend,
	isMemoryRecordExpired,
	isUndoableDecision,
	latestOperatorUndoable,
	type MemoryAgentIdentity,
	type MemoryDecision,
	type MemoryPromptSelection,
	type MemoryProposalResult,
	type MemoryRecord,
	type MemoryRepositoryIdentity,
	type MemoryRuntimeIdentity,
	type RecallUseEntry,
	type TaskMemoryActivityEvent,
	type TaskMemoryEntry,
	type TaskMemoryOperatorStatus,
	type TaskMemoryTelemetryDecision,
	undoneDecisionIds,
} from "../domains/memory/index.js";
import type { Component, OverlayHandle, TUI } from "../engine/tui.js";
import {
	FORGOTTEN_DECISION_OPS,
	memoryBankEntries,
	memoryDecisionDetail,
	memoryDeliveryWithheld,
	memoryLessonDetail,
	memoryProposalSummary,
	memoryReach,
	memoryReviewState,
	memoryTaskDetail,
	memoryViewSignature,
} from "./memory-view-model.js";
import { type GrowableBody, showPancodeOverlayFrame } from "./overlay-frame.js";
import { confirmOnceRail } from "./overlays/confirm-once.js";
import { ListOverlayView } from "./overlays/list-overlay.js";
import type { ListOverlayItem } from "./overlays/list-overlay-model.js";
import { chipRow, dotSep, fitUnits, GLYPH, pancodeTheme, rule, statusChip } from "./theme/index.js";
import { skinEpoch } from "./theme/tokens.js";

const REFRESH_MS = 1_000;
const EMPTY_RECALL_USE: Readonly<Record<string, RecallUseEntry>> = Object.freeze({});
const EMPTY_DECISIONS: ReadonlyArray<MemoryDecision> = Object.freeze([]);

function firstLine(content: string): string {
	return content.replace(/\s+/gu, " ").trim();
}

/** Whether `status` carries a retained-spend source, checked without invoking a lazy `spend` getter. */
function hasSpendSource(status: TaskMemoryOperatorStatus): boolean {
	const descriptor = Object.getOwnPropertyDescriptor(status, "spend");
	if (descriptor === undefined) return "spend" in status;
	if (typeof descriptor.get === "function") return true;
	return descriptor.value !== null && descriptor.value !== undefined;
}

function lessonItems(
	records: ReadonlyArray<MemoryRecord>,
	eligible: ReadonlySet<string>,
	group: string,
	selection: MemoryPromptSelection | null,
	memoryOn: boolean,
	recallUse: Readonly<Record<string, RecallUseEntry>>,
	deliveryRefusal: (record: MemoryRecord) => string | null,
): ListOverlayItem[] {
	const theme = pancodeTheme();
	return records.map((record) => {
		const reach = memoryReach(record, eligible.has(record.id));
		const refusal = reach === "prompt" ? deliveryRefusal(record) : null;
		const withheld = reach === "prompt" && memoryDeliveryWithheld(record, selection, refusal) !== null;
		const proposal = memoryProposalSummary(record);
		return {
			id: `lesson:${record.id}`,
			label: firstLine(record.lesson),
			// Scope and reach are two chips joined by the shared separator, so a
			// narrow row drops the reach whole instead of cutting it.
			meta: theme.fg(
				"annotation",
				reach !== "none"
					? [
							record.scope === "repo" ? "this repo" : record.scope,
							!memoryOn ? "off" : withheld ? "withheld" : reach === "prompt" ? "prompt" : "recall only",
						]
							.map((part) => theme.fg("annotation", part))
							.join(dotSep(theme))
					: proposal !== null
						? proposal
						: isMemoryRecordExpired(record)
							? "expired"
							: record.regressions?.length
								? "contradicted"
								: !record.approved
									? "pending"
									: record.scope === "agent"
										? "workers"
										: "excluded",
			),
			group,
			detail: () =>
				memoryLessonDetail(record, eligible.has(record.id), selection, memoryOn, {
					recall: recallUse[record.id],
					refusal,
				}),
		};
	});
}

function forgottenItems(decisions: ReadonlyArray<MemoryDecision>): ListOverlayItem[] {
	const theme = pancodeTheme();
	const undone = undoneDecisionIds(decisions);
	return [...decisions]
		.reverse()
		.filter((decision) => FORGOTTEN_DECISION_OPS.has(decision.op))
		.map((decision) => {
			const firstBefore = decision.items.find((item) => item.before !== undefined)?.before;
			const label =
				firstBefore !== undefined && decision.items.length === 1
					? firstLine(firstBefore.lesson)
					: `${decision.op} ${decision.items.length} record${decision.items.length === 1 ? "" : "s"} (${decision.items.map((item) => item.id).join(", ")})`;
			const status = decision.purged
				? "purged"
				: undone.has(decision.id)
					? "restored"
					: isUndoableDecision(decision, undone)
						? "undoable"
						: "tombstone";
			return {
				id: `decision:${decision.id}`,
				label,
				meta: [decision.op, rowClock(decision.at), status].map((part) => theme.fg("annotation", part)).join(dotSep(theme)),
				group: "Decisions journal",
				detail: () => memoryDecisionDetail(decision, undone.has(decision.id)),
			};
		});
}

function bankItems(entries: ReadonlyArray<TaskMemoryEntry>): ListOverlayItem[] {
	const theme = pancodeTheme();
	return entries.map((entry) => ({
		id: `bank:${entry.id}`,
		label: firstLine(entry.content),
		meta: theme.fg("annotation", entry.kind === "status" ? `private ${GLYPH.sep} session only` : "session only"),
		group:
			entry.kind === "status"
				? "Private status"
				: entry.kind === "procedural"
					? "Attempts and outcomes"
					: "Task knowledge",
		detail: () => memoryTaskDetail(entry),
	}));
}

/**
 * The row clock, in the timezone the operator's own clock is in.
 *
 * `event.at` is an ISO-8601 UTC instant, so slicing `HH:MM:SS` out of it
 * printed a UTC clock with no marker saying so: a step captured at 06:18 CDT
 * rendered as 11:18 and read as five hours stale. The detail pane keeps the
 * ISO string, so converting here is what makes the two surfaces agree.
 */
function rowClock(at: string): string {
	return Number.isFinite(Date.parse(at)) ? clockLocal(at) : at;
}

function activityItems(events: ReadonlyArray<TaskMemoryActivityEvent>, group: string): ListOverlayItem[] {
	const theme = pancodeTheme();
	return events.map((event, index) => ({
		id: `step:${index}:${event.at}`,
		label: `${theme.fg("annotation", rowClock(event.at))} ${theme.fg(
			decisionToken(event.decision),
			describeTaskMemoryActivity(event),
		)}`,
		meta: theme.fg("annotation", `${event.tier} ${formatElapsed(event.latencyMs)}`),
		group,
		detail: () => [
			`# ${stampLocal(event.at)}`,
			`**Decision:** ${event.decision} (${event.reason})`,
			`**Triggers:** ${event.triggerReasons.join(", ")}`,
			`**Tier:** ${event.tier}`,
			`**Latency:** ${formatElapsed(event.latencyMs)}`,
			`**Bank writes:** ${event.bankWrites}`,
			`**Cited entries:** ${event.citedEntries}`,
			...(event.resumeAt === undefined ? [] : [`**Resumes:** ${stampLocal(event.resumeAt)}`]),
		],
	}));
}

function decisionToken(decision: TaskMemoryTelemetryDecision): "success" | "warning" | "annotation" {
	if (decision === "injected") return "success";
	return decision === "silent" ? "annotation" : "warning";
}

type MemoryReviewAction = "approve" | "reject";

interface MemoryOverlayActions {
	activeRepository?: () => MemoryRepositoryIdentity | null;
	activeRuntime?: () => MemoryRuntimeIdentity | null;
	activeAgent?: () => MemoryAgentIdentity | null;
	/** Per-record recall and use, from the recall ledger the observer writes as each turn settles. */
	recallUse?: () => Readonly<Record<string, RecallUseEntry>>;
	/** Journaled memory decisions, for the Forgotten view and undo. */
	getDecisions?: () => ReadonlyArray<MemoryDecision>;
	/** Why this checkout's delivery check withholds a lesson from the prompt and reminders, or null when it passes. */
	deliveryRefusal?: (record: MemoryRecord) => string | null;
	onPromote?: (entry: TaskMemoryEntry, scope: "repo" | "global") => Promise<MemoryProposalResult>;
	onReview?: (record: MemoryRecord, action: MemoryReviewAction) => Promise<MemoryRecord>;
	onForget?: (record: MemoryRecord) => Promise<ForgetOutcome>;
	onUndo?: (decisionId?: string) => Promise<ForgetOutcome>;
	getTerminalRows?: () => number;
}

interface OpenMemoryOverlayOptions extends MemoryOverlayActions {
	onClose?: () => void;
}

/** Master-detail memory view: status header, grouped list, scrollable detail pane. */
class MemoryOverlayView implements Component, GrowableBody {
	private readonly list: ListOverlayView;
	private signature: string | null = null;
	private renderMemo: { width: number; status: string; listLines: string[]; lines: string[] } | null = null;
	private pendingGlobalEntryId: string | null = null;
	/** The record a first `x` asked about; a second `x` on it rejects, any other key keeps it. */
	private armedReject: string | null = null;
	private promotionMessage: { token: "activity" | "warning" | "success" | "error"; text: string } | null = null;
	private promotionInFlight = false;
	private rows: Record<string, ListOverlayItem[]> = {
		lessons: [],
		task: [],
		review: [],
		forgotten: [],
		diagnostics: [],
	};
	private currentRepository: MemoryRepositoryIdentity | null = null;
	private recallUseMemo: { ref: Readonly<Record<string, RecallUseEntry>>; key: string } | null = null;

	get hasPendingInput(): boolean {
		return this.armedReject !== null || this.pendingGlobalEntryId !== null;
	}

	constructor(
		private readonly getStatus: () => TaskMemoryOperatorStatus,
		private readonly getRecords: () => ReadonlyArray<MemoryRecord>,
		onClose: () => void,
		onChange: () => void,
		private readonly handlers: MemoryOverlayActions = {},
	) {
		const actions: Record<string, (item: ListOverlayItem) => void> = {};
		const globalActions: Record<string, () => void> = {};
		if (handlers.onPromote) {
			actions.p = (item) => this.promote(item, "repo", onChange);
			actions.g = (item) => this.promote(item, "global", onChange);
		}
		if (handlers.onReview) {
			actions.a = (item) => this.review(item, "approve", onChange);
			actions.x = (item) => {
				const record = this.selectedRecord(item);
				if (record === null) return;
				if (this.armedReject !== record.id) {
					this.armedReject = record.id;
					onChange();
					return;
				}
				this.armedReject = null;
				this.review(item, "reject", onChange);
			};
		}
		if (handlers.onForget) {
			actions.f = (item) => this.forget(item, onChange);
		}
		if (handlers.onUndo) {
			actions.r = (item) => this.restoreDecision(item, onChange);
			// Global so `u` still undoes the last decision even when the active tab just became empty.
			globalActions.u = () => this.undo(onChange);
		}
		const hasAnyAction = Object.keys(actions).length > 0 || Object.keys(globalActions).length > 0;
		this.list = new ListOverlayView(
			{
				title: "Memory",
				items: [],
				filterable: true,
				explicitSearch: true,
				layout: "split",
				tabs: [
					{ id: "lessons", label: "Lessons", items: () => this.rows.lessons ?? [] },
					{ id: "task", label: "This task", items: () => this.rows.task ?? [] },
					{ id: "review", label: "Review", items: () => this.rows.review ?? [] },
					{ id: "forgotten", label: "Forgotten", items: () => this.rows.forgotten ?? [] },
					{ id: "diagnostics", label: "Diagnostics", items: () => this.rows.diagnostics ?? [] },
				],
				emptyMessage: () => this.emptyMessage(),
				...(hasAnyAction ? { hints: (item) => this.hintsFor(item) } : {}),
				...(Object.keys(actions).length > 0 ? { actions } : {}),
				...(Object.keys(globalActions).length > 0 ? { globalActions } : {}),
				onClose,
			},
			onChange,
		);
	}

	getHint(innerWidth?: number): string {
		this.sync();
		return this.list.getHint(innerWidth);
	}

	/** The dock's rows, less the status line, the optional promotion line and the rule this view draws above the list. */
	setBodyRows(rows: number): void {
		this.list.setBodyRows(Math.max(1, rows - 2 - (this.promotionMessage === null ? 0 : 1)));
	}

	setRailRoom(cells: number): void {
		this.list.setRailRoom(cells);
	}

	/** Keep 96x39 compact inside `dockBodyRows`; expand detail on tall terminals (96x79) via `dockGrowthRows`. */
	wantsGrowth(): boolean {
		return (this.handlers.getTerminalRows?.() ?? 24) >= 48;
	}

	render(width: number): string[] {
		const status = this.sync();
		const theme = pancodeTheme();
		// Without a repository identity only lessons kept for every project apply, and the header says so.
		const scope = this.currentRepository
			? "lessons for this project"
			: "no project folder here, so only lessons kept for every project apply";
		// The facts an operator checks before reading a lesson: where it applies,
		// whether the background step runs, what it holds and what it is doing.
		const working = status.stepInFlight ? "step running" : (status.guardian ?? null);
		const statusLine = chipRow(
			theme,
			[
				theme.fg("annotation", scope),
				statusChip(theme, status.enabled ? "ok" : "cancelled", `background ${status.enabled ? "on" : "off"}`),
				theme.fg("counter", `${status.size} ${status.size === 1 ? "entry" : "entries"}`),
				working === null || working === "off" || working === "idle"
					? null
					: theme.fg(working === "reviewing" || working === "step running" ? "activity" : "warning", working),
			],
			width,
		);
		const promotionLine =
			this.promotionMessage === null
				? null
				: fitUnits(pancodeTheme(), "", [pancodeTheme().fg(this.promotionMessage.token, this.promotionMessage.text)], width);
		const statusKey = [statusLine, promotionLine].filter((line) => line !== null).join("\n");
		const listLines = this.list.render(width);
		const memo = this.renderMemo;
		if (memo && memo.width === width && memo.status === statusKey && memo.listLines === listLines) return memo.lines;
		const lines = [
			statusLine,
			...(promotionLine === null ? [] : [promotionLine]),
			rule(pancodeTheme(), width),
			...listLines,
		];
		this.renderMemo = { width, status: statusKey, listLines, lines };
		return lines;
	}

	handleInput(data: string): void {
		// A key that lands between the refresh and the repaint must act on the rows
		// the operator is looking at, so the sync happens before the routing.
		this.sync();
		if (data !== "x") this.armedReject = null;
		this.list.handleInput(data);
	}

	invalidate(): void {
		this.renderMemo = null;
		this.list.invalidate();
	}

	private emptyMessage(): string {
		switch (this.list.activeTab()?.id) {
			case "task":
				return "Nothing recorded for the current task yet. PanCode keeps task notes here as it works; they stay in this session.";
			case "review":
				return "Nothing waits for review. Lessons and distillations PanCode proposes, and ones it set aside, appear here.";
			case "forgotten":
				return "No forgotten or retired memory decisions recorded yet.";
			case "diagnostics":
				return "No memory diagnostics captured.";
			default:
				return this.getStatus().enabled
					? "No saved lessons apply here yet. PanCode proposes lessons from what worked or failed in earlier tasks, and they wait under Review until they are approved or kept. Opening this view changes nothing."
					: "Background memory is off, so PanCode saves no lessons. /settings, Context and memory, turns it on.";
		}
	}

	private sync(): TaskMemoryOperatorStatus {
		const status = this.getStatus();
		const records = this.getRecords();
		const decisions = this.handlers.getDecisions?.() ?? EMPTY_DECISIONS;
		const activeRepository = this.handlers.activeRepository?.() ?? null;
		const activeRuntime = this.handlers.activeRuntime?.() ?? null;
		const activeAgent = this.handlers.activeAgent?.() ?? null;
		// The same gates memory_recall applies; the prompt narrows them to its own scopes.
		const eligibility = { activeRepository, activeRuntime, activeAgent };
		const recallUse = this.handlers.recallUse?.() ?? EMPTY_RECALL_USE;
		let recallKey: string;
		if (this.recallUseMemo?.ref === recallUse) {
			recallKey = this.recallUseMemo.key;
		} else {
			recallKey = recallUse === EMPTY_RECALL_USE ? "{}" : JSON.stringify(recallUse);
			this.recallUseMemo = { ref: recallUse, key: recallKey };
		}
		const refusal = this.handlers.deliveryRefusal ?? (() => null);
		const signature = `${skinEpoch()}|${memoryViewSignature(status, records, eligibility, decisions)}|${recallKey}`;
		if (signature !== this.signature) {
			this.signature = signature;
			this.currentRepository = activeRepository;
			const eligible = eligibleMemoryRecords(records, eligibility);
			const ids = new Set(eligible.map((record) => record.id));
			const review = records.filter((record) => !ids.has(record.id));
			this.rows = {
				lessons: lessonItems(
					eligible,
					ids,
					"Reusable lessons",
					status.promptSelection ?? null,
					status.enabled,
					recallUse,
					refusal,
				),
				task: bankItems(memoryBankEntries(status.bank)),
				review: lessonItems(
					review,
					ids,
					"Candidates and excluded lessons",
					status.promptSelection ?? null,
					status.enabled,
					recallUse,
					refusal,
				),
				forgotten: forgottenItems(decisions),
				diagnostics: this.diagnosticItems(status),
			};
			this.list.refreshTabs();
		}
		return status;
	}

	private diagnosticItems(status: TaskMemoryOperatorStatus): ListOverlayItem[] {
		const row = (id: string, label: string, detail: string[] | (() => string[])): ListOverlayItem => ({
			id: `diagnostic:${id}`,
			label,
			group: "Background operation",
			detail: typeof detail === "function" ? detail : () => detail,
		});
		const observations = status.observations;
		const retention = status.retention;
		let cachedSpend: TaskMemoryOperatorStatus["spend"];
		let spendLoaded = false;
		const readSpend = (): TaskMemoryOperatorStatus["spend"] => {
			if (!spendLoaded) {
				cachedSpend = status.spend;
				spendLoaded = true;
			}
			return cachedSpend;
		};
		return [
			row(
				"route",
				`Background memory ${status.enabled ? "on" : "off"} ${GLYPH.sep} ${status.stepInFlight ? "step running" : (status.guardian ?? "idle")}`,
				[
					"## Background memory",
					`Enabled: ${status.enabled ? "yes" : "no"}`,
					`Tier: ${status.tier}`,
					`Guardian: ${status.guardian ?? "not recorded"}`,
					`Last decision: ${status.lastDecision ?? "none"}`,
					...(status.route
						? [
								`Route: ${status.route.connection ?? "unset"}/${status.route.model ?? "unset"}`,
								`Route source: ${status.route.source}`,
							]
						: []),
					...(status.lastSkip
						? [`Skipped: ${status.lastSkip.reason}`, `Resumes: ${status.lastSkip.resumeAt ?? "on a later wake"}`]
						: []),
					"",
					"This view inspects existing behavior. It does not activate memory or certify that a reminder affected a task.",
				],
			),
			...(retention
				? [
						row(
							"retention",
							`Saving lessons: ${retention.phase}${retention.reason ? ` ${GLYPH.sep} ${retention.reason}` : ""}`,
							[
								"## Lesson retention",
								`Phase: ${retention.phase}`,
								`Reason: ${retention.reason ?? "none"}`,
								`Extracted candidates: ${retention.extracted}`,
								`Retained entries: ${retention.retained.length}`,
								`Extraction attempts: ${retention.attempts}`,
								...retention.retained.map((record) => `- [${record.id}] ${record.text}`),
							],
						),
					]
				: []),
			...(observations
				? [
						row(
							"observations",
							`Notes for compaction: ${observations.enabled ? "on" : "off"}${observations.lastReason ? ` ${GLYPH.sep} ${observations.lastReason}` : ""}`,
							[
								"## Continuity preparation",
								"Deterministic observations help the existing compactor. They are separate from reusable lessons.",
								`Offered batches: ${observations.offered}`,
								`Consumed batches: ${observations.consumed}`,
								`Source tokens: ${observations.sourceTokens}`,
								`Note tokens: ${observations.noteTokens}`,
								`Last reason: ${observations.lastReason ?? "none"}`,
								`Last committed checkpoint: ${observations.lastCommit ?? "none"}`,
							],
						),
					]
				: []),
			...(hasSpendSource(status)
				? [
						row("spend", "Memory model use: retained telemetry", () => {
							const spend = readSpend();
							return [
								"## Retained telemetry",
								spend ? formatTaskMemorySpend(spend) : "Memory model use: none yet",
								"Reminder counts measure recorded delivery, not causal usefulness.",
							];
						}),
					]
				: []),
			...activityItems(status.activity, "Recent memory steps"),
		];
	}

	/** Only the keys the selected row answers to, so a lesson row never advertises promotion. */
	private hintsFor(item: ListOverlayItem | undefined): ReadonlyArray<{ key: string; verb: string }> {
		const canUndoLast =
			this.handlers.onUndo !== undefined &&
			latestOperatorUndoable(this.handlers.getDecisions?.() ?? EMPTY_DECISIONS) !== null;
		const undoHint = canUndoLast ? [{ key: "u", verb: "undo" }] : [];
		if (item === undefined) return undoHint;
		const decision = this.selectedDecision(item);
		if (decision !== null) {
			const undone = undoneDecisionIds(this.handlers.getDecisions?.() ?? EMPTY_DECISIONS);
			return this.handlers.onUndo && isUndoableDecision(decision, undone)
				? [{ key: "r", verb: "restore" }, ...undoHint]
				: undoHint;
		}
		if (this.selectedBankEntry(item) !== null && this.handlers.onPromote) {
			return [{ key: "p", verb: "propose repo" }, { key: "g", verb: "propose global" }, ...undoHint];
		}
		const record = this.selectedRecord(item);
		if (record === null) return undoHint;
		if (this.armedReject === record.id) return confirmOnceRail("x", "reject", record.id);
		const state = memoryReviewState(record);
		const isProposal = memoryProposalSummary(record) !== null;
		return [
			...(this.handlers.onReview && state !== "approved"
				? [
						{ key: "a", verb: isProposal ? "apply" : "approve" },
						{ key: "x", verb: "reject" },
					]
				: []),
			...(this.handlers.onForget ? [{ key: "f", verb: "forget" }] : []),
			...undoHint,
		];
	}

	private review(item: ListOverlayItem, action: MemoryReviewAction, onChange: () => void): void {
		const onReview = this.handlers.onReview;
		if (onReview === undefined || this.promotionInFlight) return;
		this.pendingGlobalEntryId = null;
		const record = this.selectedRecord(item);
		const state = record === null ? null : memoryReviewState(record);
		if (record === null || (action === "approve" && state === "approved")) {
			this.promotionMessage = {
				token: "warning",
				text: record === null ? "select a durable memory record" : `${record.id} is already approved`,
			};
			this.invalidate();
			onChange();
			return;
		}
		const isProposal = memoryProposalSummary(record) !== null;
		this.runMemoryAction(
			() => `${action === "approve" ? (isProposal ? "applying" : "approving") : "rejecting"} ${record.id}`,
			action,
			() => onReview(record, action),
			() => ({
				token: "success",
				text:
					action === "approve"
						? `${isProposal ? "applied" : "approved"} ${record.id}`
						: `rejected ${record.id} ${GLYPH.sep} press u to undo`,
			}),
			onChange,
		);
	}

	private forget(item: ListOverlayItem, onChange: () => void): void {
		const onForget = this.handlers.onForget;
		if (onForget === undefined || this.promotionInFlight) return;
		this.pendingGlobalEntryId = null;
		this.armedReject = null;
		const record = this.selectedRecord(item);
		if (record === null) {
			this.promotionMessage = { token: "warning", text: "select a durable memory record to forget" };
			this.invalidate();
			onChange();
			return;
		}
		this.runMemoryAction(
			() => `forgetting ${record.id}`,
			"forget",
			() => onForget(record),
			(outcome) => {
				if (outcome.dropped.length === 0) {
					const why = outcome.refused.map((refusal) => `${refusal.id}: ${refusal.why}`).join("; ");
					return { token: "warning", text: why ? `forget refused: ${why}` : `${record.id} was not found` };
				}
				return {
					token: "success",
					text: outcome.decisionId ? `forgot ${record.id} ${GLYPH.sep} press u to undo` : `forgot ${record.id}`,
				};
			},
			onChange,
		);
	}

	private restoreDecision(item: ListOverlayItem, onChange: () => void): void {
		const decision = this.selectedDecision(item);
		if (decision === null) return;
		this.undo(onChange, decision.id);
	}

	private undo(onChange: () => void, targetId?: string): void {
		const onUndo = this.handlers.onUndo;
		if (onUndo === undefined || this.promotionInFlight) return;
		this.pendingGlobalEntryId = null;
		this.armedReject = null;
		this.runMemoryAction(
			() => (targetId ? `restoring ${targetId}` : "undoing last memory decision"),
			"undo",
			() => onUndo(targetId),
			(outcome) => {
				const count = (outcome.restored?.length ?? 0) + (outcome.updated?.length ?? 0);
				if (count === 0) {
					const why = outcome.refused.map((refusal) => `${refusal.id}: ${refusal.why}`).join("; ");
					return { token: "warning", text: why ? `undo refused: ${why}` : "nothing to undo" };
				}
				return { token: "success", text: `restored ${count} record${count === 1 ? "" : "s"}` };
			},
			onChange,
		);
	}

	private selectedDecision(item: ListOverlayItem | undefined): MemoryDecision | null {
		if (item === undefined || !item.id.startsWith("decision:")) return null;
		const decisionId = item.id.slice("decision:".length);
		return (this.handlers.getDecisions?.() ?? EMPTY_DECISIONS).find((decision) => decision.id === decisionId) ?? null;
	}

	private selectedRecord(item: ListOverlayItem): MemoryRecord | null {
		if (!item.id.startsWith("lesson:")) return null;
		const recordId = item.id.slice("lesson:".length);
		return this.getRecords().find((record) => record.id === recordId) ?? null;
	}

	private promote(item: ListOverlayItem, scope: "repo" | "global", onChange: () => void): void {
		const onPromote = this.handlers.onPromote;
		if (onPromote === undefined || this.promotionInFlight) return;
		const entry = this.selectedBankEntry(item);
		if (entry === null) {
			this.pendingGlobalEntryId = null;
			this.promotionMessage = { token: "warning", text: "select a knowledge or procedural task-bank entry" };
			this.invalidate();
			onChange();
			return;
		}
		if (scope === "global" && this.pendingGlobalEntryId !== entry.id) {
			this.pendingGlobalEntryId = entry.id;
			this.promotionMessage = {
				token: "warning",
				text: `global scope broadens applicability for ${entry.id}; press g again to acknowledge`,
			};
			this.invalidate();
			onChange();
			return;
		}
		this.pendingGlobalEntryId = null;
		this.runMemoryAction(
			() => `proposing ${entry.id} with ${scope} scope`,
			"promotion",
			() => onPromote(entry, scope),
			(result) => {
				const approval = this.handlers.onReview
					? "review it in the Review tab, then press a to approve"
					: `review, then run pancode memory approve ${result.record.id}`;
				return {
					token: "success",
					text: `${result.created ? "proposed" : "found existing"} ${result.record.id}; ${approval}`,
				};
			},
			onChange,
		);
	}

	private runMemoryAction<T>(
		activityText: () => string,
		failureLabel: string,
		run: () => Promise<T>,
		resultMessage: (result: T) => { token: "success" | "warning"; text: string },
		onChange: () => void,
	): void {
		this.promotionInFlight = true;
		this.promotionMessage = { token: "activity", text: activityText() };
		this.invalidate();
		onChange();
		void run()
			.then((result) => {
				this.promotionMessage = resultMessage(result);
			})
			.catch((error: unknown) => {
				this.promotionMessage = {
					token: "error",
					text: `${failureLabel} failed: ${error instanceof Error ? error.message : String(error)}`,
				};
			})
			.finally(() => {
				this.promotionInFlight = false;
				this.invalidate();
				onChange();
			});
	}

	private selectedBankEntry(item: ListOverlayItem): TaskMemoryEntry | null {
		if (!item.id.startsWith("bank:")) return null;
		const entryId = item.id.slice("bank:".length);
		const entry = memoryBankEntries(this.getStatus().bank).find((candidate) => candidate.id === entryId);
		if (entry === undefined || entry.kind === "status") return null;
		return entry;
	}
}

/** Mount durable lessons and the live task bank with promotion and review actions. */
export function openMemoryOverlay(
	tui: TUI,
	getStatus: () => TaskMemoryOperatorStatus,
	getRecords: () => ReadonlyArray<MemoryRecord>,
	options: OpenMemoryOverlayOptions = {},
): OverlayHandle {
	const view = new MemoryOverlayView(
		getStatus,
		getRecords,
		() => options.onClose?.(),
		() => tui.requestRender(),
		{
			...(options.activeRepository ? { activeRepository: options.activeRepository } : {}),
			...(options.activeRuntime ? { activeRuntime: options.activeRuntime } : {}),
			...(options.activeAgent ? { activeAgent: options.activeAgent } : {}),
			...(options.onPromote ? { onPromote: options.onPromote } : {}),
			...(options.onReview ? { onReview: options.onReview } : {}),
			...(options.onForget ? { onForget: options.onForget } : {}),
			...(options.onUndo ? { onUndo: options.onUndo } : {}),
			...(options.getDecisions ? { getDecisions: options.getDecisions } : {}),
			...(options.recallUse ? { recallUse: options.recallUse } : {}),
			...(options.deliveryRefusal ? { deliveryRefusal: options.deliveryRefusal } : {}),
			getTerminalRows: () => tui.terminal?.rows ?? 24,
		},
	);
	const handle = showPancodeOverlayFrame(tui, view, {
		markerId: "memory",
		size: "half",
		title: () => `Memory ${GLYPH.sep} inspection`,
		footerHint: (innerWidth) => view.getHint(innerWidth),
	});
	const timer = setInterval(() => tui.requestRender(), REFRESH_MS);
	timer.unref?.();
	return {
		...handle,
		hide(): void {
			clearInterval(timer);
			handle.hide();
		},
	};
}
