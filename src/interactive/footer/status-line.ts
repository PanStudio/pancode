// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
/**
 * Hybrid B->A bottom-anchored status line renderer.
 *
 * Renders the calm 1-to-2-row default bottom chrome over `FooterDashboardRenderState`
 * (projected from `HarnessFactsSnapshot`):
 *   - Dedicated 1-row alert bar above Row 1 only when a live alert exists.
 *   - Compact busy: 1 plain live-work row + 1 `raisedSurface` identity/context/model row (<= 2 rows).
 *   - Standard / detailed (deck closed): 1 `raisedSurface` status bar + 1 key/whisper row.
 *   - Slimmed anchor bar mode (`deckOpen === true`): 1 `raisedSurface` bar with workspace + keys + fold.
 *
 * Uses zero inline keycaps beside facts, keeps absence silent at compact and standard,
 * uses `GLYPH.sep` and `GLYPH.rail` for ASCII parity, and memoizes by width x tier x revision.
 */

import { formatElapsed, formatWaitClock } from "../../core/format-time.js";
import { SURFACE_GLYPH } from "../../core/glyphs.js";
import { presentationTier, type TierPolicy, tierPolicy, tierRevision } from "../../core/presentation-tier.js";
import { asciiOnly } from "../../core/terminal-preferences.js";
import { ToolNames } from "../../core/tool-names.js";
import { describeMissing } from "../../domains/install/setup-status.js";
import { autonomyWindowReadout } from "../../domains/safety/autonomy-readout.js";
import type { AutonomyStatus } from "../../domains/safety/autonomy-window.js";
import { focusTask, taskBoardCounts } from "../../domains/session/task-board.js";
import { getKeybindings, stripTerminalSequences, truncateToWidth, visibleWidth } from "../../engine/tui.js";
import { callActionVerb, sanitizeCallTargetText } from "../../lib/call-target/call-target.js";
import { redactSecretString } from "../../lib/secrets/redaction.js";
import { tokensPerSecondText } from "../../session-control/assistant-generation-timing.js";
import { ordinal } from "../../session-control/retry-status-text.js";
import type { RetryOverlay } from "../../session-control/status-types.js";
import type { DispatchBoardRow } from "../dispatch-row-model.js";
import { ACTIVE_DISPATCH_STATUSES } from "../footer-panel.js";
import type { HarnessRouteReadinessData } from "../harness-facts.js";
import { actionKeyLabel, formatKeyLabel } from "../keybinding-manager.js";
import { continuousMotionAllowed, MOTION_FLOW_MS } from "../motion.js";
import { routeWeeklyQuota } from "../quota-view.js";
import { displacedLoopAlertText } from "../renderers/loop-rail.js";
import type { AgentStatus } from "../status/index.js";
import {
	activityMark,
	GLYPH,
	onRaisedTheme,
	type PancodeTheme,
	type PancodeToken,
	paintBrandShimmer,
	paintRaisedSurfaceRow,
	pancodeTheme,
} from "../theme/index.js";
import { fitPathLabel } from "../theme/labels.js";
import { skinEpoch } from "../theme/tokens.js";
import { type ContextOccupancyFacts, contextRailUnit, thinkingRailUnit } from "./context-rail.js";
import type { FooterDashboardRenderState } from "./dashboard.js";
import { extensionFactLine, extensionFactsKey } from "./extension-facts.js";
import { liveRunCounts } from "./fleet-band.js";
import { footerKeyHint } from "./key-hints.js";
import { type Notification, notificationGlyph, notificationToken, topNotification } from "./notifications.js";

/** Terminal rows under this are height class H1, reducing every tier to the status bar plus urgent/error alerts. */
const FOOTER_H1_ROWS = 20;
/** Measured cells under this are width class W1, reducing every tier to the status bar plus urgent/error alerts. */
const FOOTER_W1_CELLS = 44;
/** At or under this width the key row keeps immediate controls only. */
const FOOTER_NARROW_CELLS = 60;
/** Below this width `default` autonomy drops from Row 1. */
const AUTONOMY_DEFAULT_MIN_COLS = 96;
/** From this width, Row 1 keeps the `<connection> · ` prefix and elided `~/…/` or `<parent>/<dir>` cwd. */
const ROUTE_CONNECTION_MIN_COLS = 112;
/** Minimum alert text cells kept before right-aligned `+N` / dismiss keys ride along (copy.md §11). */
const ALERT_MIN_CELLS_WIDE = 36;
const ALERT_MIN_CELLS_MID = 28;
/** Minimum room left on Row 2 before a right-aligned task/loop segment joins. */
const ROW2_RIGHT_MIN_COLS = 24;
/** Minimum model id width preserved when eliding. */
const MODEL_ID_MIN_CELLS = 12;
/** A yolo window with less than this left escalates to an alert row. */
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

/** The status bar's context unit forms, widest first. */
const CONTEXT_FORMS = {
	bar: { bar: 6, pair: false },
	bare: { bar: 0, pair: false },
	percent: { bar: 0, pair: false, prefix: false },
} as const;

/** Format left identity for Unicode (`default · dir · branch*`) vs ASCII (`default  dir (branch*)`). */
function formatIdentity(autonomyText: string, cwdText: string, branchText: string, sep: string): string {
	const cwdPlain = stripTerminalSequences(cwdText).trim();
	const branchPlain = stripTerminalSequences(branchText).replace(/\*$/u, "").trim();
	const effectiveCwd = cwdPlain.length > 0 && cwdPlain === branchPlain ? "" : cwdText;
	if (asciiOnly()) {
		const loc =
			effectiveCwd && branchText
				? `${effectiveCwd} (${branchText})`
				: effectiveCwd || (branchText ? `(${branchText})` : "");
		return [autonomyText, loc].filter(Boolean).join("  ");
	}
	return [autonomyText, effectiveCwd, branchText].filter(Boolean).join(sep);
}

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

/** Maximum full path length shown verbatim at >= 112 cols before preferring `~/…/<parent>/<dir>`. */
const CWD_FULL_MAX_CELLS = 24;

/** Candidate cwd forms from fullest to basename (`full`: ~/…/parent/dir; `parent`: parent/dir; `base`: dir). */
function pathForms(path: string, style: "full" | "parent" | "base"): string[] {
	const parts = path.split("/");
	const root = parts[0] === "~" ? "~/" : parts[0] === "" ? "/" : "";
	const segments = parts.slice(root === "" ? 0 : 1).filter((part) => part.length > 0);
	const lead = `${root}${GLYPH.ellipsis}/`;
	const forms: string[] = [];
	if (style === "full") {
		const twoSegmentElided = segments.length > 2 ? `${lead}${segments.slice(-2).join("/")}` : null;
		if (visibleWidth(path) <= CWD_FULL_MAX_CELLS) forms.push(path);
		if (twoSegmentElided !== null) forms.push(twoSegmentElided);
		if (visibleWidth(path) > CWD_FULL_MAX_CELLS && twoSegmentElided === null) {
			forms.push(fitPathLabel(path, CWD_FULL_MAX_CELLS));
		}
	}
	if ((style === "full" || style === "parent") && segments.length >= 2) {
		forms.push(segments.slice(-2).join("/"));
	}
	const base = segments.at(-1);
	if (base !== undefined) forms.push(base);
	if (forms.length === 0) forms.push(path);
	return [...new Set(forms)];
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

/** Concise phase/command phrase for Row 1 (and compact busy Row 1 / Work island). */
function renderPhaseSegment(
	theme: PancodeTheme,
	state: FooterDashboardRenderState,
	width: number,
	room: number,
): string {
	const phase = renderPhaseText(theme, state, width, room);
	if (!isMainBusy(state.status) || state.status.phase === "tool_blocked") return phase;
	if (state.status.phase === "tool_running" && state.status.tool?.toolName?.trim() === ToolNames.AskUser) return phase;
	return appendBusyTurnHint(theme, state, phase, room);
}

function renderPhaseText(theme: PancodeTheme, state: FooterDashboardRenderState, width: number, room: number): string {
	const status = state.status;
	const now = state.now;
	const sep = theme.fg("separator", ` ${GLYPH.sep} `);
	const busy = isMainBusy(status);

	if (!busy) {
		const readiness: HarnessRouteReadinessData | null | undefined = state.readiness;
		if (readiness?.missing !== undefined) {
			const down = readiness.missing.kind === "unreachable";
			const token = down ? "error" : "warning";
			const { sentence } = describeMissing(readiness.missing, { inSession: true });
			return fitRoom(`${theme.fg(token, down ? GLYPH.error : GLYPH.warn)} ${theme.fg(token, clean(sentence))}`, room);
		}
		if (readiness && !readiness.available) {
			const why = clean(readiness.reason).trim();
			const base = width >= 96 ? "route unavailable" : "unavailable";
			const label =
				why.length > 0 && room >= visibleWidth(base) + 4 + Math.min(12, visibleWidth(why)) ? `${base}: ${why}` : base;
			return fitRoom(`${theme.fg("warning", GLYPH.warn)} ${theme.fg("warning", label)}`, room);
		}
		if (readiness?.health === "down") {
			return fitRoom(
				`${theme.fg("error", GLYPH.error)} ${theme.fg("error", `cannot reach ${clean(readiness.connectionId)}`)}`,
				room,
			);
		}
		if (readiness?.lastStop === "error" || (status.phase === "ended" && status.summary?.stopReason === "error")) {
			return fitRoom(
				`${theme.fg("error", GLYPH.error)} ${theme.fg("error", width >= 96 ? "last turn failed" : "failed")}`,
				room,
			);
		}
		if (readiness?.lastStop === "no_answer") {
			return fitRoom(`${theme.fg("warning", GLYPH.warn)} ${theme.fg("warning", "no answer")}`, room);
		}
		const bg = state.background?.[0];
		if (bg !== undefined) {
			const elapsed = width >= 80 ? formatElapsed(Math.max(0, now - bg.startedAt)) : "";
			const tail = elapsed ? `${sep}${theme.fg("counter", elapsed)}` : "";
			return fitRoom(`${theme.fg("activity", GLYPH.running)} ${theme.fg("activity", clean(bg.purpose))}${tail}`, room);
		}
		// The same live runs the Fleet band counts, a plan as one run, whether or not the band shows: hiding the count
		// beside a visible band left the footer reading `✓ ready` alone while a plan ran.
		const live = liveRunCounts(state.dispatchRows, now);
		const running = live.running + live.unverified + live.failed + live.cancelled + live.ok;
		const counts = [
			...(live.waiting > 0
				? [`${theme.fg("attention", SURFACE_GLYPH.waiting)} ${theme.fg("activity", `${live.waiting} waiting`)}`]
				: []),
			...(running > 0 ? [theme.fg("activity", `${GLYPH.running} ${running} running`)] : []),
			...(live.queued > 0 ? [theme.fg("activity", `${GLYPH.queued} ${live.queued} queued`)] : []),
		];
		const docked = state.approvalDocked === true;
		if (counts.length > 0) {
			const countText = counts.join(sep);
			if (docked) return fitRoom(countText, room);
			const withReady = `${theme.fg("success", `${GLYPH.ok} ready`)}${sep}${countText}`;
			if (visibleWidth(withReady) <= room) return withReady;
			return fitRoom(countText, room);
		}
		// A healthy idle session says nothing: a bare `ready` beside the composer read as noise, not news.
		return "";
	}

	const start =
		(status.phase === "tool_running" ? status.toolStartedAt : undefined) ?? status.phaseSince ?? status.since;
	const clock = formatWaitClock(start > 0 ? Math.max(0, now - start) : 0);
	const shimmerAllowed = continuousMotionAllowed();
	const shimmerPhase = (((now % MOTION_FLOW_MS) + MOTION_FLOW_MS) % MOTION_FLOW_MS) / MOTION_FLOW_MS;
	const spin = activityMark(theme, shimmerPhase);
	const withClock = (
		lead: string,
		subject: string,
		options?: { token?: PancodeToken; shortSubject?: string; compactClockSep?: boolean; shimmer?: boolean },
	): string => {
		const token = options?.token ?? "fieldValue";
		const clockSep = options?.compactClockSep === true && width < 80 ? " " : sep;
		const tail = `${clockSep}${theme.fg("counter", clock)}`;
		const overhead = visibleWidth(lead) + 1 + visibleWidth(tail);
		const subjectRoom = Math.max(4, room - overhead);
		const chosen = options?.shortSubject && visibleWidth(subject) > subjectRoom ? options.shortSubject : subject;
		const fitted = truncateToWidth(chosen, subjectRoom, GLYPH.ellipsis, false);
		// Shimmer only the active phase phrase at constant weight; elapsed clock and cancel hints stay static.
		const paintedSubject =
			options?.shimmer !== false && shimmerAllowed
				? paintBrandShimmer(theme, fitted, shimmerPhase, token)
				: theme.fg(token, stripTerminalSequences(fitted));
		return `${lead} ${paintedSubject}${tail}`;
	};

	switch (status.phase) {
		case "tool_blocked":
			return `${theme.fg("attention", GLYPH.phaseBlocked)} ${theme.style("decisionCue", width >= 96 ? "needs approval" : "approval", { bold: true })}`;
		case "cancelling":
			return withClock(theme.fg("counter", GLYPH.cancelled), "canceling", { token: "counter", shimmer: false });
		case "retrying": {
			const count = retryCountLabel(status.retry);
			const left = status.retry?.dueAt !== undefined ? formatWaitClock(Math.max(0, status.retry.dueAt - now)) : clock;
			const label = width < 80 ? (count ? `retry ${count}` : "retry") : count ? `retrying (${count})` : "retrying";
			const tail = `${sep}${theme.fg("counter", left)}`;
			return fitRoom(`${theme.fg("warning", GLYPH.phaseRetry)} ${theme.fg("warning", label)}${tail}`, room);
		}
		case "stuck":
			return withClock(theme.fg("warning", GLYPH.warn), width >= 80 ? "no output" : "quiet", {
				token: "warning",
				shortSubject: "quiet",
				compactClockSep: true,
				shimmer: false,
			});
		case "preparing":
			return withClock(spin, "preparing");
		case "compacting": {
			const phase =
				state.agent.contextActivity && "phase" in state.agent.contextActivity
					? (state.agent.contextActivity as { phase?: string }).phase
					: undefined;
			const word =
				phase === "summarize"
					? "summarizing"
					: phase === "state"
						? "saving"
						: width >= 96
							? "compacting context"
							: "compacting";
			return withClock(spin, word, { shortSubject: "compacting" });
		}
		case "waiting_model":
			return withClock(spin, width >= 96 ? "waiting for model" : "waiting", { shortSubject: "waiting" });
		case "thinking":
			return withClock(spin, "thinking");
		case "writing":
			return withClock(spin, status.preparingToolCall ? "receiving arguments" : "writing", { shortSubject: "writing" });
		case "tool_running": {
			const tool = status.tool;
			const name = tool?.toolName?.trim() ?? "tool";
			if (name === ToolNames.AskUser) {
				return `${theme.fg("attention", GLYPH.phaseBlocked)} ${theme.style("decisionCue", width >= 80 ? "needs input" : "input", { bold: true })}`;
			}
			if (name === ToolNames.Dispatch) {
				const live = activeWorkerCount(state.dispatchRows);
				const count = live > 0 ? `${live} ${live === 1 ? "worker" : "workers"}` : "workers";
				return withClock(spin, width >= ROUTE_CONNECTION_MIN_COLS ? `waiting for ${count}` : count, {
					shortSubject: count,
				});
			}
			if (tool?.judging === true) return withClock(spin, "checking permission", { shortSubject: "checking" });
			const phrase = toolActivityPhrase(clean(name));
			return withClock(spin, phrase.full, { shortSubject: phrase.short, compactClockSep: true });
		}
		default:
			return withClock(spin, status.phase.replace(/_/gu, " "));
	}
}

/** YOLO belongs on the composer; the deck keeps the full confinement readout. */
function renderAutonomySegment(
	theme: PancodeTheme,
	state: FooterDashboardRenderState,
	width: number,
	short: boolean,
): { text: string; required: boolean } {
	const autonomy = state.session.autonomy ?? "default";
	if (autonomy === "yolo") {
		return { text: "", required: false };
	}
	if (autonomy !== "default") {
		return { text: theme.fg("annotation", clean(autonomy)), required: true };
	}
	if (width < AUTONOMY_DEFAULT_MIN_COLS || short) return { text: "", required: false };
	return { text: theme.fg("annotation", "autonomy default"), required: false };
}

function renderBranchSegment(theme: PancodeTheme, state: FooterDashboardRenderState): string {
	if (state.workspace.branchPending) return "";
	const unnamed = state.workspace.detachedAt !== undefined ? `detached at ${state.workspace.detachedAt}` : "";
	const branch = clean(state.workspace.branch ?? unnamed);
	if (branch === "") return "";
	const dirty =
		state.workspace.dirty === true && (state.workspace.branch != null || state.workspace.detachedAt !== undefined);
	return dirty ? `${theme.fg("branch", branch)}${theme.fg("warning", "*")}` : theme.fg("branch", branch);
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

function renderModelSegment(
	theme: PancodeTheme,
	state: FooterDashboardRenderState,
	includeConnection: boolean,
	maxModelCells: number,
): string {
	const model = state.session.modelId ? clean(state.session.modelId) : null;
	const connection = state.session.connectionId ? clean(state.session.connectionId) : null;
	const rawId = model ?? clean(state.session.connection ?? "not configured");
	const fittedModel = elideModelId(rawId, maxModelCells);
	const paintedModel = theme.fg("modelIdentity", fittedModel);
	const dataWord = state.session.dataClassWord ? clean(state.session.dataClassWord) : null;
	const dataMark = dataWord ? `${theme.fg("separator", ` ${GLYPH.sep} `)}${theme.fg("annotation", dataWord)}` : "";
	const sessionMark = state.session.hasSessionRoute === true ? theme.fg("accent", " [session]") : "";
	// Session marker precedes the data class so narrow-width truncation drops the class first (#50).
	if (includeConnection && model !== null && connection) {
		return `${theme.fg("footerIdentity", connection)}${theme.fg("separator", ` ${GLYPH.sep} `)}${paintedModel}${sessionMark}${dataMark}`;
	}
	return `${paintedModel}${sessionMark}${dataMark}`;
}

export type FooterClickAction =
	| { readonly kind: "dismiss-alert" }
	| { readonly kind: "autonomy" }
	| { readonly kind: "workers" }
	| { readonly kind: "context" }
	| { readonly kind: "thinking" }
	| { readonly kind: "model" }
	| { readonly kind: "toggle-deck" }
	| { readonly kind: "actions-menu" }
	| { readonly kind: "panel"; readonly panel: "chat" | "agents" | "tasks" | "board" | "views" }
	| { readonly kind: "hub" }
	| { readonly kind: "style" }
	| { readonly kind: "panes" }
	| { readonly kind: "shell" }
	| { readonly kind: "help" }
	| { readonly kind: "deck-tab"; readonly tab: "details" | "fleet" | "context" | "decisions" }
	| { readonly kind: "deck-promote" }
	| { readonly kind: "deck-close" };

export interface FooterHitSpan {
	readonly row: number;
	readonly start: number;
	readonly end: number;
	readonly action: FooterClickAction;
}

/** One step of the status bar's progressive shedding. */
interface StatusBarPlan {
	connection: boolean;
	autonomy: "full" | "short" | "none";
	/** -1 omits the cwd. */
	cwdIndex: number;
	branch: boolean;
	workers: boolean;
	think: "marks" | "word" | "none";
	ctx: "bar" | "bare" | "percent" | "none";
	modelMax: number;
	feedbackMax?: number;
}

interface SegmentSpan {
	readonly text: string;
	readonly action?: FooterClickAction;
}

interface MeasuredSegmentSpan extends SegmentSpan {
	readonly width: number;
}

function joinSegmentsWithHits(
	segments: ReadonlyArray<SegmentSpan>,
	sep: string,
	baseCol: number,
	row: number,
	maxCol: number,
): { readonly text: string; readonly hits: FooterHitSpan[] } {
	const sepW = visibleWidth(sep);
	const hits: FooterHitSpan[] = [];
	let col = baseCol;
	let out = "";
	for (let i = 0; i < segments.length; i += 1) {
		const seg = segments[i];
		if (!seg || seg.text.length === 0) continue;
		if (out.length > 0) {
			out += sep;
			col += sepW;
		}
		const w = visibleWidth(seg.text);
		if (seg.action !== undefined && col < maxCol) {
			hits.push({ row, start: col, end: Math.min(maxCol, col + w), action: seg.action });
		}
		out += seg.text;
		col += w;
	}
	return { text: out, hits };
}

/** Build the `raisedSurface` status bar (Row 1 in standard/detailed and compact idle; Row 2 in compact busy). */
function renderStatusBar(
	baseTheme: PancodeTheme,
	state: FooterDashboardRenderState,
	width: number,
	policy: TierPolicy,
	options: { compactKeysDoor: boolean; inlineFeedback?: Notification | undefined },
): { readonly line: string; readonly hits: FooterHitSpan[] } {
	const theme = onRaisedTheme(baseTheme);
	const leftPad = width >= 4 ? 1 : 0;
	const innerWidth = width >= 4 ? width - 2 : width;
	const sep = theme.fg("separator", ` ${GLYPH.sep} `);
	const railSep = theme.fg("separator", ` ${GLYPH.rail} `);
	const isCompact = !policy.hintRow;
	const busy = isMainBusy(state.status);
	const survival = width < FOOTER_W1_CELLS;

	// Build right side candidates matching copy.md §3 step-downs:
	// - standard/detailed idle: 120+ marks+connection, 96 marks, 80 word, 60 ctx-bar only
	// - standard/detailed busy: 120+ connection (no thinking), 96/80 ctx-bar (no thinking), 60 percent-only (no `ctx `)
	// - compact (idle & busy Row 2): 120+/96 word, 80 ctx-bar only, 60 percent-only (no `ctx `)
	const contextFacts = contextOccupancyFrom(state);
	const thinking = state.thinking;
	const hasThinking =
		thinking !== undefined && !thinking.quiet && (thinking.hasLevels || thinking.note !== undefined) && !survival;
	const initialThink: "marks" | "word" | "none" = !hasThinking
		? "none"
		: isCompact
			? width >= 96
				? "word"
				: "none"
			: busy
				? "none"
				: width >= 96
					? "marks"
					: width >= 80
						? "word"
						: "none";
	// Each rail unit is built at most once across the shedding plans below.
	const ctxUnits: Partial<Record<"bar" | "bare" | "percent", { text: string; width: number }>> = {};
	const thinkUnits: Partial<Record<"marks" | "word", { text: string; width: number } | null>> = {};
	const modelUnits = new Map<string, { text: string; width: number }>();
	const feedbackUnits = new Map<number, { text: string; width: number }>();
	const leftUnits = new Map<string, { readonly text: string; readonly width: number; readonly autonomyWidth: number }>();
	const autonomyUnits: Partial<Record<"full" | "short", { text: string; required: boolean; width: number }>> = {};
	const initialCtx: "bar" | "bare" | "percent" | "none" = survival
		? "none"
		: width < 80 && (isCompact || busy)
			? "percent"
			: "bar";
	const rightSep = isCompact ? sep : railSep;
	const rightSepWidth = visibleWidth(rightSep);
	const doorReserve = options.compactKeysDoor ? rightSepWidth + 1 : 0;
	const feedbackText = options.inlineFeedback ? clean(options.inlineFeedback.text) : null;
	const compactWorkspace =
		isCompact && feedbackText === null && state.workspaceLine?.trim() ? state.workspaceLine.trim() : null;

	// Collapsed clickable worker pill (`● N`) when active workers exist and the fleet board/band isn't already open.
	const liveWorkers =
		!survival && state.fleetBoardOpen !== true && state.fleetBandVisible !== true
			? activeWorkerCount(state.dispatchRows)
			: 0;
	const workerChip = liveWorkers > 0 ? theme.fg("activity", `${GLYPH.running} ${liveWorkers}`) : "";
	const workerChipWidth = workerChip ? visibleWidth(workerChip) : 0;
	const helpChip = options.compactKeysDoor ? theme.fg("keyboardHint", "?") : "";
	const helpChipWidth = helpChip ? visibleWidth(helpChip) : 0;
	const deckGlyph = asciiOnly() ? (state.deckOpen === true ? "v" : "^") : state.deckOpen === true ? "▾" : "▴";
	const menuGlyph = asciiOnly() ? "=" : "≡";
	const deckChip = theme.fg("keyboardHint", deckGlyph);
	const menuChip = theme.fg("keyboardHint", menuGlyph);
	const deckChipWidth = visibleWidth(deckChip);
	const menuChipWidth = visibleWidth(menuChip);
	const controlsWidth = deckChipWidth + 1 + menuChipWidth;
	const controlsStr = `${deckChip} ${menuChip}`;

	const getModelUnit = (connection: boolean, modelMax: number): { text: string; width: number } => {
		const key = `${connection ? 1 : 0}:${modelMax}`;
		let hit = modelUnits.get(key);
		if (hit === undefined) {
			const text = renderModelSegment(theme, state, connection, modelMax);
			hit = { text, width: visibleWidth(text) };
			modelUnits.set(key, hit);
		}
		return hit;
	};
	const getFeedbackUnit = (maxCells: number): { text: string; width: number } | null => {
		if (!feedbackText && !compactWorkspace) return null;
		let hit = feedbackUnits.get(maxCells);
		if (hit === undefined) {
			const text =
				feedbackText !== null
					? formatCalmFeedback(theme, feedbackText, maxCells)
					: compactWorkspace !== null
						? truncateToWidth(compactWorkspace, maxCells, GLYPH.ellipsis, false)
						: "";
			hit = { text, width: visibleWidth(text) };
			feedbackUnits.set(maxCells, hit);
		}
		return hit;
	};

	const buildRightData = (
		cfg: Pick<StatusBarPlan, "workers" | "ctx" | "think" | "connection" | "modelMax" | "feedbackMax">,
	): { readonly mainSegments: MeasuredSegmentSpan[]; readonly mainWidth: number; readonly rightWidth: number } => {
		const mainSegments: MeasuredSegmentSpan[] = [];
		let mainWidth = 0;
		const pushMain = (seg: MeasuredSegmentSpan): void => {
			if (seg.text.length === 0) return;
			if (mainSegments.length > 0) mainWidth += rightSepWidth;
			mainSegments.push(seg);
			mainWidth += seg.width;
		};
		if ((feedbackText || compactWorkspace) && (cfg.feedbackMax ?? 0) > 0) {
			const fb = getFeedbackUnit(cfg.feedbackMax ?? 24);
			if (fb !== null) pushMain({ text: fb.text, width: fb.width });
		} else {
			if (cfg.workers && workerChip) {
				pushMain({ text: workerChip, width: workerChipWidth, action: { kind: "workers" } });
			}
			const { ctx, think } = cfg;
			if (ctx !== "none") {
				let ctxUnit = ctxUnits[ctx];
				if (ctxUnit === undefined) {
					const ctxText = contextRailUnit(contextFacts, theme, CONTEXT_FORMS[ctx]);
					ctxUnit = { text: ctxText, width: ctxText ? visibleWidth(ctxText) : 0 };
					ctxUnits[ctx] = ctxUnit;
				}
				if (ctxUnit.text) pushMain({ text: ctxUnit.text, width: ctxUnit.width, action: { kind: "context" } });
			}
			if (think !== "none" && thinking !== undefined) {
				let thinkUnit = thinkUnits[think];
				if (thinkUnit === undefined) {
					const thinkText = thinkingRailUnit(theme, thinking, think);
					thinkUnit = thinkText ? { text: thinkText, width: visibleWidth(thinkText) } : null;
					thinkUnits[think] = thinkUnit;
				}
				if (thinkUnit !== null) pushMain({ text: thinkUnit.text, width: thinkUnit.width, action: { kind: "thinking" } });
			}
		}
		const model = getModelUnit(cfg.connection, cfg.modelMax);
		pushMain({ text: model.text, width: model.width, action: { kind: "model" } });
		if (options.compactKeysDoor) {
			pushMain({ text: helpChip, width: helpChipWidth, action: { kind: "help" } });
		}
		const rightWidth = mainSegments.length > 0 ? mainWidth + 1 + controlsWidth : controlsWidth;
		return { mainSegments, mainWidth, rightWidth };
	};

	const cwdStyle = width >= ROUTE_CONNECTION_MIN_COLS ? (isCompact ? "parent" : "full") : "base";
	const cwdList = pathForms(clean(state.workspace.cwd), cwdStyle);
	const branch = renderBranchSegment(theme, state);
	const dropCwdFirst = width < 80 && branch !== "" && (isCompact || busy);

	const getAutonomyUnit = (shortForm: boolean): { text: string; required: boolean; width: number } => {
		const slot = shortForm ? "short" : "full";
		let hit = autonomyUnits[slot];
		if (hit === undefined) {
			const raw = renderAutonomySegment(theme, state, width, shortForm);
			hit = { text: raw.text, required: raw.required, width: raw.text ? visibleWidth(raw.text) : 0 };
			autonomyUnits[slot] = hit;
		}
		return hit;
	};

	const buildLeftData = (
		cfg: Pick<StatusBarPlan, "autonomy" | "cwdIndex" | "branch">,
	): { readonly text: string; readonly width: number; readonly autonomyWidth: number } => {
		const key = `${cfg.autonomy}:${cfg.cwdIndex}:${cfg.branch ? 1 : 0}`;
		const cached = leftUnits.get(key);
		if (cached !== undefined) return cached;
		const auto = getAutonomyUnit(cfg.autonomy !== "full");
		const autoText = auto.text && (cfg.autonomy !== "none" || auto.required) ? auto.text : "";
		const chosenCwd = cfg.cwdIndex >= 0 ? cwdList[Math.min(cfg.cwdIndex, cwdList.length - 1)] : undefined;
		const cwdText = chosenCwd ? theme.fg("workspacePath", chosenCwd) : "";
		const branchText = cfg.branch ? branch : "";
		const text = formatIdentity(autoText, cwdText, branchText, sep);
		const built = {
			text,
			width: text ? visibleWidth(text) : 0,
			autonomyWidth: autoText ? auto.width : 0,
		};
		leftUnits.set(key, built);
		return built;
	};

	const includeConnection = !isCompact && width >= ROUTE_CONNECTION_MIN_COLS;
	// Try progressive shedding plans until left + gap(2) + right <= innerWidth.
	const firstCwd = dropCwdFirst ? -1 : 0;
	const elidedCwd = dropCwdFirst ? -1 : Math.min(1, Math.max(0, cwdList.length - 1));
	const lastCwd = dropCwdFirst ? -1 : Math.max(0, cwdList.length - 1);
	const controlsReserve = controlsWidth + 1;
	const markOnlyModelMax = Math.max(MODEL_ID_MIN_CELLS, innerWidth - doorReserve - controlsReserve);
	const inlineText = feedbackText ?? compactWorkspace;
	const inlineWidth = inlineText ? visibleWidth(inlineText) : 0;
	const fbFull = inlineWidth > 0 ? Math.min(40, inlineWidth) : 0;
	const fbShort = inlineWidth > 0 ? Math.min(24, inlineWidth) : 0;
	const stepThink = (target: "marks" | "word" | "none"): "marks" | "word" | "none" => {
		if (initialThink === "none" || target === "none") return "none";
		if (initialThink === "word" || target === "word") return "word";
		return "marks";
	};
	const stepCtx = (target: "bar" | "bare" | "percent" | "none"): "bar" | "bare" | "percent" | "none" => {
		const rank = { bar: 3, bare: 2, percent: 1, none: 0 } as const;
		return rank[initialCtx] <= rank[target] ? initialCtx : target;
	};
	// Elide long cwd paths (`~/…/<parent>/<dir>`, then `<dir>`) BEFORE dropping `<connection>` at >= 112 cols.
	const wide: StatusBarPlan = {
		connection: includeConnection,
		autonomy: "full",
		cwdIndex: firstCwd,
		branch: true,
		workers: liveWorkers > 0,
		think: stepThink("marks"),
		ctx: stepCtx("bar"),
		modelMax: 60,
		feedbackMax: fbFull,
	};
	const narrow: StatusBarPlan = {
		...wide,
		connection: false,
		autonomy: "none",
		cwdIndex: lastCwd,
		think: "none",
		modelMax: 24,
		feedbackMax: fbShort,
	};
	const bare: StatusBarPlan = { ...narrow, branch: false, ctx: stepCtx("bare"), feedbackMax: 0 };
	const plans: StatusBarPlan[] = [
		wide,
		{ ...wide, cwdIndex: elidedCwd, modelMax: 50 },
		{ ...wide, cwdIndex: lastCwd, modelMax: 40 },
		{ ...wide, connection: false, cwdIndex: elidedCwd, modelMax: 40 },
		{ ...wide, connection: false, cwdIndex: lastCwd, modelMax: 32 },
		{ ...narrow, autonomy: "short", think: stepThink("marks"), modelMax: 28 },
		{ ...narrow, autonomy: "short", think: stepThink("word") },
		narrow,
		{ ...narrow, ctx: stepCtx("bare"), modelMax: 20 },
		{ ...bare, modelMax: 18 },
		{ ...bare, cwdIndex: -1, modelMax: 16 },
		{ ...bare, cwdIndex: -1, ctx: stepCtx("percent"), modelMax: 16 },
		{ ...bare, workers: false, cwdIndex: -1, ctx: stepCtx("percent"), modelMax: 16 },
		{ ...bare, workers: false, cwdIndex: -1, ctx: "none", modelMax: markOnlyModelMax },
	];

	let chosenLeft = "";
	let leftW = 0;
	let chosenAutonomyWidth = 0;
	let chosenRightData: ReturnType<typeof buildRightData> | null = null;
	for (const plan of plans) {
		const rightData = buildRightData(plan);
		const left = buildLeftData(plan);
		if (left.width + (left.text ? 2 : 0) + rightData.rightWidth <= innerWidth) {
			chosenLeft = left.text;
			leftW = left.width;
			chosenAutonomyWidth = left.autonomyWidth;
			chosenRightData = rightData;
			break;
		}
	}
	if (chosenRightData === null) {
		chosenRightData = buildRightData({
			workers: false,
			ctx: "none",
			think: "none",
			connection: false,
			modelMax: MODEL_ID_MIN_CELLS,
		});
	}
	const { mainSegments: chosenMainSegments, mainWidth: chosenMainWidth, rightWidth: rightW } = chosenRightData;
	const mainStr = chosenMainSegments.map((seg) => seg.text).join(rightSep);
	const chosenRight = mainStr ? `${mainStr} ${controlsStr}` : controlsStr;
	let rightStartCol: number;
	const inner = chosenLeft
		? leftW + 1 + rightW <= innerWidth
			? (() => {
					const gap = Math.max(1, innerWidth - leftW - rightW);
					rightStartCol = leftPad + leftW + gap;
					return `${chosenLeft}${" ".repeat(gap)}${chosenRight}`;
				})()
			: (() => {
					rightStartCol = leftPad + leftW + 1;
					return truncateToWidth(`${chosenLeft} ${chosenRight}`, innerWidth, GLYPH.ellipsis, false);
				})()
		: rightW <= innerWidth
			? (() => {
					const gap = innerWidth - rightW;
					rightStartCol = leftPad + gap;
					return `${" ".repeat(gap)}${chosenRight}`;
				})()
			: (() => {
					rightStartCol = leftPad;
					return truncateToWidth(chosenRight, innerWidth, GLYPH.ellipsis, false);
				})();

	const hits: FooterHitSpan[] = [];
	const maxCol = leftPad + innerWidth;
	if (chosenAutonomyWidth > 0) {
		hits.push({
			row: 0,
			start: leftPad,
			end: Math.min(maxCol, leftPad + chosenAutonomyWidth),
			action: { kind: "autonomy" },
		});
	}
	let col = rightStartCol;
	for (let i = 0; i < chosenMainSegments.length; i += 1) {
		const seg = chosenMainSegments[i] as MeasuredSegmentSpan;
		if (i > 0) col += rightSepWidth;
		if (seg.action !== undefined && col < maxCol) {
			hits.push({ row: 0, start: col, end: Math.min(maxCol, col + seg.width), action: seg.action });
		}
		col += seg.width;
	}
	const ctrlBase = rightStartCol + chosenMainWidth + (chosenMainSegments.length > 0 ? 1 : 0);
	if (ctrlBase < maxCol) {
		hits.push({
			row: 0,
			start: ctrlBase,
			end: Math.min(maxCol, ctrlBase + deckChipWidth),
			action: { kind: "toggle-deck" },
		});
	}
	const menuCol = ctrlBase + deckChipWidth + 1;
	if (menuCol < maxCol) {
		hits.push({
			row: 0,
			start: menuCol,
			end: Math.min(maxCol, menuCol + menuChipWidth),
			action: { kind: "actions-menu" },
		});
	}
	return { line: paintRaisedSurfaceRow(baseTheme, inner, width, GLYPH.ellipsis), hits };
}

function findLiveDraftClearedNotice(notices: ReadonlyArray<Notification>, now: number): Notification | undefined {
	return notices.find(
		(entry) => entry.key === "keyboard:draft-cleared" && (entry.expiresAt === null || entry.expiresAt > now),
	);
}

function hasLiveDraftClearedNotice(notices: ReadonlyArray<Notification>, now: number): boolean {
	return findLiveDraftClearedNotice(notices, now) !== undefined;
}

/** Compact busy Row 1 (plain ground above status bar): `<spinner> <phase/cmd> · <elapsed> · Esc stops` + workers. */
function renderCompactBusyRow(theme: PancodeTheme, state: FooterDashboardRenderState, width: number): string {
	const innerWidth = width >= 4 ? width - 2 : width;
	const pad = width >= 4 ? " " : "";
	const sep = theme.fg("separator", ` ${GLYPH.sep} `);
	const workers = state.fleetBoardOpen === true ? 0 : activeWorkerCount(state.dispatchRows);
	const word = width < 80 ? `${workers}w` : `${workers} ${workers === 1 ? "worker" : "workers"}`;
	const right = workers > 0 ? theme.fg("activity", `${GLYPH.workerAgent} ${word}`) : "";
	const rightWidth = visibleWidth(right);
	const leftBudget = right ? Math.max(12, innerWidth - rightWidth - 2) : innerWidth;

	const keyContext = state.keyContext ?? "idle";
	const cancelKey = actionKeyLabel("tui.select.cancel");
	const clearKey = actionKeyLabel("pancode.editor.clear");
	const undoKey = actionKeyLabel("tui.editor.undo");
	const escOrCtrlC = (what: string): string =>
		cancelKey && cancelKey !== "Ctrl+C" ? `${cancelKey}/Ctrl+C ${what}` : `Ctrl+C ${what}`;
	const pickTail = (candidates: ReadonlyArray<string>): string => {
		for (const candidate of candidates) {
			const tail = `${sep}${candidate}`;
			if (leftBudget - visibleWidth(tail) >= 8) return tail;
		}
		const fallback = candidates.at(-1);
		return fallback ? `${sep}${fallback}` : "";
	};

	let tail = "";
	if (keyContext === "focus") {
		const focus = state.keyHintFacts?.focus;
		const focusCue =
			focus && cancelKey ? theme.fg("keyboardHint", `${cancelKey} ${focus.escBack ? "back" : "composer"}`) : "";
		const focusTail = focusCue ? `${sep}${focusCue}` : "";
		tail = focusTail && leftBudget - visibleWidth(focusTail) >= 8 ? focusTail : "";
	} else if (state.status.phase === "cancelling" || keyContext === "stopping") {
		tail = `${sep}${theme.fg("annotation", width >= 80 ? "Stop sent, waiting for exit" : `Stopping${GLYPH.ellipsis}`)}`;
	} else if (keyContext === "shell") {
		tail = pickTail([
			theme.style("keyboardHint", escOrCtrlC("stops cmd"), { bold: true }),
			theme.style("keyboardHint", escOrCtrlC("stops"), { bold: true }),
			...(cancelKey ? [theme.style("keyboardHint", `${cancelKey} stops`, { bold: true })] : []),
		]);
	} else if (
		keyContext === "steer" ||
		keyContext === "hold" ||
		keyContext === "shell-refused" ||
		keyContext.startsWith("run-command:")
	) {
		const escStop = cancelKey ? theme.style("keyboardHint", `${cancelKey} stops`, { bold: true }) : null;
		const clearCue = clearKey ? theme.fg("keyboardHint", `${clearKey} clears`) : null;
		tail = pickTail([
			...(escStop && clearCue ? [`${escStop}${sep}${clearCue}`] : []),
			...(escStop ? [escStop] : clearCue ? [clearCue] : []),
		]);
	} else {
		const draftJustCleared = hasLiveDraftClearedNotice(state.notices, state.now);
		const stopBoth = theme.style("keyboardHint", escOrCtrlC("stops"), { bold: true });
		tail = pickTail([
			...(draftJustCleared && undoKey ? [`${stopBoth}${sep}${theme.fg("keyboardHint", `${undoKey} undo`)}`] : []),
			stopBoth,
			...(cancelKey ? [theme.style("keyboardHint", `${cancelKey} stops`, { bold: true })] : []),
		]);
	}

	const phaseRoom = Math.max(8, leftBudget - visibleWidth(tail));
	const phase = renderPhaseSegment(theme, state, width, phaseRoom);
	const left = `${phase}${tail}`;
	if (right && visibleWidth(left) + 2 + rightWidth <= innerWidth) {
		const gap = innerWidth - visibleWidth(left) - rightWidth;
		return `${pad}${left}${" ".repeat(gap)}${right}`;
	}
	return `${pad}${truncateToWidth(left, innerWidth, GLYPH.ellipsis, false)}`;
}

function activeTaskBrief(theme: PancodeTheme, state: FooterDashboardRenderState, room: number): string | null {
	const board = state.agent.taskBoard;
	if (!board || board.tasks.length === 0) return null;
	const counts = taskBoardCounts(board);
	if (counts.open === 0) return null;
	const active = focusTask(board) ?? board.tasks.find((task) => task.status === "blocked");
	const head = `${theme.fg("annotation", "Tasks")} ${theme.fg("counter", `${counts.completed}/${counts.total}`)}`;
	if (!active) return visibleWidth(head) <= room ? head : null;
	const sep = theme.fg("separator", ` ${GLYPH.sep} `);
	const titleRoom = room - visibleWidth(head) - 3;
	if (titleRoom < 6) return visibleWidth(head) <= room ? head : null;
	const title = truncateToWidth(clean(active.title), titleRoom, GLYPH.ellipsis, false);
	return `${head}${sep}${theme.fg("annotation", title)}`;
}

/** `Inbox N`: operator tasks waiting for this session; null when none wait or it does not fit. */
function operatorInboxBrief(theme: PancodeTheme, state: FooterDashboardRenderState, room: number): string | null {
	const waiting = state.agent.operatorInboxWaiting ?? 0;
	if (waiting <= 0) return null;
	const brief = `${theme.fg("annotation", "Inbox")} ${theme.fg("counter", String(waiting))}`;
	return visibleWidth(brief) <= room ? brief : null;
}

/** The task brief, then the operator inbox when both fit; otherwise whichever fits. */
function workBrief(theme: PancodeTheme, state: FooterDashboardRenderState, room: number): string | null {
	const inbox = operatorInboxBrief(theme, state, room);
	if (inbox === null) return activeTaskBrief(theme, state, room);
	const sep = theme.fg("separator", ` ${GLYPH.sep} `);
	const task = activeTaskBrief(theme, state, room - visibleWidth(inbox) - visibleWidth(sep));
	return task === null ? (activeTaskBrief(theme, state, room) ?? inbox) : `${task}${sep}${inbox}`;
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

/** Calm setting-change feedback: subdued label + body value (never competing with cyan composer rails). */
function formatCalmFeedback(theme: PancodeTheme, rawText: string, room: number): string {
	const fitted = fitNoticeWords(clean(rawText), room);
	const colon = fitted.indexOf(":");
	if (colon > 0 && colon < fitted.length - 1) {
		return `${theme.fg("metadata", fitted.slice(0, colon + 1))}${theme.fg("notice", fitted.slice(colon + 1))}`;
	}
	return theme.fg("notice", fitted);
}

/** Build the clickable Row 2 panel strip (`standard`/`detailed` >= 44 cols & >= 20 rows). */
function renderPanelStrip(
	theme: PancodeTheme,
	state: FooterDashboardRenderState,
	width: number,
	leftBudget: number,
	leftPad: number,
): { readonly text: string; readonly hits: FooterHitSpan[] } {
	const sep = theme.fg("separator", ` ${GLYPH.sep} `);
	const allItems: ReadonlyArray<{ readonly label: string; readonly action: FooterClickAction }> =
		width < FOOTER_NARROW_CELLS
			? [
					{ label: "Workers", action: { kind: "panel", panel: "agents" } },
					{ label: "Tasks", action: { kind: "panel", panel: "tasks" } },
					{ label: "?", action: { kind: "help" } },
				]
			: [
					{ label: "Chat", action: { kind: "panel", panel: "chat" } },
					{ label: "Workers", action: { kind: "panel", panel: "agents" } },
					{ label: "Tasks", action: { kind: "panel", panel: "tasks" } },
					{ label: "Board", action: { kind: "panel", panel: "board" } },
					{ label: "Views", action: { kind: "panel", panel: "views" } },
					{ label: "Hub", action: { kind: "hub" } },
					{ label: "Style", action: { kind: "style" } },
					...(state.pantermShellAvailable === true
						? [
								{ label: "Panes", action: { kind: "panes" } as const },
								{ label: "Shell", action: { kind: "shell" } as const },
							]
						: []),
					{ label: "?", action: { kind: "help" } },
				];
	const sepW = visibleWidth(sep);
	const fitted: SegmentSpan[] = [];
	let used = 0;
	for (const item of allItems) {
		const painted = theme.fg("keyboardHint", item.label);
		const w = visibleWidth(painted);
		const add = fitted.length === 0 ? w : sepW + w;
		if (used + add > leftBudget) break;
		fitted.push({ text: painted, action: item.action });
		used += add;
	}
	return joinSegmentsWithHits(fitted, sep, leftPad, 1, leftPad + leftBudget);
}

/** Row 2: Clickable panel strip & key/workspace row (`standard` and `detailed` >= 44 cols & >= 20 rows).
 * Yields temporarily to `keyContext === "focus"` hints when a rail holds focus, and keeps active
 * extension `workspaceLine` on the right side of Row 2.
 */
function renderKeyWhisperRow(
	theme: PancodeTheme,
	state: FooterDashboardRenderState,
	width: number,
	feedback: Notification | undefined,
): { readonly line: string; readonly hits: FooterHitSpan[] } {
	const leftPad = width >= 4 ? 1 : 0;
	const innerWidth = width >= 4 ? width - 2 : width;
	const pad = width >= 4 ? " " : "";
	const sep = theme.fg("separator", ` ${GLYPH.sep} `);
	const railSep = theme.fg("separator", ` ${GLYPH.rail} `);
	const deckKey = actionKeyLabel("pancode.status.toggle");
	// A disabled details key has no cue: the row never names a key that does nothing.
	const deckCue =
		deckKey === null ? "" : theme.fg("keyboardHint", state.deckOpen === true ? `${deckKey} fold` : `${deckKey} details`);
	const deckWidth = visibleWidth(deckCue);

	const composeAnchored = (
		left: string,
		rightPrefix = "",
		leftHits: FooterHitSpan[] = [],
	): { readonly line: string; readonly hits: FooterHitSpan[] } => {
		const rightFull = rightPrefix && deckCue ? `${rightPrefix}${railSep}${deckCue}` : rightPrefix || deckCue;
		const leftWidth = visibleWidth(left);
		// The full right side when it fits beside the left, else the deck cue alone; a gap of 2 only beside a left.
		for (const right of rightPrefix && deckCue ? [rightFull, deckCue] : [rightFull]) {
			const rightWidth = right === deckCue ? deckWidth : visibleWidth(right);
			if (leftWidth + (left ? 2 : 0) + rightWidth <= innerWidth) {
				const gap = innerWidth - leftWidth - rightWidth;
				const hits = [...leftHits];
				if (deckCue) {
					const deckStart = leftPad + leftWidth + gap + (right === deckCue ? 0 : rightWidth - deckWidth);
					hits.push({
						row: 1,
						start: deckStart,
						end: Math.min(leftPad + innerWidth, deckStart + deckWidth),
						action: { kind: "toggle-deck" },
					});
				}
				return { line: `${pad}${left}${" ".repeat(gap)}${right}`, hits };
			}
		}
		return { line: `${pad}${truncateToWidth(left || rightFull, innerWidth, GLYPH.ellipsis, false)}`, hits: leftHits };
	};

	if (feedback) {
		const fbRoom = innerWidth >= deckWidth + 14 ? innerWidth - deckWidth - 2 : innerWidth;
		return composeAnchored(formatCalmFeedback(theme, feedback.text, fbRoom));
	}

	const busy = isMainBusy(state.status);
	const keyContext = state.keyContext ?? "idle";
	const draftContext =
		keyContext !== "idle" &&
		keyContext !== "surface" &&
		keyContext !== "steer-empty" &&
		keyContext !== "hold-empty" &&
		keyContext !== "stopping";

	// Reviewer note #2: yield Row 2 temporarily to `keyContext === "focus"` hints when a rail holds focus,
	// while keeping active extension `workspaceLine` on the right side of Row 2.
	if (keyContext === "focus") {
		const leftBudget = innerWidth >= deckWidth + 14 ? innerWidth - deckWidth - 2 : innerWidth;
		const railKeys = footerKeyHint(state.now, width <= FOOTER_NARROW_CELLS, leftBudget, "focus", state.keyHintFacts);
		const left = railKeys ? theme.fg("keyboardHint", railKeys) : "";
		const rightPrefixRoom = (left ? innerWidth - visibleWidth(left) - 2 : innerWidth) - deckWidth - 3;
		const rightPrefix =
			state.workspaceLine?.trim() && rightPrefixRoom >= ROW2_RIGHT_MIN_COLS
				? truncateToWidth(state.workspaceLine, rightPrefixRoom, GLYPH.ellipsis, false)
				: "";
		return composeAnchored(left, rightPrefix);
	}

	if (busy) {
		const stopping = state.status.phase === "cancelling" || keyContext === "stopping";
		const queued = state.keyHintFacts?.queued ?? 0;
		const workers = state.fleetBoardOpen === true ? 0 : activeWorkerCount(state.dispatchRows);
		const backgroundable = state.keyHintFacts?.backgroundable === true;
		const queueKey = actionKeyLabel("pancode.queue.open");
		const fleetKey = actionKeyLabel("pancode.panel.agents");
		const backgroundKey = backgroundable ? actionKeyLabel("pancode.dispatch.background") : null;
		const submitKey = actionKeyLabel("tui.input.submit");
		const cancelKey = actionKeyLabel("tui.select.cancel");
		const clearKey = actionKeyLabel("pancode.editor.clear");
		const undoKey = actionKeyLabel("tui.editor.undo");
		const escStop = (what: string): string[] =>
			cancelKey ? [theme.style("keyboardHint", `${cancelKey} ${what}`, { bold: true })] : [];
		const escOrCtrlCStop = (what: string): string[] => [
			theme.style("keyboardHint", cancelKey && cancelKey !== "Ctrl+C" ? `${cancelKey}/Ctrl+C ${what}` : `Ctrl+C ${what}`, {
				bold: true,
			}),
		];
		const clearItem = clearKey ? [theme.fg("keyboardHint", `${clearKey} clears`)] : [];
		const undoItem = undoKey ? [theme.fg("keyboardHint", `${undoKey} undo`)] : [];
		const draftJustCleared = hasLiveDraftClearedNotice(state.notices, state.now);
		const undoIfCleared = draftJustCleared ? undoItem : [];
		const backgroundItem = backgroundKey ? [theme.fg("keyboardHint", `${backgroundKey} background`)] : [];
		const queueItem = queued > 0 && queueKey ? [theme.fg("keyboardHint", `${queueKey} queue`)] : [];
		const fleetItem =
			workers > 0 && fleetKey && state.fleetBandVisible !== true && state.fleetBoardOpen !== true
				? [theme.fg("keyboardHint", `${fleetKey} fleet`)]
				: [];
		const wide = width >= FOOTER_NARROW_CELLS;
		const holdSubmit =
			width >= 80 && submitKey
				? [theme.fg("keyboardHint", `${submitKey} ${width >= 96 ? "holds message" : "holds"}`)]
				: [];
		const steerSubmit = submitKey ? [theme.fg("keyboardHint", `${submitKey} steers`)] : [];
		const items: string[] = stopping
			? [theme.fg("annotation", width >= 80 ? "Stop sent, waiting for exit" : `Stopping${GLYPH.ellipsis}`)]
			: keyContext === "shell"
				? escOrCtrlCStop(width >= 80 ? "stops command" : "stops")
				: keyContext === "shell-refused"
					? [...escStop(width >= 80 ? "stops what is running" : "stops"), ...clearItem, ...undoItem]
					: keyContext.startsWith("run-command:")
						? [
								...(submitKey
									? [theme.fg("keyboardHint", `${submitKey} runs ${keyContext.slice("run-command:".length)}`)]
									: []),
								...escStop("stops"),
								...clearItem,
								...undoItem,
							]
						: keyContext === "hold"
							? wide
								? [...holdSubmit, ...escStop("stops"), ...clearItem, ...undoItem, ...backgroundItem]
								: [...escStop("stops"), ...clearItem, ...backgroundItem]
							: keyContext === "hold-empty"
								? [...escOrCtrlCStop("stops"), ...undoIfCleared, ...backgroundItem]
								: keyContext === "steer"
									? wide
										? [...steerSubmit, ...escStop("stops"), ...clearItem, ...undoItem, ...backgroundItem, ...fleetItem]
										: [...escStop("stops"), ...clearItem, ...queueItem, ...backgroundItem, ...undoItem]
									: wide
										? [
												theme.fg("keyboardHint", "Type to steer"),
												...escOrCtrlCStop("stops"),
												...undoIfCleared,
												...backgroundItem,
												...fleetItem,
											]
										: [...escOrCtrlCStop("stops"), ...undoIfCleared, ...queueItem, ...backgroundItem];
		const leftBudget = innerWidth >= deckWidth + 16 ? innerWidth - deckWidth - 2 : innerWidth;
		let left = "";
		for (const item of items) {
			const candidate = left === "" ? item : `${left}${sep}${item}`;
			if (visibleWidth(candidate) > leftBudget) break;
			left = candidate;
		}
		const rightPrefixRoom = innerWidth - visibleWidth(left) - 2 - deckWidth - 3;
		let rightPrefix = "";
		if (state.workspaceLine?.trim() && rightPrefixRoom >= ROW2_RIGHT_MIN_COLS) {
			rightPrefix = truncateToWidth(state.workspaceLine, rightPrefixRoom, GLYPH.ellipsis, false);
		} else if (rightPrefixRoom >= ROW2_RIGHT_MIN_COLS) {
			rightPrefix = workBrief(theme, state, rightPrefixRoom) ?? "";
		}
		return composeAnchored(left, rightPrefix);
	}

	// Idle Row 2
	const leftBudget = innerWidth >= deckWidth + 14 ? innerWidth - deckWidth - 2 : innerWidth;
	const waitingInbox = operatorInboxBrief(theme, state, Number.POSITIVE_INFINITY);
	let left = "";
	let leftHits: FooterHitSpan[] = [];
	if (keyContext === "stopping") {
		left = theme.fg("annotation", width >= 80 ? "Stop sent, waiting for exit" : `Stopping${GLYPH.ellipsis}`);
	} else if (draftContext) {
		const hint = footerKeyHint(state.now, width <= FOOTER_NARROW_CELLS, leftBudget, keyContext, {
			...state.keyHintFacts,
			learning: false,
		});
		left = hint ? theme.fg("keyboardHint", hint) : "";
	} else {
		const strip = renderPanelStrip(theme, state, width, leftBudget, leftPad);
		left = strip.text;
		leftHits = strip.hits;
	}

	const rightPrefixRoom = (left ? innerWidth - visibleWidth(left) - 2 : innerWidth) - deckWidth - 3;
	let rightPrefix = "";
	if (state.workspaceLine?.trim() && rightPrefixRoom >= ROW2_RIGHT_MIN_COLS) {
		rightPrefix = truncateToWidth(state.workspaceLine, rightPrefixRoom, GLYPH.ellipsis, false);
	}
	if (!rightPrefix && rightPrefixRoom >= 10) {
		const sepWidth = visibleWidth(sep);
		for (const fact of state.extensionFacts ?? []) {
			const remaining = rightPrefix === "" ? rightPrefixRoom : rightPrefixRoom - visibleWidth(rightPrefix) - sepWidth;
			if (remaining < 10) break;
			const line = extensionFactLine(theme, fact, remaining);
			if (!line) continue;
			rightPrefix = rightPrefix === "" ? line : `${rightPrefix}${sep}${line}`;
		}
	}
	if (!rightPrefix && !draftContext && rightPrefixRoom >= ROW2_RIGHT_MIN_COLS) {
		rightPrefix = workBrief(theme, state, rightPrefixRoom) ?? "";
	}
	if (waitingInbox !== null && !rightPrefix && visibleWidth(waitingInbox) <= rightPrefixRoom) {
		rightPrefix = waitingInbox;
	}

	return composeAnchored(left, rightPrefix, leftHits);
}

type FooterAlertKind =
	| "urgent"
	| "voice"
	| "feedback"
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
	policy: TierPolicy,
	options: { surfaceOwnsKeys: boolean },
): { alerts: FooterAlert[]; feedback: Notification | undefined } {
	const now = state.now;
	const narrow = width <= FOOTER_NARROW_CELLS;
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
	// A modal surface owns the bottom rail and hides the loop chip, so a failing loop speaks on the alert row instead.
	const displacedLoop = options.surfaceOwnsKeys ? displacedLoopAlertText(state.loops ?? [], now) : null;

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
		...newestFirst(live.filter((entry) => entry.level === "error")).map((entry) => noticeAlert(entry, "error")),
		...(ending && readout ? [plain("window", readout.text, "warning", GLYPH.warn)] : []),
		...(displacedLoop === null ? [] : [plain("loop_error", displacedLoop, "error", GLYPH.error)]),
		...(weekly && weekly.severity === "critical" ? [plain("weekly", weekly.label, "error", GLYPH.warn)] : []),
		...(silenceNote === null ? [] : [plain("silence", silenceNote, "warning", GLYPH.warn)]),
		...newestFirst(live.filter((entry) => entry.level === "warning")).map((entry) => noticeAlert(entry, "warning")),
		...(policy.noticeFloor === "info"
			? newestFirst(live.filter((entry) => entry.level === "info" || entry.level === "success")).map((entry) =>
					noticeAlert(entry, "info"),
				)
			: []),
	];
	return { alerts, feedback };
}

function renderAlertRow(
	theme: PancodeTheme,
	alert: FooterAlert,
	others: number,
	dismissable: boolean,
	width: number,
	deckKey: string | null,
	dismissKeyLabel: string | undefined,
): { readonly line: string; readonly hits: FooterHitSpan[] } {
	const leftPad = width >= 4 ? 1 : 0;
	const innerWidth = width >= 4 ? width - 2 : width;
	const pad = width >= 4 ? " " : "";
	const body = alert.glyph === null ? alert.text : `${alert.glyph} ${alert.text}`;
	const minAlertCells = width >= 96 ? ALERT_MIN_CELLS_WIDE : ALERT_MIN_CELLS_MID;
	const keyRoom = innerWidth - minAlertCells - 2;
	const closeGlyph = asciiOnly() ? "[x]" : "[×]";
	const dismiss =
		width >= 80 && dismissable && dismissKeyLabel && !dismissKeyLabel.startsWith("unbound")
			? `${dismissKeyLabel.split(/ [·|.] /u).at(-1) ?? ""} dismiss`
			: "";
	// Reserving dismiss can itself cut the alert. Keep the way to the rest if both hints won't fit.
	const dismissWidth = visibleWidth(dismiss);
	const reserved = dismissWidth > 0 && dismissWidth <= keyRoom ? dismissWidth + 2 : 0;
	const cut = alert.more || visibleWidth(body) > innerWidth - reserved;
	// Each key names what it does: a bare `Ctrl+G X` beside an alert read as part of its text (F21).
	const more =
		others > 0
			? `${deckKey === null ? "" : `${deckKey} `}+${others} more`
			: cut && deckKey !== null
				? `${deckKey} more`
				: "";
	const closeSuffix = dismissable ? closeGlyph : "";
	const combined = [more, dismiss, closeSuffix].filter(Boolean).join(` ${GLYPH.sep} `);
	const fallback = [more, closeSuffix].filter(Boolean).join(` ${GLYPH.sep} `);
	const keys =
		visibleWidth(combined) <= keyRoom
			? combined
			: visibleWidth(fallback) <= keyRoom
				? fallback
				: visibleWidth(closeSuffix) <= keyRoom
					? closeSuffix
					: more;
	const keyText = keys ? theme.fg("keyboardHint", keys) : "";
	// Only the severity lead carries the alert's hue; the message reads as a notice. A lead-less alert keeps its tone.
	const lead = alert.glyph === null ? "" : `${alert.glyph} `;
	const painted = (cells: number): string => {
		const fitted = fitNoticeWords(body, cells);
		if (lead === "" || !fitted.startsWith(lead)) return theme.fg(alert.tone, fitted);
		return `${theme.fg(alert.tone, alert.glyph ?? "")} ${theme.fg("notice", fitted.slice(lead.length))}`;
	};
	if (!keyText || innerWidth - visibleWidth(keyText) - 2 < minAlertCells) {
		return { line: `${pad}${painted(innerWidth)}`, hits: [] };
	}
	const keyW = visibleWidth(keyText);
	const room = innerWidth - keyW - 2;
	const shown = painted(room);
	const gap = Math.max(2, innerWidth - visibleWidth(shown) - keyW);
	const hits: FooterHitSpan[] = [];
	if (dismissable && keys.endsWith(closeGlyph)) {
		const closeW = visibleWidth(closeGlyph);
		const closeStart = leftPad + visibleWidth(shown) + gap + keyW - closeW;
		hits.push({
			row: 0,
			start: closeStart,
			end: Math.min(leftPad + innerWidth, closeStart + closeW),
			action: { kind: "dismiss-alert" },
		});
	}
	return { line: `${pad}${shown}${" ".repeat(gap)}${keyText}`, hits };
}

interface StatusLineMemo {
	key: string;
	baseKey: string;
	alertRows: string[];
	alertHits: FooterHitSpan[];
	feedback: Notification | undefined;
	statusBar: { readonly line: string; readonly hits: FooterHitSpan[] };
	row2: { readonly line: string; readonly hits: FooterHitSpan[] } | null;
	parts: StatusLineParts;
}

export interface StatusLineParts {
	/** The working row at `now`, or "" while there is none. It shimmers on every frame, so it is painted apart. */
	readonly activityRow: (now: number) => string;
	readonly alertRows: string[];
	readonly bodyRows: string[];
	readonly alertHits?: ReadonlyArray<FooterHitSpan>;
	readonly bodyHits?: ReadonlyArray<FooterHitSpan>;
}

let lastMemo: StatusLineMemo | null = null;

/**
 * Render the Hybrid B->A status line split into topmost alert row(s) and bottom body row(s),
 * so the footer stack can mount `[...alertRows, ...fleetRows, ...deckRows, ...bodyRows]`.
 * Memoized by width x tier x facts revision when `state.factsRevision` is supplied.
 */
export function renderStatusLineParts(
	state: FooterDashboardRenderState,
	width: number,
	terminalRows = Number.POSITIVE_INFINITY,
	themeOverride?: PancodeTheme,
): StatusLineParts {
	const w = Math.max(1, Math.floor(width));
	const policy = tierPolicy(state.outputStyle ?? presentationTier());
	const busy = isMainBusy(state.status);
	const keyContext = state.keyContext ?? "idle";
	const deckOpen = state.deckOpen === true;
	const hasExpiringNotice = state.notices.some((notice) => notice.expiresAt !== null);
	const timed = busy || (state.background?.length ?? 0) > 0 || hasExpiringNotice;
	const theme = themeOverride ?? pancodeTheme();
	const timeKey = timed ? `${Math.floor(state.now / 1000)}` : "0";
	const voice = state.session.voice ?? null;
	const showIdleVoiceHint = !busy && voice === null && keyContext === "idle" && !deckOpen;
	const voiceKey = `${voice?.phase ?? ""}:${voice?.detail ?? ""}:${voice?.stopLabel ?? ""}:${showIdleVoiceHint ? (actionKeyLabel("pancode.dictation.toggle") ?? "") : ""}`;
	const baseKey =
		themeOverride === undefined && state.factsRevision !== undefined
			? [
					w,
					terminalRows,
					policy.tier,
					tierRevision(),
					skinEpoch(),
					state.factsRevision,
					voiceKey,
					deckOpen ? 1 : 0,
					keyContext,
					state.keyHintFacts?.queued ?? 0,
					state.keyHintFacts?.backgroundable ? 1 : 0,
					// The focused rail's selection and the live arrow targets change the hint row without a facts revision.
					JSON.stringify([state.keyHintFacts?.focus ?? null, state.keyHintFacts?.edges ?? null]),
					state.welcomeVisible ? 1 : 0,
					state.compactKeysDoor ? 1 : 0,
					state.fleetBandVisible ? 1 : 0,
					state.fleetBoardOpen ? 1 : 0,
					state.approvalDocked ? 1 : 0,
					state.whisper ?? "",
					state.contextualMoment ?? "",
					state.workspaceLine ?? "",
					// A silence ages by the clock, with no facts revision.
					state.silenceNotes?.[0] ?? "",
					state.pantermShellAvailable ? 1 : 0,
					extensionFactsKey(state.extensionFacts),
					actionKeyLabel("pancode.editor.clear") ?? "",
					actionKeyLabel("tui.editor.undo") ?? "",
					actionKeyLabel("tui.input.submit") ?? "",
					actionKeyLabel("tui.input.newLine") ?? "",
					actionKeyLabel("tui.select.cancel") ?? "",
				].join("|")
			: null;
	const memoKey = baseKey !== null ? `${baseKey}|${timeKey}` : null;
	if (memoKey !== null && lastMemo !== null && lastMemo.key === memoKey) return lastMemo.parts;

	const surfaceOwnsKeys = keyContext === "surface" || state.approvalDocked === true;
	const reduced = w < FOOTER_W1_CELLS || terminalRows < FOOTER_H1_ROWS || surfaceOwnsKeys;
	const showRow2 = policy.hintRow && !reduced;
	const staticMemo =
		baseKey !== null && lastMemo !== null && lastMemo.baseKey === baseKey && !hasExpiringNotice ? lastMemo : null;

	let alertRows: string[];
	let alertHits: FooterHitSpan[];
	let feedback: Notification | undefined;
	if (staticMemo !== null) {
		alertRows = staticMemo.alertRows;
		alertHits = staticMemo.alertHits;
		feedback = staticMemo.feedback;
	} else {
		const collected = collectFooterAlerts(state, w, policy, { surfaceOwnsKeys });
		feedback = collected.feedback;
		const top = collected.alerts[0];
		// Under a modal key surface the window and a displaced failing loop still earn the row; the rail cannot show them.
		const shownAlert =
			top === undefined
				? null
				: !reduced ||
						top.kind === "urgent" ||
						top.kind === "voice" ||
						top.kind === "error" ||
						(surfaceOwnsKeys && (top.kind === "window" || top.kind === "loop_error"))
					? top
					: null;
		const deckKey = actionKeyLabel("pancode.status.toggle");
		if (shownAlert !== null) {
			const renderedAlert = renderAlertRow(
				theme,
				shownAlert,
				collected.alerts.length - 1,
				collected.alerts.some((alert) => alert.notice),
				w,
				deckKey,
				state.dismissKeyLabel,
			);
			alertRows = [renderedAlert.line];
			alertHits = renderedAlert.hits;
		} else {
			alertRows = [];
			alertHits = [];
		}
	}

	const bodyRows: string[] = [];
	const bodyHits: FooterHitSpan[] = [];
	const innerWidth = w >= 4 ? w - 2 : w;
	const pad = w >= 4 ? " " : "";
	const compactBusy = !policy.hintRow && busy && !reduced && !deckOpen && alertRows.length === 0;
	const activityRow = (now: number): string => {
		if (state.approvalDocked && state.status.phase === "tool_blocked") return "";
		if (compactBusy) return renderCompactBusyRow(theme, { ...state, now }, w);
		const phase = renderPhaseSegment(theme, { ...state, now }, w, innerWidth);
		return phase ? `${pad}${fitRoom(phase, innerWidth)}` : "";
	};
	let cachedRow2: { readonly line: string; readonly hits: FooterHitSpan[] } | null = null;
	const compactIdle = !policy.hintRow && !busy && !reduced;
	const compactKeysDoor = !deckOpen && compactIdle && state.compactKeysDoor === true && state.learned?.hydrated === true;
	const baseInlineFeedback = !showRow2 && !(compactIdle && alertRows.length === 0) ? feedback : undefined;
	const inlineFeedback =
		baseInlineFeedback ??
		(!showRow2 && policy.noticeFloor !== "info" && !surfaceOwnsKeys && !compactBusy && keyContext !== "focus"
			? findLiveDraftClearedNotice(state.notices, state.now)
			: undefined);
	const statusBar =
		staticMemo !== null
			? staticMemo.statusBar
			: renderStatusBar(theme, state, w, policy, { compactKeysDoor, inlineFeedback });
	bodyRows.push(statusBar.line);
	bodyHits.push(...statusBar.hits);
	if (showRow2) {
		cachedRow2 =
			staticMemo !== null && staticMemo.row2 !== null ? staticMemo.row2 : renderKeyWhisperRow(theme, state, w, feedback);
		bodyRows.push(cachedRow2.line);
		bodyHits.push(...cachedRow2.hits);
	} else if (!deckOpen && compactIdle && alertRows.length === 0 && feedback !== undefined) {
		// Compact idle setting feedback renders below the status bar in calm body tone (never above, <= 2 rows).
		bodyRows.push(`${pad}${formatCalmFeedback(theme, feedback.text, innerWidth)}`);
	}

	const parts: StatusLineParts = { activityRow, alertRows, bodyRows, alertHits, bodyHits };
	if (memoKey !== null && baseKey !== null) {
		lastMemo = { key: memoKey, baseKey, alertRows, alertHits, feedback, statusBar, row2: cachedRow2, parts };
	}
	return parts;
}
