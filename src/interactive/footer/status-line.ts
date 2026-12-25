// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
/**
 * PanCode's bottom edge: two rows that are always there, never grow and never move.
 *
 * The state row says what PanCode is doing and how to stop it on the left, and what it runs with on the right:
 * autonomy, model and context. The voice row is the one place PanCode speaks: the most urgent notice while there is
 * one, the keys that work right now otherwise, with an extension's own line at its right end. Each fact has one cell
 * range at a given width, so what one row shows never depends on how long the other text is.
 */

import { formatWaitClock } from "../../core/format-time.js";
import { SURFACE_GLYPH } from "../../core/glyphs.js";
import { ToolNames } from "../../core/tool-names.js";
import { describeMissing } from "../../domains/install/setup-status.js";
import { autonomyWindowReadout } from "../../domains/safety/autonomy-readout.js";
import type { AutonomyStatus } from "../../domains/safety/autonomy-window.js";
import { taskBoardCounts } from "../../domains/session/task-board.js";
import { getKeybindings, truncateToWidth, visibleWidth } from "../../engine/tui.js";
import { callActionVerb, sanitizeCallTargetText } from "../../lib/call-target/call-target.js";
import { redactSecretString } from "../../lib/secrets/redaction.js";
import { tokensPerSecondText } from "../../session-control/assistant-generation-timing.js";
import { ordinal } from "../../session-control/retry-status-text.js";
import type { RetryOverlay } from "../../session-control/status-types.js";
import { contextActivityWords } from "../context-activity.js";
import type { DispatchBoardRow } from "../dispatch-row-model.js";
import { ACTIVE_DISPATCH_STATUSES } from "../footer-panel.js";
import { actionKeyLabel, formatKeyLabel } from "../keybinding-manager.js";
import { continuousMotionAllowed, MOTION_FLOW_MS } from "../motion.js";
import { routeWeeklyQuota } from "../quota-view.js";
import { displacedLoopAlertText } from "../renderers/loop-rail.js";
import type { AgentStatus } from "../status/index.js";
import {
	activityMark,
	brandMark,
	edgeRoom,
	edgeRow,
	GLYPH,
	onRaisedTheme,
	type PancodeTheme,
	type PancodeToken,
	pancodeTheme,
	wordmarkName,
} from "../theme/index.js";
import { approvalWaitWords, dockedWorkerApprovalRun } from "../worker-activity.js";
import { type ContextOccupancyFacts, contextRailUnit, thinkingRailUnit } from "./context-rail.js";
import type { FooterDashboardRenderState } from "./dashboard.js";
import { extensionFactLine } from "./extension-facts.js";
import { liveRunCounts } from "./fleet-band.js";
import { footerKeyHint } from "./key-hints.js";
import { type Notification, notificationGlyph, notificationToken, topNotification } from "./notifications.js";

/** At or under this width the voice row keeps the shortest words. */
const NARROW_CELLS = 60;
/** Minimum model id width preserved when eliding. */
const MODEL_ID_MIN_CELLS = 12;
/** A yolo window with less than this left becomes a notice. */
const WINDOW_ENDING_MS = 5 * 60_000;

const cleanCache = new Map<string, string>();
const clean = (value: string): string => {
	const hit = cleanCache.get(value);
	if (hit !== undefined) return hit;
	const sanitized = sanitizeCallTargetText(redactSecretString(value));
	if (cleanCache.size >= 64) cleanCache.clear();
	cleanCache.set(value, sanitized);
	return sanitized;
};

/** Word-boundary truncation for alerts and feedback lines. */
function fitNoticeWords(text: string, width: number): string {
	const room = Math.max(1, width);
	if (visibleWidth(text) <= room) return text;
	const cut = truncateToWidth(text, room - (visibleWidth(GLYPH.ellipsis) - 1), "", false);
	const space = cut.lastIndexOf(" ");
	const whole = space >= Math.ceil(room * 0.66) ? cut.slice(0, space).replace(/[\s·:;,]+$/u, "") : null;
	return whole === null ? truncateToWidth(text, room, GLYPH.ellipsis, false) : `${whole}${GLYPH.ellipsis}`;
}

/** Cut a Row 1 phrase to its room, never below one cell. */
function fitRoom(text: string, room: number): string {
	return truncateToWidth(text, Math.max(1, room), GLYPH.ellipsis, false);
}

/** Elide a long model id keeping its suffix when narrower than `max`. */
function elideModelId(id: string, max: number): string {
	const room = Math.max(MODEL_ID_MIN_CELLS, max);
	if (visibleWidth(id) <= room) return id;
	const leaf = id.slice(id.lastIndexOf("/") + 1);
	if (leaf.length > 0 && visibleWidth(leaf) <= room) return leaf;
	const source = leaf.length > 0 ? leaf : id;
	if (visibleWidth(source) <= room) return source;
	const mark = visibleWidth(GLYPH.ellipsis);
	const tailLen = Math.max(Math.min(12, room - 5), Math.floor((room - mark) / 2));
	const headLen = Math.max(4, room - mark - tailLen);
	const head = truncateToWidth(source, headLen, "", false);
	const tail = source.slice(-tailLen);
	return truncateToWidth(`${head}${GLYPH.ellipsis}${tail}`, room, GLYPH.ellipsis, false);
}

/** Live worker runs; a plan's own row is not a worker. */
function activeWorkerCount(rows: ReadonlyArray<DispatchBoardRow>): number {
	return rows.filter((row) => row.plan === undefined && ACTIVE_DISPATCH_STATUSES.has(row.status)).length;
}

export function isMainBusy(status: AgentStatus): boolean {
	return status.phase !== "idle" && status.phase !== "ended";
}

function humanizeToolName(name: string): string {
	const cleaned = name
		.replace(/^mcp_[^_]+__/u, "")
		.replace(/^run_/u, "")
		.replace(/_+/gu, " ")
		.trim();
	return cleaned.length > 0 ? cleaned : "tool";
}

/** Concise argument-free activity phrase per tool kind; full commands stay in the transcript cell and /views. */
function toolActivityPhrase(name: string): { full: string; short: string } {
	if (name === ToolNames.Bash || name === "bash") return { full: "running shell", short: "shell" };
	const verb = callActionVerb(name);
	if (verb === "calling") return { full: "running tool", short: "tool" };
	if (verb === "running") {
		const target = humanizeToolName(name);
		return { full: `running ${target}`, short: target };
	}
	if (verb !== null && verb !== name) return { full: verb, short: verb };
	const target = humanizeToolName(name);
	return { full: `using ${target}`, short: target };
}

/** Provider waits count up separately and do not spend PanCode's retry limit. */
function retryCountLabel(retry: RetryOverlay | undefined): string | null {
	if (retry?.onProviderWait === true) {
		const waits = retry.providerWaits ?? 1;
		return waits > 1 ? `${ordinal(waits)} wait` : null;
	}
	return `${(retry?.attempt ?? 0) - (retry?.providerWaits ?? 0)}/${retry?.maxAttempts ?? 0}`;
}

/** A yolo turn's per-turn tool budget is near: rides beside the busy phase only when it fits whole, never crowding the clock. */
function appendBusyTurnHint(
	theme: PancodeTheme,
	state: FooterDashboardRenderState,
	phaseText: string,
	room: number,
): string {
	if (state.session.autonomy !== "yolo") return phaseText;
	const window = state.session.autonomyWindow;
	if (window === undefined || window === null || window.halted !== null) return phaseText;
	const { caps } = window;
	if (!(caps.toolCalls > 0 || caps.minutes > 0 || caps.tokens > 0)) return phaseText;
	const turn = window.turn;
	if (turn === undefined || !(turn.budget > 0) || turn.toolCalls / turn.budget < 0.8) return phaseText;
	const sep = theme.fg("separator", ` ${GLYPH.sep} `);
	const full = `${phaseText}${sep}${theme.fg("warning", `turn ${turn.toolCalls}/${turn.budget} ${GLYPH.sep} rolls >${turn.budget}`)}`;
	if (visibleWidth(full) <= room) return full;
	const short = `${phaseText}${sep}${theme.fg("warning", `turn ${turn.toolCalls}/${turn.budget}`)}`;
	return visibleWidth(short) <= room ? short : phaseText;
}

export function contextOccupancyFrom(state: FooterDashboardRenderState): ContextOccupancyFacts {
	const ledger = state.context.ledger;
	const hasLedgerTotal = ledger != null && (ledger.usedTokens > 0 || state.context.used !== null);
	return {
		...(state.context.budget ? { budget: state.context.budget } : {}),
		used: hasLedgerTotal ? ledger.usedTokens : state.context.used,
		contextWindow: ledger && ledger.contextWindow > 0 ? ledger.contextWindow : state.context.contextWindow,
		toolSchemaTokens: state.context.toolSchemaTokens,
		breakdown: state.context.breakdown ?? null,
		ledger: ledger ?? null,
		compactAtPercent:
			ledger?.compactionAuto === true && ledger.compactionThreshold != null ? ledger.compactionThreshold * 100 : null,
	};
}

export function footerRateSpeed(state: FooterDashboardRenderState): string | null {
	const newest = state.throughput ? null : state.telemetry.kind === "ready" ? state.telemetry.speed : null;
	const settled =
		newest !== null &&
		state.context.budget?.historical !== true &&
		newest.connectionId === (state.session.connectionId ?? newest.connectionId) &&
		newest.modelId === (state.session.modelId ?? newest.modelId)
			? newest
			: null;
	const rate = state.throughput ? state.throughput.tokensPerSecond : settled?.tokensPerSecond;
	const estimated = state.throughput ? state.throughput.estimated === true : settled?.estimated === true;
	if (typeof rate !== "number" || !Number.isFinite(rate) || rate <= 0) return null;
	return `${tokensPerSecondText(rate, estimated)} tok/s`;
}

type FooterAlertKind =
	| "urgent"
	| "voice"
	| "worker"
	| "error"
	| "window"
	| "loop_error"
	| "weekly"
	| "silence"
	| "warning"
	| "info";

interface FooterAlert {
	readonly kind: FooterAlertKind;
	readonly text: string;
	readonly tone: PancodeToken;
	readonly glyph: string | null;
	readonly notice: boolean;
	readonly more: boolean;
	/** The key that acts on it, at the row's right end. */
	readonly key?: string;
}

/** The workers whose next step waits for the operator's answer, the shortest wait first; one with its card open is out. */
function workerWaits(state: FooterDashboardRenderState, room: number): FooterAlert[] {
	const now = state.now;
	const agents = `${actionKeyLabel("pancode.panel.agents") ?? "/fleet"} answers`;
	const ends = (row: DispatchBoardRow): number => row.progress?.approvalWindow?.expiresAt ?? Number.POSITIVE_INFINITY;
	return state.dispatchRows
		.filter((row) => {
			const decider = row.progress?.approvalWindow?.decider ?? "operator";
			const asks = row.progress?.awaitingApproval === true && decider === "operator";
			return asks && ACTIVE_DISPATCH_STATUSES.has(row.status) && dockedWorkerApprovalRun() !== row.runId;
		})
		.sort((a, b) => ends(a) - ends(b))
		.map((row): FooterAlert => {
			const agent = clean(row.council?.label ?? row.agentId);
			const words = approvalWaitWords(row.progress ?? {}, { now, room: Math.max(12, room - visibleWidth(agent) - 24) });
			const text = `${agent} ${GLYPH.sep} ${words}`;
			return {
				kind: "worker",
				text,
				tone: "attention",
				glyph: SURFACE_GLYPH.waiting,
				notice: false,
				more: false,
				key: agents,
			};
		});
}

function noticeAlert(notice: Notification, kind: FooterAlertKind): FooterAlert {
	const [first = "", ...rest] = clean(notice.text).split("\n");
	return {
		kind,
		text: first,
		tone: notificationToken(notice.level),
		glyph: notificationGlyph(notice.level),
		notice: true,
		more: rest.length > 0,
	};
}

function newestFirst(notices: ReadonlyArray<Notification>): Notification[] {
	return [...notices].sort((a, b) => b.addedAt - a.addedAt);
}

function isDroppedTuiInfoNotice(entry: Notification): boolean {
	if (entry.level !== "info") return false;
	if (/^\s*tip:/iu.test(entry.text)) return true;
	if (entry.key === "context.cache.cold" || entry.key === "context.cache.reuse-uncertain") return true;
	return /^\s*next reply may be slower:/iu.test(entry.text);
}

/** The window without its settled per-turn meter; `turn` is omitted, never set to undefined. */
function withoutSettledTurn(window: AutonomyStatus): AutonomyStatus {
	const { turn: _settledTurn, ...idleWindow } = window;
	return idleWindow;
}

/** Collect prioritized live alerts for the dedicated alert row. */
function collectFooterAlerts(
	state: FooterDashboardRenderState,
	width: number,
	options: { surfaceOwnsKeys: boolean },
): { alerts: FooterAlert[]; feedback: Notification | undefined } {
	const now = state.now;
	const narrow = width <= NARROW_CELLS;
	const feedback = topNotification(
		state.notices.filter((notice) => notice.presentation === "setting"),
		now,
	);
	const live = state.notices.filter(
		(entry) =>
			entry.presentation !== "setting" &&
			(entry.expiresAt === null || entry.expiresAt > now) &&
			!isDroppedTuiInfoNotice(entry),
	);
	const leaderKey = formatKeyLabel(getKeybindings().getKeys("pancode.leader")[0], "");
	const quitAlert = state.session.shutdownArmed
		? typeof state.session.shutdownArmed === "string"
			? state.session.shutdownArmed
			: "Ctrl+C again to quit"
		: null;
	const voice = state.session.voice ?? null;
	const leaderAlert =
		quitAlert === null && voice === null && state.session.leaderArmed && !options.surfaceOwnsKeys
			? leaderKey
				? `${leaderKey} ${GLYPH.next} choose key`
				: "Choose key"
			: null;
	const urgent = quitAlert ?? leaderAlert;
	const silence = state.silenceNotes ?? null;
	const silenceNote = silence?.find((form) => visibleWidth(form) + 2 <= width) ?? silence?.at(-1) ?? null;

	const weekly = state.quotaRoute ? routeWeeklyQuota(state.quotaRoute, state.quota ?? []) : null;
	const rawWindow = state.session.autonomy === "yolo" ? (state.session.autonomyWindow ?? null) : null;
	// A settled turn's tool count is history once the turn ends: idle drops it from the alert, while an active turn near
	// its per-turn budget still escalates. Only this display changes; safety and ACP accounting keep the full status.
	const window = rawWindow === null || isMainBusy(state.status) ? rawWindow : withoutSettledTurn(rawWindow);
	const readout =
		window === null ? null : autonomyWindowReadout(window, { narrow, dot: GLYPH.sep, resumeHint: "Enter continues" });
	const leftMs =
		window !== null && window.caps.minutes > 0 ? window.caps.minutes * 60_000 - window.usage.activeMs : null;
	const ending = readout !== null && (readout.tone === "warning" || (leftMs !== null && leftMs < WINDOW_ENDING_MS));
	const displacedLoop = displacedLoopAlertText(state.loops ?? [], now);

	const plain = (kind: FooterAlertKind, text: string, tone: PancodeToken, glyph: string | null): FooterAlert => ({
		kind,
		text,
		tone,
		glyph,
		notice: false,
		more: false,
	});
	// Esc cancels dictation only when the composer owns Esc; surfaces, docked approvals, focused rails and an armed
	// leader consume Esc for their own action while leaving the microphone live.
	const composerOwnsEsc =
		!narrow && !options.surfaceOwnsKeys && state.keyContext !== "focus" && !state.session.leaderArmed;
	const voiceAlert: FooterAlert | null =
		voice === null
			? null
			: (() => {
					const stop = clean(voice.stopLabel);
					if (voice.phase === "preparing") {
						const stage = clean(voice.detail ?? `Preparing voice${GLYPH.ellipsis}`);
						const text = composerOwnsEsc ? `${stage} ${GLYPH.sep} Esc in composer cancels` : stage;
						return { kind: "voice", text, tone: "warning", glyph: GLYPH.running, notice: false, more: false };
					}
					if (voice.phase === "listening") {
						const text = narrow
							? `Listening ${GLYPH.sep} ${stop}`
							: composerOwnsEsc
								? `Listening ${GLYPH.sep} ${stop} inserts ${GLYPH.sep} Esc in composer cancels`
								: `Listening ${GLYPH.sep} ${stop} inserts`;
						return { kind: "voice", text, tone: "wordmark", glyph: GLYPH.running, notice: false, more: false };
					}
					const text = composerOwnsEsc
						? `Transcribing${GLYPH.ellipsis} ${GLYPH.sep} Esc in composer cancels`
						: `Transcribing${GLYPH.ellipsis}`;
					return { kind: "voice", text, tone: "warning", glyph: GLYPH.running, notice: false, more: false };
				})();
	const alerts: FooterAlert[] = [
		...(urgent === null ? [] : [plain("urgent", urgent, "warning", null)]),
		...(voiceAlert === null ? [] : [voiceAlert]),
		...workerWaits(state, width),
		...newestFirst(live.filter((entry) => entry.level === "error")).map((entry) => noticeAlert(entry, "error")),
		...(ending && readout ? [plain("window", readout.text, "warning", GLYPH.warn)] : []),
		...(displacedLoop === null ? [] : [plain("loop_error", displacedLoop, "error", GLYPH.error)]),
		...(weekly && weekly.severity === "critical" ? [plain("weekly", weekly.label, "error", GLYPH.warn)] : []),
		...(silenceNote === null ? [] : [plain("silence", silenceNote, "warning", GLYPH.warn)]),
		...newestFirst(live.filter((entry) => entry.level === "warning")).map((entry) => noticeAlert(entry, "warning")),
		...newestFirst(live.filter((entry) => entry.level === "info" || entry.level === "success")).map((entry) =>
			noticeAlert(entry, "info"),
		),
	];
	return { alerts, feedback };
}

/** What the state row's left end says, before it is fitted. */
interface StateWords {
	/** A condition's glyph; without one the PanCode mark stands there and moves while work runs. */
	readonly glyph?: string;
	readonly tone: PancodeToken;
	/** The same words, longest first. */
	readonly words: readonly string[];
	/** Elapsed or remaining time, already worded. */
	readonly clock?: string;
	/** The key that stops it. */
	readonly stop?: string | null;
}

/** An idle session: a condition that keeps the next prompt from an answer, then work left running, then nothing. */
function idleWords(state: FooterDashboardRenderState): StateWords | null {
	const { readiness, now } = state;
	if (readiness?.missing !== undefined) {
		const down = readiness.missing.kind === "unreachable";
		const { sentence } = describeMissing(readiness.missing, { inSession: true });
		return { glyph: down ? GLYPH.error : GLYPH.warn, tone: down ? "error" : "warning", words: [clean(sentence)] };
	}
	if (readiness && !readiness.available) {
		const why = clean(readiness.reason).trim();
		return {
			glyph: GLYPH.warn,
			tone: "warning",
			words: [...(why ? [`route unavailable: ${why}`] : []), "route unavailable"],
		};
	}
	if (readiness?.health === "down") {
		return { glyph: GLYPH.error, tone: "error", words: [`cannot reach ${clean(readiness.connectionId)}`] };
	}
	if (
		readiness?.lastStop === "error" ||
		(state.status.phase === "ended" && state.status.summary?.stopReason === "error")
	) {
		return { glyph: GLYPH.error, tone: "error", words: ["last turn failed", "failed"] };
	}
	if (readiness?.lastStop === "no_answer") return { glyph: GLYPH.warn, tone: "warning", words: ["no answer"] };
	const operation = state.agent.contextActivity;
	if (operation && operation.completedAtMs === null) {
		const clock = formatWaitClock(Math.max(0, now - operation.startedAtMs));
		return { tone: "activity", words: contextActivityWords(operation), clock };
	}
	const background = state.background?.[0];
	if (background !== undefined) {
		const clock = formatWaitClock(Math.max(0, now - background.startedAt));
		return { tone: "activity", words: [clean(background.purpose)], clock };
	}
	const live = liveRunCounts(state.dispatchRows, now);
	// A worker that waits for an answer says so in the voice row; here it is one that runs.
	const running = live.waiting + live.running + live.unverified + live.failed + live.cancelled + live.ok;
	const shells = (state.backgroundShells ?? []).filter((shell) => shell.state === "running").length;
	const many = (count: number, word: string): string => `${count} ${word}${count === 1 ? "" : "s"}`;
	const counts = [
		...(running > 0 ? [`${many(running, "worker")} running`] : []),
		...(live.queued > 0 ? [`${live.queued} queued`] : []),
		...(shells > 0 ? [`${many(shells, "shell")} running`] : []),
	];
	if (counts.length === 0) return null;
	return { tone: "activity", words: [counts.join(` ${GLYPH.sep} `), counts[0] ?? ""] };
}

/** A turn in flight. */
function busyWords(state: FooterDashboardRenderState): StateWords {
	const { status, now } = state;
	const start =
		(status.phase === "tool_running" ? status.toolStartedAt : undefined) ?? status.phaseSince ?? status.since;
	const clock = formatWaitClock(start > 0 ? Math.max(0, now - start) : 0);
	const stop = actionKeyLabel("tui.select.cancel");
	const working = (...words: string[]): StateWords => ({ tone: "fieldValue", words, clock, stop });
	switch (status.phase) {
		case "tool_blocked":
			return { glyph: GLYPH.phaseBlocked, tone: "attention", words: ["needs approval", "approval"] };
		case "cancelling":
			return { glyph: GLYPH.cancelled, tone: "counter", words: ["stopping"], clock };
		case "retrying": {
			const count = retryCountLabel(status.retry);
			const due = status.retry?.dueAt;
			return {
				glyph: GLYPH.phaseRetry,
				tone: "warning",
				words: [count ? `retrying (${count})` : "retrying", "retrying"],
				clock: due === undefined ? clock : formatWaitClock(Math.max(0, due - now)),
				stop,
			};
		}
		case "stuck":
			return { glyph: GLYPH.warn, tone: "warning", words: ["no output", "quiet"], clock, stop };
		case "compacting": {
			const phase = state.agent.contextActivity?.phase;
			if (phase === "summarize") return working("summarizing the context", "summarizing");
			return phase === "state" ? working("saving the context", "saving") : working("compacting context", "compacting");
		}
		case "waiting_model":
			return working("waiting for model", "waiting");
		case "writing":
			return status.preparingToolCall ? working("writing a tool call", "writing") : working("writing");
		case "tool_running": {
			const name = status.tool?.toolName?.trim() ?? "tool";
			if (name === ToolNames.AskUser) {
				return { glyph: GLYPH.phaseBlocked, tone: "attention", words: ["waiting for your answer", "needs input"] };
			}
			if (name === ToolNames.Dispatch) {
				const live = activeWorkerCount(state.dispatchRows);
				const count = live > 0 ? `${live} ${live === 1 ? "worker" : "workers"}` : "workers";
				return working(`waiting for ${count}`, count);
			}
			if (status.tool?.judging === true) return working("checking permission", "checking");
			const phrase = toolActivityPhrase(clean(name));
			return working(phrase.full, phrase.short);
		}
		default:
			return working(status.phase.replace(/_/gu, " "));
	}
}

function renderState(theme: PancodeTheme, state: FooterDashboardRenderState, room: number): string {
	const busy = isMainBusy(state.status);
	const said = busy ? busyWords(state) : idleWords(state);
	if (said === null) return `${brandMark(theme)} ${wordmarkName(theme)}`;
	const moving = busy && said.glyph === undefined && continuousMotionAllowed();
	const lead =
		said.glyph !== undefined
			? theme.fg(said.tone, said.glyph)
			: moving
				? activityMark(theme, (state.now % MOTION_FLOW_MS) / MOTION_FLOW_MS)
				: brandMark(theme);
	const sep = theme.fg("separator", ` ${GLYPH.sep} `);
	const clock = said.clock === undefined ? "" : ` ${theme.fg("counter", said.clock)}`;
	const stop = said.stop ? `${sep}${theme.fg("keyboardHint", said.stop)}${theme.fg("annotation", " stops")}` : "";
	const bold = said.tone === "attention" ? { bold: true } : {};
	const paint = (words: string, time = clock): string => `${lead} ${theme.style(said.tone, words, bold)}${time}${stop}`;
	// Short of room the time goes before the key that stops the work.
	const forms = [...said.words.map((words) => paint(words)), paint(said.words.at(-1) ?? "", "")];
	const whole = forms.find((line) => visibleWidth(line) <= room);
	const line = whole ?? fitRoom(paint(said.words.at(-1) ?? ""), room);
	return busy ? appendBusyTurnHint(theme, state, line, room) : line;
}

/** Autonomy, model and context, in the widest form the width allows. The form follows the width alone. */
function renderRunsWith(theme: PancodeTheme, state: FooterDashboardRenderState, width: number, room: number): string {
	const sep = theme.fg("separator", ` ${GLYPH.sep} `);
	const autonomy = state.session.autonomy ?? "default";
	const level = state.thinking ? (thinkingRailUnit(theme, state.thinking, "word") ?? "") : "";
	const connection = state.session.connectionId ? clean(state.session.connectionId) : "";
	const id = clean(state.session.modelId ?? state.session.connection ?? "no model");
	const once = state.session.hasSessionRoute === true ? theme.fg("accent", " this session") : "";
	const context = contextOccupancyFrom(state);
	const line = (form: { wide: boolean; level: boolean; model: number; ctx: boolean }): string =>
		[
			autonomy === "yolo"
				? theme.style("warning", "YOLO", { bold: true })
				: autonomy !== "default"
					? theme.fg("fieldValue", clean(autonomy))
					: form.wide
						? theme.fg("annotation", "asks first")
						: "",
			[
				form.wide && connection ? theme.fg("annotation", `${connection}/`) : "",
				theme.fg("modelIdentity", elideModelId(id, form.model)),
				form.level && level ? ` ${level}` : "",
				form.level ? once : "",
			].join(""),
			contextRailUnit(context, theme, { bar: 0, pair: width >= 140, prefix: form.ctx }),
		]
			.filter(Boolean)
			.join(sep);
	const forms = [
		{ wide: width >= 112, level: true, model: 64, ctx: true },
		{ wide: false, level: true, model: 64, ctx: true },
		{ wide: false, level: true, model: 24, ctx: true },
		{ wide: false, level: false, model: 24, ctx: false },
		{ wide: false, level: false, model: MODEL_ID_MIN_CELLS, ctx: false },
	];
	const painted = forms.map(line);
	return painted.find((form) => visibleWidth(form) <= room) ?? fitRoom(painted.at(-1) ?? "", room);
}

/** What rides at the voice row's right end while there is room: an extension's own line, then work that is not a turn. */
function renderAside(theme: PancodeTheme, state: FooterDashboardRenderState, room: number): string {
	const sep = theme.fg("separator", ` ${GLYPH.sep} `);
	const board = state.agent.taskBoard ? taskBoardCounts(state.agent.taskBoard) : null;
	const queued = state.keyHintFacts?.queued ?? 0;
	const queueKey = actionKeyLabel("pancode.queue.open");
	const loops = state.loops?.length ?? 0;
	const parts = [
		...(state.extensionFacts ?? []).map((fact) => extensionFactLine(theme, fact, room)),
		queued > 0 ? theme.fg("notice", `${queued} queued${queueKey ? ` ${GLYPH.sep} ${queueKey}` : ""}`) : "",
		board && board.open > 0 ? theme.fg("annotation", `tasks ${board.completed}/${board.total}`) : "",
		loops > 0 ? theme.fg("annotation", `${loops} loop${loops === 1 ? "" : "s"}`) : "",
		state.updateHint ? theme.fg("annotation", clean(state.updateHint)) : "",
	].filter(Boolean);
	let line = "";
	for (const part of parts) {
		const next = line ? `${line}${sep}${part}` : part;
		if (visibleWidth(next) > room) break;
		line = next;
	}
	return line;
}

/** The one place PanCode speaks. */
function renderVoice(theme: PancodeTheme, state: FooterDashboardRenderState, width: number): string {
	const inner = edgeRoom(width);
	const sep = theme.fg("separator", ` ${GLYPH.sep} `);
	const row = (left: string, right = ""): string => edgeRow(theme, left, right, width, false);
	const keyContext = state.keyContext ?? "idle";
	const composer = state.composer ?? null;
	const { alerts, feedback } = collectFooterAlerts(state, width, {
		surfaceOwnsKeys: keyContext === "surface" || state.approvalDocked === true,
	});
	const first = alerts[0];
	const now = first?.kind === "urgent" || first?.kind === "voice";
	const detailKey = actionKeyLabel("pancode.status.toggle");
	// An answer to the key just pressed comes before a notice that was already there.
	if (feedback !== undefined && !now) return row(theme.fg("fieldValue", fitNoticeWords(clean(feedback.text), inner)));
	const newest = state.scrolledBack === true ? actionKeyLabel("tui.altScreen.bottom") : null;
	const place = [composer?.place ?? "", newest ? theme.fg("keyboardHint", `${newest} newest`) : ""]
		.filter(Boolean)
		.join(sep);
	// The keys a card, a menu or an addressed draft answers now come before a notice, which waits at the row's end.
	if (composer?.owns === true && composer.text && !now) {
		const waiting = alerts.length > 0 ? theme.fg("keyboardHint", `${detailKey ?? ""} +${alerts.length}`.trim()) : "";
		return row(composer.text, place || waiting);
	}
	if (first !== undefined) {
		const lead = first.glyph === null ? "" : `${theme.fg(first.tone, first.glyph)} `;
		const dismiss = first.notice && width >= 80 ? state.dismissKeyLabel?.split(/ [·|.] /u).at(-1) : undefined;
		const cut = first.more || visibleWidth(first.text) > inner - 40;
		const keys = [
			first.key ?? "",
			alerts.length > 1 ? `${detailKey ?? ""} +${alerts.length - 1}`.trim() : cut && detailKey ? `${detailKey} all` : "",
			dismiss && !dismiss.startsWith("unbound") ? `${dismiss} dismiss` : "",
		].filter(Boolean);
		// While someone dictates, the words heard so far stand beside the key that takes them.
		const heard = first.kind === "voice" ? (composer?.text ?? "") : "";
		const right = heard || place || (keys.length > 0 ? theme.fg("keyboardHint", keys.join(` ${GLYPH.sep} `)) : "");
		const room = inner - visibleWidth(lead) - (right ? visibleWidth(right) + 2 : 0);
		const text = fitNoticeWords(first.text, Math.max(12, room));
		return row(`${lead}${theme.fg(first.glyph === null ? first.tone : "notice", text)}`, right);
	}
	const hint =
		state.workspaceLine ?? footerKeyHint(state.now, width <= NARROW_CELLS, inner, keyContext, state.keyHintFacts) ?? "";
	const left = theme.fg("keyboardHint", hint);
	return row(left, place || renderAside(theme, state, Math.max(0, inner - visibleWidth(left) - 2)));
}

/** The bottom edge at this width: the state row, then the voice row. */
export function renderFooterRows(
	state: FooterDashboardRenderState,
	width: number,
	themeOverride?: PancodeTheme,
): readonly [string, string] {
	const cells = Math.max(1, Math.floor(width));
	const theme = onRaisedTheme(themeOverride ?? pancodeTheme());
	const inner = edgeRoom(cells);
	// The left end keeps this much whatever it says, so the right end never shifts with the words beside it.
	const stateRoom = Math.max(Math.min(inner, 24), Math.floor(inner * 0.42));
	const runsWith = renderRunsWith(theme, state, cells, Math.max(4, inner - stateRoom - 2));
	const left = renderState(theme, state, Math.max(4, inner - visibleWidth(runsWith) - 2));
	return [edgeRow(theme, left, runsWith, cells), renderVoice(theme, state, cells)];
}
