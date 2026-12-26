// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
/**
 * What PanCode's footer says: the session's facts as the words of `stone.ts` and, opened, of `open-stone.ts`, each in
 * the one place it has there. The left end holds the most urgent thing PanCode has to say while there is one.
 */

import { formatCount } from "../../core/format-time.js";
import { LONG_TOOL_DURATION_MS, tierPolicy } from "../../core/presentation-tier.js";
import { renderCalls } from "../../core/telemetry/render.js";
import { terminalBackground } from "../../core/terminal-background.js";
import { asciiOnly, colorDepth, screenReaderMode } from "../../core/terminal-preferences.js";
import { ToolNames } from "../../core/tool-names.js";
import { describeMissing } from "../../domains/install/setup-status.js";
import { autonomyModeReadout, autonomyWindowReadout } from "../../domains/safety/autonomy-readout.js";
import { taskBoardCounts } from "../../domains/session/task-board.js";
import { getKeybindings, stripTerminalSequences } from "../../engine/tui.js";
import { sanitizeCallTargetText } from "../../lib/call-target/call-target.js";
import { redactSecretString } from "../../lib/secrets/redaction.js";
import { rowNeedsInput } from "../activity-marks.js";
import { contextActivityWords } from "../context-activity.js";
import type { DispatchBoardRow } from "../dispatch-row-model.js";
import { ACTIVE_DISPATCH_STATUSES } from "../footer-panel.js";
import { actionKeyLabel, formatKeyLabel } from "../keybinding-manager.js";
import { continuousMotionAllowed, MOTION_FLOW_MS } from "../motion.js";
import { routeWeeklyQuota } from "../quota-view.js";
import { displacedLoopAlertText } from "../renderers/loop-rail.js";
import type { AgentStatus } from "../status/index.js";
import { GLYPH, pancodeTheme } from "../theme/index.js";
import { modelNames } from "../theme/labels.js";
import { drawOpenStone, LEAST_OPEN_ROWS, type OpenStoneFacts } from "../theme/open-stone.js";
import { drawStone, type StoneAsk, type StoneColours, type StoneFacts } from "../theme/stone.js";
import { approvalWaitWords, dockedWorkerApprovalRun } from "../worker-activity.js";
import type { ContextOccupancyFacts } from "./context-rail.js";
import type { FooterDashboardRenderState } from "./dashboard.js";
import { extensionFactLine } from "./extension-facts.js";
import type { Notification } from "./notifications.js";

/** A yolo window with less than this left is nearly used up. */
const WINDOW_ENDING_MS = 5 * 60_000;
/** The header, the input box and the least of the chat above the opened footer, and the width its words need. */
const ROWS_ABOVE = 9;
const LEAST_OPEN_COLS = 60;

const cleanCache = new Map<string, string>();
const clean = (value: string): string => {
	const hit = cleanCache.get(value);
	if (hit !== undefined) return hit;
	const sanitized = sanitizeCallTargetText(redactSecretString(value));
	if (cleanCache.size >= 64) cleanCache.clear();
	cleanCache.set(value, sanitized);
	return sanitized;
};

function isMainBusy(status: AgentStatus): boolean {
	return status.phase !== "idle" && status.phase !== "ended";
}

function contextOccupancyFrom(
	state: FooterDashboardRenderState,
): Pick<ContextOccupancyFacts, "used" | "contextWindow"> {
	const ledger = state.context.ledger;
	const hasLedgerTotal = ledger != null && (ledger.usedTokens > 0 || state.context.used !== null);
	return {
		used: hasLedgerTotal ? ledger.usedTokens : state.context.used,
		contextWindow: ledger && ledger.contextWindow > 0 ? ledger.contextWindow : state.context.contextWindow,
	};
}

function newestFirst(notices: ReadonlyArray<Notification>): Notification[] {
	return [...notices].sort((a, b) => b.addedAt - a.addedAt);
}

/** The folders before a file's name. */
const FOLDERS = /(?<![^\s("'`])(?:~|\.{1,2}|[A-Za-z]:)?(?:[/\\][^\s/\\:;,"'`()]+)+[/\\](?=[^\s/\\])/gu;

/**
 * A notice from its whole text down to its first clause, without its tag and the folders of a file; the command or the
 * file it leads with says enough where not even that clause fits. The opened footer has it in full.
 */
function noticeForms(notice: Notification | undefined): string[] {
	const whole = (notice?.text ?? "").replace(/^\s*\[[^\]/]+\]\s*/u, "").replace(FOLDERS, "");
	const clauses = [...whole.matchAll(/; |\. | · /gu)].map(({ index }) => whole.slice(0, index)).reverse();
	const command = /^\/\S+ \S+/u.exec(whole)?.[0] ?? "";
	const file = /^([\w.-]+\.\w+)[:\d]*: /u.exec(whole)?.[1];
	return [whole, ...clauses, command, file ? `check ${file}` : ""];
}

/** The time of a turn in words: `42 s`, `3 min 05 s`, `1 h 05 min`. */
function turnClock(ms: number): string {
	const seconds = Math.floor(Math.max(0, ms) / 1000);
	const minutes = Math.floor(seconds / 60);
	const two = (value: number): string => String(value).padStart(2, "0");
	if (minutes === 0) return `${seconds} s`;
	return minutes < 60
		? `${minutes} min ${two(seconds % 60)} s`
		: `${Math.floor(minutes / 60)} h ${two(minutes % 60)} min`;
}

/** What keeps the next prompt from an answer. */
function routeFault(state: FooterDashboardRenderState): string | null {
	const { readiness, status } = state;
	if (readiness?.missing !== undefined) return clean(describeMissing(readiness.missing, { inSession: true }).sentence);
	if (readiness && !readiness.available) {
		const why = clean(readiness.reason).trim();
		return why ? `route unavailable: ${why}` : "route unavailable";
	}
	if (readiness?.health === "down") return `cannot reach ${clean(readiness.connectionId)}`;
	const failed = status.phase === "ended" && status.summary?.stopReason === "error";
	return !isMainBusy(status) && (failed || readiness?.lastStop === "error") ? "last turn failed" : null;
}

/** What a key just pressed waits for: a second Ctrl+C, the leader's next key, or dictation. */
function pendingKey(state: FooterDashboardRenderState): string | null {
	const { shutdownArmed, leaderArmed, voice } = state.session;
	if (shutdownArmed) return typeof shutdownArmed === "string" ? shutdownArmed : "Ctrl+C again to quit";
	if (voice) {
		if (voice.phase === "listening") return `Listening, ${clean(voice.stopLabel)} inserts`;
		return voice.phase === "preparing" ? clean(voice.detail ?? "Preparing voice") : "Transcribing";
	}
	if (!leaderArmed) return null;
	const leader = formatKeyLabel(getKeybindings().getKeys("pancode.leader")[0], "");
	return `${leader} then a key`.trim();
}

/** What a request in trouble is doing. A wait the provider asked for spends no attempt, so it is not counted. */
function requestTrouble({ silenceNotes, status }: FooterDashboardRenderState): readonly string[] {
	if (status.phase === "cancelling") return ["stopping"];
	if (silenceNotes) return silenceNotes;
	const { retry } = status;
	if (retry === undefined) return [];
	if (retry.onProviderWait) return ["waiting as the provider asked", "provider's wait"];
	return [`retrying ${retry.attempt - (retry.providerWaits ?? 0)} of ${retry.maxAttempts}`];
}

/** The operator reads older text while new text arrives below; the key that returns stands beside it. */
function scrolledWords(): readonly string[] {
	const key = actionKeyLabel("tui.altScreen.bottom");
	return key === null ? ["scrolled up"] : [`scrolled up, ${key} returns`, `${key} returns`, `${GLYPH.down} ${key}`];
}

/**
 * The one thing said at the left end, the most urgent first; null leaves it to the tasks. The opened footer has the
 * tasks and the week elsewhere and the loops there, which only a warning, an error or what is under way displaces.
 */
function leftNotice(state: FooterDashboardRenderState, hasTasks: boolean, opened: boolean): StoneFacts["notice"] {
	const { now, status } = state;
	const say = (words: string | readonly string[] | null | undefined, alarm = false): StoneFacts["notice"] => {
		const forms = (typeof words === "string" ? [words] : (words ?? []))
			.map((text) => clean(stripTerminalSequences(text)).split("\n")[0]?.trim() ?? "")
			.filter(Boolean);
		return forms.length > 0 ? { forms, alarm } : null;
	};
	const live = newestFirst(state.notices);
	const weekly = state.quotaRoute ? routeWeeklyQuota(state.quotaRoute, state.quota ?? []) : null;
	const weekSaid = opened && weekly?.used != null;
	const urgent =
		say(pendingKey(state)) ??
		say(noticeForms(live.find((entry) => entry.level === "error")), true) ??
		say(routeFault(state), true) ??
		say(displacedLoopAlertText(state.loops ?? [], now), true) ??
		say(weekly?.severity === "critical" && !weekSaid ? weekly.label : null, true) ??
		say(requestTrouble(state)) ??
		say(state.scrolledAway ? scrolledWords() : null);
	if (urgent !== null || (!opened && hasTasks && isMainBusy(status))) return urgent;
	const operation = state.agent.contextActivity;
	const passes = (entry: Notification): boolean =>
		entry.presentation === "setting" || tierPolicy().noticeFloor === "info";
	const passing =
		say(noticeForms(live.find((entry) => entry.level === "warning") ?? (opened ? undefined : live.find(passes)))) ??
		say(operation && operation.completedAtMs === null ? contextActivityWords(operation) : null);
	// A waiting update and an extension's own line stand there for good, so the tasks come before them.
	if (passing !== null || hasTasks || opened) return passing;
	const [fact] = state.extensionFacts ?? [];
	return (
		say(state.updateHint) ??
		say(state.workspaceLine) ??
		say(fact ? extensionFactLine(pancodeTheme(), fact, Number.POSITIVE_INFINITY) : null)
	);
}

/** The yolo cap that is nearly used up or that the window has paused, and what yolo runs without. */
function yoloFacts(state: FooterDashboardRenderState): NonNullable<StoneFacts["yolo"]> & { paused: boolean } {
	const window = state.session.autonomyWindow;
	const { word, tone } = autonomyModeReadout({
		confinement: state.session.yoloConfinement,
		osSandbox: window?.osSandbox,
		narrow: true,
		dot: "",
	});
	const exposed = tone === "error" || window?.osSandbox === false ? word : null;
	if (!window) return { limit: null, exposed, paused: false };
	// A settled turn's tool count is history once the turn ends.
	const { turn, ...settled } = window;
	const readout = autonomyWindowReadout(isMainBusy(state.status) && turn !== undefined ? window : settled, {
		narrow: true,
		dot: GLYPH.sep,
		resumeHint: "",
	});
	const leftMs =
		window.caps.minutes > 0 ? window.caps.minutes * 60_000 - window.usage.activeMs : Number.POSITIVE_INFINITY;
	const near = readout !== null && !readout.halted && (readout.tone === "warning" || leftMs < WINDOW_ENDING_MS);
	return { limit: near ? readout.text : null, exposed, paused: readout?.halted === true };
}

const PAUSED: StoneAsk = {
	who: "YOLO paused",
	wants: "",
	brief: "",
	keys: [{ key: GLYPH.enterKey, long: "continues", short: "continues" }],
};

/** The worker that waits for the operator's answer and has the least time left; one with its card open says so there. */
function workerAsk(state: FooterDashboardRenderState): StoneAsk | null {
	const ends = (row: DispatchBoardRow): number => row.progress?.approvalWindow?.expiresAt ?? Number.POSITIVE_INFINITY;
	const [row] = state.dispatchRows
		.filter((entry) => rowNeedsInput(entry) && dockedWorkerApprovalRun() !== entry.runId)
		.sort((a, b) => ends(a) - ends(b));
	if (row === undefined) return null;
	const words = (room: number): string => approvalWaitWords(row.progress ?? {}, { now: state.now, room });
	const key = actionKeyLabel("pancode.panel.agents") ?? "/fleet";
	return {
		who: clean(row.council?.label ?? row.agentId),
		wants: words(60),
		brief: words(24),
		keys: [{ key, long: "answers", short: "answers" }],
	};
}

const LEVEL_WORDS: Readonly<Record<string, string>> = { off: "no thinking", on: "thinks" };

const activeWorkers = (state: FooterDashboardRenderState): DispatchBoardRow[] =>
	state.dispatchRows.filter((row) => row.plan === undefined && ACTIVE_DISPATCH_STATUSES.has(row.status));
const runningShells = (state: FooterDashboardRenderState) =>
	(state.backgroundShells ?? []).filter((shell) => shell.state === "running");
/**
 * The command the turn itself runs; one that is over at once would only flicker. Of several it is the first, so a short
 * one beside it moves no row. A dispatch stands there as its workers.
 */
function turnCommand({ now, status }: FooterDashboardRenderState) {
	const { phase, resumePhase, activeTools = [], tool } = status;
	// A command silent for minutes reads as stuck and still runs.
	if ((phase === "stuck" ? resumePhase : phase) !== "tool_running") return [];
	const call = [...activeTools, tool].find(
		(at) =>
			at && !at.judging && at.toolName !== ToolNames.Dispatch && now - (at.startedAt ?? now) >= LONG_TOOL_DURATION_MS,
	);
	return call ? [{ id: "", command: call.target, startedAt: call.startedAt ?? now }] : [];
}

/** How long the turn at work has run. */
const turnMs = ({ now, status }: FooterDashboardRenderState): number => (status.since > 0 ? now - status.since : 0);

const windowSize = (state: FooterDashboardRenderState): string => {
	const { contextWindow } = contextOccupancyFrom(state);
	return contextWindow ? formatCount(contextWindow).replace(".0", "") : "";
};

/** What Detailed adds to the closed footer; a fact nobody knows is left out. */
function detailRows(state: FooterDashboardRenderState): StoneFacts["rows"] {
	const { session, status, telemetry } = state;
	const { used } = contextOccupancyFrom(state);
	const [first] = runningThings(state);
	const [loops, every] = lastWords(state) ?? [isMainBusy(status) ? "Nothing else is running" : "Nothing is running", ""];
	const said = (...words: Array<string | false | null>): string => words.filter(Boolean).join(", ");
	const window = windowSize(state);
	return {
		runs: first ? [first.name, first.time] : [loops, every],
		spent: said(
			telemetry.calls && renderCalls(telemetry.calls, "call"),
			telemetry.tokens && `${telemetry.tokens} tokens`,
		),
		route: said(session.connection && clean(session.connection), window !== "" && `window of ${window}`),
		context: said(
			used !== null && `${formatCount(used)} in use`,
			telemetry.cached && `${telemetry.cached} from the cache`,
		),
	};
}

export function footerFacts(state: FooterDashboardRenderState, opened = false): StoneFacts {
	const { status, session, thinking } = state;
	const board = state.agent.taskBoard ? taskBoardCounts(state.agent.taskBoard) : null;
	const tasks = board !== null && board.open > 0 ? { done: board.completed, total: board.total } : null;
	const { used, contextWindow } = contextOccupancyFrom(state);
	const yolo = session.autonomy === "yolo" ? yoloFacts(state) : null;
	return {
		tasks,
		notice: leftNotice(state, tasks !== null, opened),
		running: activeWorkers(state).length + runningShells(state).length + (state.loops?.length ?? 0),
		clock: isMainBusy(status) ? turnClock(turnMs(state)) : null,
		ask: state.ask ?? (yolo?.paused ? PAUSED : workerAsk(state)),
		model: modelNames(session.modelId),
		level: !session.modelId || !thinking || thinking.quiet ? "" : (LEVEL_WORDS[thinking.label] ?? thinking.label),
		autonomy: session.modelId ? "asks first" : "",
		yolo,
		used: used === null || !contextWindow ? null : Math.min(1, used / contextWindow),
		rows: !opened && tierPolicy().provenance ? detailRows(state) : null,
	};
}

/** What Up and Down go through in the opened footer. */
export interface FooterChoice {
	readonly kind: "tasks" | "worker" | "shell" | "loop";
	readonly id: string;
}

/** The turn's own command, workers and shells: the one that waits for the operator first, then the newest. */
function runningThings(state: FooterDashboardRenderState): Array<OpenStoneFacts["things"][number] & FooterChoice> {
	const { now } = state;
	const things = [
		...activeWorkers(state).map((row) => ({
			id: row.runId,
			name: clean(row.council?.label ?? row.agentId),
			does: clean(row.taskSummary ?? ""),
			kind: "worker" as const,
			waits: rowNeedsInput(row),
			ms: row.status === "enqueued" ? 0 : row.startedAtMs === undefined ? row.elapsedMs : now - row.startedAtMs,
			queued: row.status === "enqueued",
		})),
		...[...turnCommand(state), ...runningShells(state)].map((shell) => ({
			id: shell.id,
			name: clean(shell.command),
			does: "",
			kind: "shell" as const,
			waits: false,
			ms: now - shell.startedAt,
			queued: false,
		})),
	].sort((a, b) => Number(b.waits) - Number(a.waits) || a.ms - b.ms);
	const longest = Math.max(1, isMainBusy(state.status) ? turnMs(state) : 0, ...things.map(({ ms }) => ms));
	return things.map(({ ms, queued, ...thing }) => ({
		...thing,
		time: queued ? "queued" : turnClock(ms),
		share: ms / longest,
	}));
}

/** The running things in their order between the tasks and the loops. The turn's own command has no id: Esc stops it. */
export function footerChoices(state: FooterDashboardRenderState): FooterChoice[] {
	const tasks: FooterChoice[] = footerFacts(state, true).tasks === null ? [] : [{ kind: "tasks", id: "tasks" }];
	const things = runningThings(state).filter(({ id }) => id !== "");
	return [...tasks, ...things, ...(state.loops ?? []).map(({ id }) => ({ kind: "loop" as const, id }))];
}

/** `loop 1 of 2, every 5 min: check the build`. */
function chosenLoop(loops: NonNullable<FooterDashboardRenderState["loops"]>, at: number): string {
	const spec = loops[at]?.spec;
	if (spec === undefined) return "";
	const { runner } = spec;
	const does = runner.kind === "main" ? runner.prompt : runner.kind === "command" ? runner.argv.join(" ") : runner.event;
	const which = loops.length === 1 ? "loop" : `loop ${at + 1} of ${loops.length}`;
	return `${which}, every ${turnClock(spec.intervalMs).replace(/ 00 \w+$/u, "")}: ${clean(does)}`;
}

/** The loops and how often they run, `every 5, 30 min`. */
function lastWords({ loops = [] }: FooterDashboardRenderState): OpenStoneFacts["foot"] {
	const every = [...new Set(loops.map(({ spec }) => spec.intervalMs))]
		.sort((a, b) => a - b)
		.map((ms) => turnClock(ms).replace(/ 00 \w+$/u, ""))
		.join(", ")
		.replace(/ (\w+)(?=, \d+ \1(?:,|$))/gu, "");
	return every ? [loops.length === 1 ? "loop" : `${loops.length} loops`, `every ${every}`] : null;
}

export function openFooterFacts(state: FooterDashboardRenderState, chosen?: FooterChoice): OpenStoneFacts {
	const facts = footerFacts(state, true);
	const weekly = state.quotaRoute ? routeWeeklyQuota(state.quotaRoute, state.quota ?? []) : null;
	const opens = `${GLYPH.enterKey} opens`;
	const loops = state.loops ?? [];
	const loop = chosen?.kind === "loop" ? loops.findIndex(({ id }) => id === chosen.id) : -1;
	const keys =
		chosen?.kind === "shell" ? ["x stops"] : [`${opens}, x stops`, `${GLYPH.enterKey} open, x stop`, "x stops"];
	return {
		...facts,
		...(loop >= 0 ? { notice: null, footChosen: true } : {}),
		...(chosen?.kind === "tasks" ? { tasksKey: opens } : {}),
		things: runningThings(state).map((thing) => (thing.id === chosen?.id ? { ...thing, keys } : thing)),
		foot: loop >= 0 ? [chosenLoop(loops, loop), "x stops"] : lastWords(state),
		window: windowSize(state),
		week: weekly?.used ?? null,
		cost: state.telemetry.cost,
	};
}

/** The rows a screen gives the opened footer; null where it is too small for it. */
export function openFooterRoom(cols: number, rows: number): number | null {
	const room = Math.min(Math.ceil(rows / 2), rows - ROWS_ABOVE);
	return cols < LEAST_OPEN_COLS || room < LEAST_OPEN_ROWS ? null : room;
}

/** The light crosses the finished part once per flow; without motion it stands. */
export function footerMoves(facts: StoneFacts): boolean {
	return facts.clock !== null && facts.ask === null && (facts.tasks?.done ?? 0) > 0 && continuousMotionAllowed();
}

function footerColours(): StoneColours {
	const depth = colorDepth();
	const shape = !asciiOnly() && !screenReaderMode() && (depth === "truecolor" || depth === "256");
	return { light: terminalBackground() === "light", ground: null, depth, shape };
}

export const renderOpenFooterRows = (facts: OpenStoneFacts, width: number, room: number): string[] =>
	drawOpenStone(facts, width, room, footerColours());

export function renderFooterRows(facts: StoneFacts, now: number, width: number): string[] {
	// It enters and leaves dark, so the start of the next crossing is no jump.
	const glint = footerMoves(facts) ? ((now % MOTION_FLOW_MS) / MOTION_FLOW_MS) * 1.8 - 0.4 : undefined;
	const draw = (shown: StoneFacts) => drawStone(shown, Math.max(1, Math.floor(width)), footerColours(), glint);
	if (tierPolicy().footerRows > 1) return draw(facts);
	// The one row is the middle one, with the words it cannot do without.
	return draw({ ...facts, running: 0, level: "", autonomy: "" }).slice(1, 2);
}
