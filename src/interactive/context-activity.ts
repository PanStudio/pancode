// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import type { ContextOperationOutcome } from "../core/context-operation.js";
import { formatCount } from "../core/format-time.js";
import type { TelemetryHub } from "../core/telemetry/hub.js";
import type {
	ContextActivityKind,
	ContextActivityPayload,
	ContextActivityPhase,
} from "../core/telemetry/live-events.js";
import { CONTEXT_ACTIVITY_STATUSES, type ContextActivityStatus } from "../core/telemetry/session-vocabulary.js";
import { CONTEXT_KIND_TITLES, showsContextResult } from "./context-operation-view.js";
import { GLYPH } from "./theme/index.js";

export interface ContextActivitySnapshot {
	operation?: ContextActivityPayload["operation"];
	/** The operation's own conclusion once it has one; stage events never carry it. */
	outcome?: ContextOperationOutcome;
	/** Other operations still running behind the one this snapshot describes. */
	otherRunning?: number;
	kind: ContextActivityKind;
	phase: ContextActivityPhase;
	status: ContextActivityStatus;
	message: string;
	startedAtMs: number;
	phaseStartedAtMs?: number;
	timing?: ContextActivityPayload["timing"];
	updatedAtMs: number;
	completedAtMs: number | null;
	current: number | null;
	total: number | null;
	/** What the counts measure; absent counts items. */
	unit?: "tokens";
	detail: string | null;
	stages?: ReadonlyArray<ContextActivityPhase>;
	compaction?: ContextActivityPayload["compaction"];
}

const PHASES: ReadonlyArray<ContextActivityPhase> = ["scan", "codewiki", "generate", "pancode-md", "state", "done"];
const PHASE_LABELS: Record<ContextActivityPhase, string> = {
	scan: "scan",
	codewiki: "index",
	generate: "draft",
	"pancode-md": "handbook",
	state: "save",
	compact: "prepare",
	summarize: "summarize",
	done: "done",
};
const TERMINAL_RETENTION_MS = 6000;
/** More than a handful of concurrent context operations means a leak, not work. */
const MAX_TRACKED_RUNS = 8;

function phasesFor(activity: ContextActivitySnapshot): ReadonlyArray<ContextActivityPhase> {
	if (activity.stages?.length) return activity.stages.filter((phase) => phase !== "done");
	if (activity.kind === "compaction") return ["compact", "summarize", "state"];
	if (activity.kind === "context-clear" || activity.kind === "context-recall" || activity.kind === "context-recover")
		return ["state"];
	if (activity.kind === "context-refresh") return ["codewiki", "state"];
	return PHASES.slice(0, -1);
}

/** What a running operation is doing, longest form first, for the footer's state row: `Context init · 2/5 index`. */
export function contextActivityWords(activity: ContextActivitySnapshot): string[] {
	const stages = phasesFor(activity);
	const at = Math.min(stages.length, Math.max(0, stages.indexOf(activity.phase)) + 1);
	const title = CONTEXT_KIND_TITLES[activity.kind];
	const step = `${at}/${stages.length} ${PHASE_LABELS[activity.phase]}`;
	const counts =
		activity.unit !== "tokens" && activity.current !== null && activity.total !== null
			? `${activity.current}/${activity.total}`
			: tokenMeasure(activity);
	const others = activity.otherRunning ? `+${activity.otherRunning} more` : "";
	const join = (...parts: string[]): string => parts.filter(Boolean).join(` ${GLYPH.sep} `);
	return [join(title, step, counts, others), join(title, step), title];
}

/**
 * A summary's written size, in the footer's units, against the output cap it
 * fills toward. Without a cap it is a count and the bar stays indeterminate;
 * before the first token nothing is measurable, and the rail says so.
 */
function tokenMeasure(activity: ContextActivitySnapshot): string {
	if (activity.unit !== "tokens") return "";
	if (activity.current === null) return "no output yet";
	const written = formatCount(activity.current);
	if (activity.total !== null && activity.total > 0) {
		// Padded to the cap's own width, so the bar keeps its length as the count grows. The cap is the summary
		// request's output limit, the model's maxTokens on an uncapped route; `of 128k tokens` read as the context
		// window beside a footer showing 936k.
		const cap = formatCount(activity.total);
		return `${written.padStart(cap.length)} of ${cap} output cap`;
	}
	return `${written} ${activity.current === 1 ? "token" : "tokens"} written`;
}

/**
 * Tracks every context operation the harness reports for this session and
 * folder. Runs are keyed by operation id so a late event from an older
 * operation never overwrites a newer one.
 */
export function createContextActivityStore(
	bus: TelemetryHub,
	getSessionId?: () => string | null,
): {
	current(now?: number): ContextActivitySnapshot | null;
	active(now?: number): boolean;
	unsubscribe(): void;
} {
	// Map order is start order: `set` on an existing key keeps its position.
	const runs = new Map<string, ContextActivitySnapshot>();
	const owned = (operation: ContextActivitySnapshot["operation"]): boolean =>
		!operation ||
		(operation.cwd === process.cwd() && (getSessionId === undefined || operation.sessionId === getSessionId()));
	const snapshot = (now = Date.now()): ContextActivitySnapshot | null => {
		// A settled run whose transcript card shows is said once, by the card: a
		// 9 ms `/context reset` read as a box, a check line, a bar and a finish line.
		for (const [key, run] of runs) {
			if (
				!owned(run.operation) ||
				(run.completedAtMs !== null &&
					((run.operation !== undefined && showsContextResult(run.operation)) ||
						now - run.completedAtMs > TERMINAL_RETENTION_MS))
			)
				runs.delete(key);
		}
		const running = [...runs.values()].filter((run) => run.completedAtMs === null);
		const chosen =
			running[0] ??
			[...runs.values()].reduce<ContextActivitySnapshot | null>(
				(latest, run) => (latest === null || (run.completedAtMs ?? 0) >= (latest.completedAtMs ?? 0) ? run : latest),
				null,
			);
		if (!chosen) return null;
		return { ...chosen, ...(running.length > 1 && chosen === running[0] ? { otherRunning: running.length - 1 } : {}) };
	};
	const unsubscribe = bus.subscribe("context.activity_changed", (raw: ContextActivityPayload) => {
		if (
			!raw ||
			!Object.hasOwn(CONTEXT_KIND_TITLES, raw.kind) ||
			!Object.hasOwn(PHASE_LABELS, raw.phase) ||
			!(CONTEXT_ACTIVITY_STATUSES as ReadonlyArray<string>).includes(raw.status) ||
			typeof raw.message !== "string" ||
			!Number.isFinite(raw.at)
		)
			return;
		if (!raw.operation || !owned(raw.operation)) return;
		const key = raw.operation.id;
		const previous = runs.get(key);
		const stages = Array.isArray(raw.stages)
			? [...new Set(raw.stages.filter((phase) => Object.hasOwn(PHASE_LABELS, phase) && phase !== "done"))]
			: undefined;
		const outcome = raw.operation.outcome;
		const terminal =
			outcome !== undefined || (raw.phase === "done" && raw.status === "completed") || raw.status === "failed";
		const next: ContextActivitySnapshot = {
			operation: raw.operation,
			...(outcome ? { outcome } : {}),
			kind: raw.kind,
			phase: raw.phase,
			status: raw.status,
			message: raw.message,
			startedAtMs: previous ? previous.startedAtMs : raw.at,
			phaseStartedAtMs:
				!previous || previous.phase !== raw.phase ? raw.at : (previous.phaseStartedAtMs ?? previous.startedAtMs),
			updatedAtMs: raw.at,
			completedAtMs: terminal ? raw.at : null,
			current: typeof raw.current === "number" && Number.isFinite(raw.current) ? raw.current : null,
			total: typeof raw.total === "number" && Number.isFinite(raw.total) ? raw.total : null,
			...(raw.unit === "tokens" ? { unit: "tokens" as const } : {}),
			detail: typeof raw.detail === "string" && raw.detail.length > 0 ? raw.detail : null,
			...(raw.compaction !== undefined
				? { compaction: raw.compaction }
				: previous?.compaction !== undefined
					? { compaction: previous.compaction }
					: {}),
			...(raw.timing &&
			Number.isFinite(raw.timing.startedAtMs) &&
			Number.isFinite(raw.timing.timeoutMs) &&
			typeof raw.timing.runId === "string"
				? { timing: { ...raw.timing } }
				: {}),
			...(stages?.length ? { stages } : previous?.stages ? { stages: previous.stages } : {}),
		};
		runs.set(key, next);
		while (runs.size > MAX_TRACKED_RUNS) {
			const oldest = runs.keys().next().value;
			if (oldest === undefined) break;
			runs.delete(oldest);
		}
	});
	// A switched session or branch owns none of these runs.
	const clears = (["session.parked", "session.reattached", "session.turn_switched"] as const).map((channel) =>
		bus.subscribe(channel, () => runs.clear()),
	);
	return {
		current: snapshot,
		active: (now = Date.now()) => snapshot(now) !== null,
		unsubscribe: () => {
			unsubscribe();
			for (const clear of clears) clear();
		},
	};
}
