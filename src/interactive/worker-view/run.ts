// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
/**
 * Bounded read-only PanTerm worker view runner (#69).
 *
 * Strictly read-only: reads durable ledger, feed, telemetry and trust records;
 * performs zero cross-process writes, zero control-file mutations, zero synthetic keys.
 */

import { readSettings } from "../../core/config.js";
import { GLYPH } from "../../core/glyphs.js";
import type { RunTelemetryV1 } from "../../core/telemetry/dto.js";
import { renderUsdSum } from "../../core/telemetry/render.js";
import {
	buildWorkerViewState,
	findPositiveRetry,
	type WorkerGateSummary,
	type WorkerSummaryFacts,
	type WorkerTransitionSegment,
	type WorkerViewState,
	type WorkerViewSurfaceState,
} from "../../core/views/worker-view-model.js";
import { pancodeStateDir } from "../../core/xdg.js";
import { compromisedSuccess } from "../../domains/dispatch/gate-verdict.js";
import { dispatchOwnership } from "../../domains/dispatch/ownership.js";
import { feedNeedsInput, RUN_FEED_READ_TAIL_BYTES, readRunFeed, runFeedPath } from "../../domains/dispatch/run-feed.js";
import { callReportedModelLabel, responseModelIdWords } from "../../domains/dispatch/run-upstream.js";
import { type LedgerSnapshot, openRunRegistry, readLedgerSnapshot } from "../../domains/dispatch/state.js";
import type { RunEnvelope } from "../../domains/dispatch/types.js";
import { readRunGateIndex, readRunTrust } from "../../domains/evidence/run-trust.js";
import { formatTrustSummaryLine } from "../../domains/evidence/trust-projection.js";
import { readRunRecord, routeSettledLabel, type SettledRunRecord } from "../../domains/telemetry/index.js";
import { runAggregateModel } from "../../domains/telemetry/read-model-cost.js";
import { runCallsReport } from "../../domains/telemetry/read-model-reports.js";
import { runTelemetry } from "../../domains/telemetry/read-model-runs.js";
import { loadRunCallsTelemetrySource } from "../../domains/telemetry/telemetry-source.js";
import { matchesKey, TuiAltScreen } from "../../engine/tui.js";
import { PassiveProcessTerminal } from "../../engine/tui-primitives.js";
import {
	focusPantermTab,
	isPantermControlAvailable,
	listPantermWindow,
	PANTERM_PANE_ENV,
	PANTERM_TAB_ENV,
} from "../../lib/panterm/control.js";
import { createTabMarkPump, type TabMarkPump } from "../../lib/panterm/tab-mark-pump.js";
import { pantermTabTitle } from "../../lib/panterm/thread-tabs.js";
import { followViewOwner, type ViewOwner } from "../../lib/panterm/view-owner.js";
import { renderMissingRunView, renderWorkerBody, renderWorkerFooter, renderWorkerHeader } from "./transcript.js";

const LIVE_POLL_MS = 250;
const POST_TERMINAL_POLL_MS = 2_000;
const POST_TERMINAL_MAX_MS = 30_000;
const LEDGER_LAG_ATTEMPTS = 20;
const LEDGER_LAG_DELAY_MS = 100;
const LANE_AUTO_CLOSE_GRACE_MS = 5_000;
const TRANSIENT_NOTE_MS = 4_000;
const DEFAULT_ROWS = 24;

const CTRL_C = String.fromCharCode(3);
const ESC = String.fromCharCode(27);
const BEL = String.fromCharCode(7);

export interface WorkerViewArgs {
	readonly runId: string;
	readonly all: boolean;
	readonly pantermLane: boolean;
	readonly closeAfterRun: boolean;
	readonly parentTabId: string | null;
	readonly owner: ViewOwner | undefined;
}

interface LaneMode {
	readonly selfId: string;
	readonly parentTabId: string | null;
	readonly closeAfterRun: boolean;
}

interface LoadedWorkerSnapshot {
	readonly run: RunEnvelope;
	readonly state: WorkerViewState;
	readonly hasVerifiedRecord: boolean;
}

function buildVisibilityPredicate(all: boolean): (run: RunEnvelope) => boolean {
	if (all) return () => true;
	let worktreeRoot: ReturnType<typeof readSettings>["fleet"]["worktrees"]["root"] | undefined;
	try {
		worktreeRoot = readSettings().fleet.worktrees.root;
	} catch {
		// Fall back to default worktree containment when settings cannot be read.
	}
	const ownership = dispatchOwnership({
		sessionId: null,
		cwd: process.cwd(),
		...(worktreeRoot !== undefined ? { worktreeRoot } : {}),
	});
	return (run) => ownership.seesRun(run);
}

function resolveVisibleRunId(
	requestedId: string,
	seesRun: (run: RunEnvelope) => boolean,
): { readonly runId: string } | { readonly candidates: string[] } {
	const registry = openRunRegistry();
	const exact = registry.get(requestedId);
	if (exact !== null && seesRun(exact)) return { runId: exact.id };
	const candidates = registry
		.list()
		.filter((run) => run.id.startsWith(requestedId) && seesRun(run))
		.map((run) => run.id);
	if (candidates.length === 1 && candidates[0] !== undefined) return { runId: candidates[0] };
	return { candidates };
}

function resolveLaneMode(args: WorkerViewArgs, env: NodeJS.ProcessEnv): LaneMode | null {
	if (!args.pantermLane) return null;
	if (!isPantermControlAvailable(env)) return null;
	const selfId = env[PANTERM_PANE_ENV]?.trim() || env[PANTERM_TAB_ENV]?.trim();
	if (!selfId) return null;
	const parentTabId = args.parentTabId?.trim() ?? "";
	return {
		selfId,
		parentTabId: parentTabId.length > 0 ? parentTabId : null,
		closeAfterRun: args.closeAfterRun,
	};
}

async function laneSelected(id: string, activePane = true): Promise<boolean | null> {
	const listed = await listPantermWindow();
	if (!listed.ok) return null;
	const self = listed.surfaces.find((surface) => surface.id === id);
	if (!self) return null;
	return (
		!self.hidden && (!activePane || self.focused) && listed.surfaces.some((tab) => tab.id === self.tabId && tab.focused)
	);
}

function readEvidence(
	stateDir: string,
	run: RunEnvelope,
): { readonly text: string; readonly sealFailed: boolean; readonly record?: SettledRunRecord } {
	let record: RunTelemetryV1 | null = null;
	try {
		record = readRunRecord(stateDir, run.id);
	} catch (error) {
		return {
			text: `run record unavailable: ${error instanceof Error ? error.message : String(error)}`,
			sealFailed: false,
		};
	}
	if (record?.settled == null) {
		return {
			text: run.endedAt === null ? "run pending; it has not settled" : "run record unavailable; it never settled",
			sealFailed: false,
		};
	}
	const { integrity, trust } = readRunTrust(record, readRunGateIndex(stateDir)(run.id));
	if (integrity.state === "failed") {
		return {
			text: `RUN SEAL FAILED: ${integrity.reason}; its settled facts are untrusted`,
			sealFailed: true,
		};
	}
	if (integrity.state === "unsealed") {
		return {
			text: `run record unsealed: ${integrity.reason}; its settled facts are not yet vouched for`,
			sealFailed: false,
		};
	}
	return {
		text: formatTrustSummaryLine(trust),
		sealFailed: false,
		record: record as SettledRunRecord,
	};
}

function modelObservationText(
	settled: SettledRunRecord["settled"],
	callModels: string | null,
	sessionModel: string | null,
): string {
	const model = sessionModel ?? settled.route.wireModelId;
	const requested = `requested ${model}`;
	const reported = responseModelIdWords(settled.upstream.responseModelIds ?? callModels, model);
	return reported === null
		? `${requested} ${GLYPH.sep} no provider response recorded`
		: `${requested} ${GLYPH.sep} ${reported.text}`;
}

function gateSummaryOf(record: SettledRunRecord | undefined): WorkerGateSummary | undefined {
	if (record === undefined) return undefined;
	const settled = record.settled;
	const gate = compromisedSuccess({
		exitCode: settled.exitCode,
		verdict: settled.verdict ?? null,
		quality: settled.quality,
		output: record.result?.state === "resolved" ? record.result.value.output : null,
	});
	if (gate === null) return undefined;
	return {
		cause: "verdict_failed",
		message: gate.message,
		failedChecks: gate.failedChecks,
	};
}

function journalUnavailableReasonOf(run: RunEnvelope): string {
	if (run.agentId === "main-agent" && run.sessionId != null) {
		return `a main run records no display feed; its turns are in its session: pancode session show ${run.sessionId} --transcript`;
	}
	try {
		if (!readSettings().fleet.history.journal) {
			return "event journaling is currently disabled (fleet.history.journal=false); enable it to record future runs.";
		}
	} catch {
		// Settings read failure cannot establish why a historical file is missing.
	}
	return "the feed file is missing; this run's recording settings and any later removal are not recorded.";
}

function loadWorkerSnapshot(
	runId: string,
	runs: readonly RunEnvelope[],
	seesRun: (run: RunEnvelope) => boolean,
	priorTransitions: readonly WorkerTransitionSegment[],
): LoadedWorkerSnapshot | null {
	const run = runs.find((row) => row.id === runId) ?? null;
	if (run === null || !seesRun(run)) return null;

	const stateDir = pancodeStateDir();
	const feed = readRunFeed(runId, { stateDir, tailBytes: RUN_FEED_READ_TAIL_BYTES });
	const evidence = readEvidence(stateDir, run);
	const source = loadRunCallsTelemetrySource(stateDir, runId);
	const telemetry = runTelemetry(runId, source, { now: new Date() });

	const record = evidence.record;
	const callModels =
		record !== undefined && record.settled.upstream.responseModelIds === null
			? callReportedModelLabel(
					runCallsReport(runId, source)
						.calls.filter((call) => call.disposition !== "never_sent" && call.disposition !== "incomplete")
						.map((call) =>
							call.connection.reportedModel.fact.kind === "measured" ? String(call.connection.reportedModel.fact.value) : null,
						),
				)
			: null;
	const sessionModel = runAggregateModel(runId, source);

	const verifiedCost =
		record !== undefined ? (telemetry?.row.usd.display ?? renderUsdSum(run.spendSums.usd, false)) : null;
	const gate = gateSummaryOf(record);
	const outcome = feed.terminal?.outcome ?? run.outcome ?? null;
	const outcomeDetail = feed.terminal?.detail ?? run.outcomeDetail ?? null;

	const summary: WorkerSummaryFacts = {
		evidence: evidence.text,
		sealFailed: evidence.sealFailed,
		sealed: record !== undefined,
		...(record !== undefined
			? {
					modelObservation: modelObservationText(record.settled, callModels, sessionModel),
					cost: verifiedCost ?? "not available",
					settledLabel: routeSettledLabel(record.settled),
				}
			: {}),
		outcome,
		outcomeDetail,
		...(gate !== undefined ? { gate } : {}),
	};

	const terminal = feed.terminal !== null || run.endedAt !== null;
	const needsInput = terminal ? false : feedNeedsInput(feed.lines);
	const state = buildWorkerViewState({
		run,
		lines: feed.lines,
		journalPresent: feed.present,
		...(!feed.present ? { journalUnavailableReason: journalUnavailableReasonOf(run) } : {}),
		journalPath: runFeedPath(runId, stateDir),
		feedTruncated: feed.truncated,
		feedTerminal: feed.terminal,
		needsInput,
		elapsed: telemetry?.activity.elapsed.display ?? "not available",
		headerCost: verifiedCost,
		summary,
		priorTransitions,
	});

	return {
		run,
		state,
		hasVerifiedRecord: record !== undefined,
	};
}

function terminalRows(): number {
	const rows = process.stdout.rows;
	return typeof rows === "number" && rows >= 4 ? rows : DEFAULT_ROWS;
}

function createTui(): { readonly terminal: PassiveProcessTerminal; readonly tui: TuiAltScreen } {
	const terminal = new PassiveProcessTerminal();
	const tui = new TuiAltScreen(terminal, undefined, undefined, {
		copySelection: (text) =>
			import("../../engine/clipboard.js")
				.then(({ copyToSystemClipboard }) => copyToSystemClipboard(text, (sequence) => terminal.write(sequence)))
				.catch(() => "Copy failed: clipboard module did not load"),
	});
	return { terminal, tui };
}

async function runMissingView(
	runId: string,
	reason: string,
	parentTabId: string | null,
	owner: ViewOwner | undefined,
): Promise<number> {
	if (process.stdout.isTTY !== true || process.stdin.isTTY !== true) {
		process.stderr.write(`pancode worker-view: ${reason}\n`);
		return 2;
	}
	const { tui } = createTui();
	const view = {
		render(width: number): string[] {
			return renderMissingRunView(runId, reason, width, terminalRows(), parentTabId);
		},
		invalidate(): void {},
	};
	tui.addChild(view);
	return await new Promise<number>((resolve) => {
		let settled = false;
		const finish = (): void => {
			if (settled) return;
			settled = true;
			stopOwner();
			removeInput();
			tui.stop();
			resolve(0);
		};
		const removeInput = tui.addInputListener((data: string) => {
			if (data === "q" || data === CTRL_C || data === ESC) {
				finish();
				return { consume: true };
			}
			if ((data === "p" || data === "P") && parentTabId !== null) {
				void focusPantermTab(parentTabId).catch(() => {});
				return { consume: true };
			}
			return undefined;
		});
		const stopOwner = followViewOwner(owner, finish);
		tui.start();
		tui.requestRender();
	});
}

export async function runWorkerView(args: WorkerViewArgs): Promise<number> {
	const seesRun = buildVisibilityPredicate(args.all);
	const laneMode = resolveLaneMode(args, process.env);
	const effectiveParentTabId = laneMode?.parentTabId ?? args.parentTabId;

	let resolved = resolveVisibleRunId(args.runId, seesRun);
	if (!("runId" in resolved) && resolved.candidates.length === 0 && args.pantermLane) {
		for (let attempt = 0; attempt < LEDGER_LAG_ATTEMPTS; attempt += 1) {
			await new Promise<void>((resolveDelay) => {
				setTimeout(resolveDelay, LEDGER_LAG_DELAY_MS);
			});
			resolved = resolveVisibleRunId(args.runId, seesRun);
			if ("runId" in resolved || resolved.candidates.length > 0) break;
		}
	}

	if (!("runId" in resolved)) {
		const reason =
			resolved.candidates.length === 0
				? `run '${args.runId}' was not found or is outside this workspace's visibility scope.`
				: `run id '${args.runId}' is ambiguous: ${resolved.candidates.slice(0, 8).join(", ")}`;
		return runMissingView(args.runId, reason, effectiveParentTabId, args.owner);
	}

	let ledger: LedgerSnapshot | null = null;
	const readRows = (): readonly RunEnvelope[] => {
		ledger = readLedgerSnapshot(ledger);
		return ledger.runs;
	};

	let activeRunId = resolved.runId;
	const visitedRunIds = new Set<string>([activeRunId]);
	const transitions: WorkerTransitionSegment[] = [];
	const initialRows = readRows();
	let snapshot = loadWorkerSnapshot(activeRunId, initialRows, seesRun, transitions);

	const followPositiveRetries = (rows: readonly RunEnvelope[]): boolean => {
		let followed = false;
		while (snapshot?.state.terminal) {
			const retryRun = findPositiveRetry(snapshot.run, rows, visitedRunIds);
			if (retryRun === null || !seesRun(retryRun)) break;
			visitedRunIds.add(retryRun.id);
			transitions.push({
				kind: "transition",
				at: retryRun.startedAt,
				fromRunId: activeRunId,
				toRunId: retryRun.id,
				attempt: retryRun.lineage?.attempt ?? transitions.length + 1,
			});
			activeRunId = retryRun.id;
			snapshot = loadWorkerSnapshot(activeRunId, rows, seesRun, transitions);
			followed = true;
		}
		return followed;
	};

	followPositiveRetries(initialRows);

	if (snapshot === null) {
		return runMissingView(
			activeRunId,
			`run '${activeRunId}' is unavailable or outside this workspace's visibility scope.`,
			effectiveParentTabId,
			args.owner,
		);
	}

	if (process.stdout.isTTY !== true || process.stdin.isTTY !== true) {
		const width =
			typeof process.stdout.columns === "number" && process.stdout.columns >= 40 ? process.stdout.columns : 100;
		const lines = [
			...renderWorkerHeader(snapshot.state.header, width, DEFAULT_ROWS, true),
			...renderWorkerBody(snapshot.state, width),
		];
		process.stdout.write(`${lines.join("\n")}\n`);
		return 0;
	}

	const { terminal, tui } = createTui();
	let taskExpanded = false;
	let stickToBottom = true;
	let scrollOffset = 0;
	let lastMaxScroll = 0;
	let lastBodyHeight = 10;
	let transientNote: string | null = null;
	let transientTimer: ReturnType<typeof setTimeout> | null = null;

	const view = {
		render(width: number): string[] {
			const rows = terminalRows();
			if (snapshot === null) {
				return renderMissingRunView(
					activeRunId,
					`run '${activeRunId}' left the ledger.`,
					width,
					rows,
					effectiveParentTabId,
				);
			}
			const headerLines = renderWorkerHeader(snapshot.state.header, width, rows, taskExpanded);
			const bodyLines = renderWorkerBody(snapshot.state, width);
			const bodyHeight = Math.max(1, rows - headerLines.length - 1);
			const maxScroll = Math.max(0, bodyLines.length - bodyHeight);
			lastBodyHeight = bodyHeight;
			lastMaxScroll = maxScroll;

			if (stickToBottom) {
				scrollOffset = maxScroll;
			} else {
				scrollOffset = Math.max(0, Math.min(scrollOffset, maxScroll));
				if (scrollOffset >= maxScroll) stickToBottom = true;
			}

			const visibleBody = bodyLines.slice(scrollOffset, scrollOffset + bodyHeight);
			while (visibleBody.length < bodyHeight) visibleBody.push("");

			const scrollIndicator =
				!stickToBottom && maxScroll > 0
					? `${scrollOffset + 1}-${Math.min(bodyLines.length, scrollOffset + bodyHeight)}/${bodyLines.length}`
					: null;

			const footerLine = renderWorkerFooter({
				width,
				parentTabId: effectiveParentTabId,
				transientNote,
				scrollIndicator,
			});

			return [...headerLines, ...visibleBody, footerLine];
		},
		invalidate(): void {},
	};
	tui.addChild(view);

	return await new Promise<number>((resolve) => {
		let settled = false;
		let pollTimer: ReturnType<typeof setTimeout> | null = null;
		let autoCloseTimer: ReturnType<typeof setTimeout> | null = null;
		let terminalSinceMs: number | null = null;
		let lastEmittedTitle: string | null = null;
		let wasAwaitingApproval = false;
		let currentLaneStatus: WorkerViewSurfaceState = snapshot?.state.header.state ?? "failed";
		const tabMarkPump: TabMarkPump | null =
			laneMode !== null ? createTabMarkPump(laneMode.selfId, process.env, { reassertAfterUncertain: true }) : null;

		const emitTitle = (): void => {
			if (laneMode === null) return;
			const nextTitle = pantermTabTitle(snapshot?.state.header.task ?? "Worker view");
			if (nextTitle.length === 0 || nextTitle === lastEmittedTitle) return;
			lastEmittedTitle = nextTitle;
			terminal.write(`${ESC}]0;${nextTitle}${BEL}`);
		};

		const focusParentIfSelected = (): void => {
			if (laneMode === null || laneMode.parentTabId === null) return;
			const parentTabId = laneMode.parentTabId;
			void laneSelected(laneMode.selfId).then((selected) => {
				if (selected && !settled) void focusPantermTab(parentTabId).catch(() => {});
			});
		};

		const cancelAutoClose = (): void => {
			if (autoCloseTimer !== null) clearTimeout(autoCloseTimer);
			autoCloseTimer = null;
		};

		const runEnded = (): boolean => snapshot === null || snapshot.state.terminal;

		const scheduleAutoClose = (): void => {
			if (laneMode?.closeAfterRun !== true || autoCloseTimer !== null || settled) return;
			autoCloseTimer = setTimeout(() => {
				autoCloseTimer = null;
				void laneSelected(laneMode.selfId, false)
					.then((selected) => {
						if (settled || !runEnded()) return;
						if (selected === false) finish();
						else scheduleAutoClose();
					})
					.catch(() => {
						scheduleAutoClose();
					});
			}, LANE_AUTO_CLOSE_GRACE_MS);
			autoCloseTimer.unref?.();
		};

		const syncLaneState = (): void => {
			const nextStatus: WorkerViewSurfaceState = snapshot?.state.header.state ?? "failed";
			currentLaneStatus = nextStatus;
			if (laneMode === null) return;
			emitTitle();
			tabMarkPump?.set(nextStatus);
			if (nextStatus === "waiting" && !wasAwaitingApproval) {
				wasAwaitingApproval = true;
				focusParentIfSelected();
			} else if (nextStatus !== "waiting") {
				wasAwaitingApproval = false;
			}
			if (runEnded()) scheduleAutoClose();
			else cancelAutoClose();
		};

		const showTransientNote = (message: string): void => {
			transientNote = message;
			if (transientTimer !== null) clearTimeout(transientTimer);
			transientTimer = setTimeout(() => {
				transientTimer = null;
				transientNote = null;
				if (!settled) tui.requestRender();
			}, TRANSIENT_NOTE_MS);
			transientTimer.unref?.();
			tui.requestRender();
		};

		const scheduleNextPoll = (): void => {
			if (settled) return;
			if (pollTimer !== null) {
				clearTimeout(pollTimer);
				pollTimer = null;
			}
			let delayMs: number | null;
			if (snapshot !== null && !snapshot.state.terminal) {
				terminalSinceMs = null;
				delayMs = LIVE_POLL_MS;
			} else if (snapshot?.hasVerifiedRecord && snapshot.state.header.state === "done") {
				// Clean verified terminal success: no retry will follow, so stop polling immediately.
				delayMs = null;
			} else {
				const now = Date.now();
				terminalSinceMs ??= now;
				delayMs = now - terminalSinceMs < POST_TERMINAL_MAX_MS ? POST_TERMINAL_POLL_MS : null;
			}
			if (delayMs === null) return;
			pollTimer = setTimeout(pollTick, delayMs);
			pollTimer.unref?.();
		};

		const pollTick = (): void => {
			pollTimer = null;
			if (settled) return;
			const rows = readRows();
			snapshot = loadWorkerSnapshot(activeRunId, rows, seesRun, transitions);

			if (followPositiveRetries(rows)) {
				cancelAutoClose();
				terminalSinceMs = null;
			}

			syncLaneState();
			tui.requestRender();
			scheduleNextPoll();
		};

		const finish = (): void => {
			if (settled) return;
			settled = true;
			if (pollTimer !== null) clearTimeout(pollTimer);
			pollTimer = null;
			if (transientTimer !== null) clearTimeout(transientTimer);
			transientTimer = null;
			stopOwner();
			cancelAutoClose();
			tabMarkPump?.stop();
			removeInput();
			tui.stop();
			resolve(0);
		};

		const scrollBy = (delta: number): void => {
			const next = Math.max(0, Math.min(lastMaxScroll, scrollOffset + delta));
			scrollOffset = next;
			stickToBottom = next >= lastMaxScroll;
			tui.requestRender();
		};

		const removeInput = tui.addInputListener((data: string) => {
			if (data === "q" || data === "Q" || data === CTRL_C || data === ESC) {
				finish();
				return { consume: true };
			}
			if (laneMode !== null && (data === "\r" || data === "\n") && currentLaneStatus === "done") {
				finish();
				return { consume: true };
			}
			if ((data === "p" || data === "P") && effectiveParentTabId !== null) {
				void focusPantermTab(effectiveParentTabId).catch(() => {});
				return { consume: true };
			}
			if (data === "t" || data === "T") {
				taskExpanded = !taskExpanded;
				tui.requestRender();
				return { consume: true };
			}
			if (data === "x" || data === "X" || data === " ") {
				showTransientNote(
					effectiveParentTabId !== null
						? "Read-only view — press p to return to Panos to stop or steer"
						: "Read-only view — stop and steer are unavailable here",
				);
				return { consume: true };
			}
			if (data === "G" || matchesKey(data, "end")) {
				stickToBottom = true;
				scrollOffset = lastMaxScroll;
				tui.requestRender();
				return { consume: true };
			}
			if (data === "g" || matchesKey(data, "home")) {
				stickToBottom = false;
				scrollOffset = 0;
				tui.requestRender();
				return { consume: true };
			}
			if (data === "k" || matchesKey(data, "up")) {
				scrollBy(-1);
				return { consume: true };
			}
			if (data === "j" || matchesKey(data, "down")) {
				scrollBy(1);
				return { consume: true };
			}
			if (data === "b" || matchesKey(data, "pageUp")) {
				scrollBy(-Math.max(1, lastBodyHeight - 2));
				return { consume: true };
			}
			if (data === "f" || matchesKey(data, "pageDown")) {
				scrollBy(Math.max(1, lastBodyHeight - 2));
				return { consume: true };
			}
			return undefined;
		});

		const stopOwner = followViewOwner(args.owner, finish);
		tui.start();
		syncLaneState();
		tui.requestRender();
		scheduleNextPoll();
	});
}
