// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { formatCount } from "../core/format-time.js";
import { tierPolicy, tierRevision } from "../core/presentation-tier.js";
import { type CacheMark, cacheMarksFact } from "../core/telemetry/cache-marks.js";
import type { CacheReportV1 } from "../core/telemetry/dto.js";
import type { TelemetryHub } from "../core/telemetry/hub.js";
import type { ContextPrunedPayload } from "../core/telemetry/live-events.js";
import { stripUsageClause, usageFigure, usageKnownAmount, usageUnmeasured } from "../core/views/usage-words.js";
import { estimateAgentMessageTokens } from "../domains/session/context-accounting.js";
import type { ContextLedger, ContextLedgerCategory } from "../domains/session/context-ledger.js";
import type { TelemetryReadModel, TelemetryView } from "../domains/telemetry/contract.js";
import { matchesKey, type TuiMouseEventResult, truncateToWidth, visibleWidth } from "../engine/tui.js";
import type { AgentMessage } from "../engine/types.js";
import type { ChatLoopEvent } from "../session-control/chat-loop.js";
import { coldReasonList } from "../session-control/cold-reasons.js";
import { contextCategorySwatch, contextCategoryToken, contextPercentRole } from "./context-meter.js";
import type { RailFocusHint, RailFocusOwner } from "./keyboard-owner.js";
import type { TranscriptSide } from "./layout.js";
import { type MotionClock, tuiMotionAllowed } from "./motion.js";
import { GLYPH, type PancodeToken, padAnsi, pancodeTheme } from "./theme/index.js";
import { skinEpoch } from "./theme/tokens.js";

/**
 * The context board: the context window drawn as a well that fills from the floor, beside the fullscreen transcript.
 * The stack is measured: a model call's provider usage sets it, the prompt it sent fills the well in order,
 * and the prompt's growth since the call before drops in as a wide piece and the call's reply as a tall one. Two
 * channels draw each cell: its colour is the /context category its tokens count in, split the way /context splits
 * them, and its glyph is solid when the provider served it from cache and hatched when the call prefilled it again.
 * A `context.pruned` event clears the cells it removed: a summary leaves one block where many were, an eviction none.
 * The gutter pins the cache breakpoints the last call's request carried (`call.settled` cacheMarks), at the block each
 * one closes.
 *
 * Hidden, it subscribes to nothing and costs nothing. Shown, it rebuilds from the live messages' usage and repaints
 * only at a call's end, a pruning, or a resize; the animation is a few frames on the shared motion clock.
 *
 * It stays passive until explicitly focused (keys spec row F): then Up and Down walk the summary, the legend and the
 * session facts, and Enter on the summary, labeled Inspect context, opens the read-only /context view. Nothing on the
 * board runs a command.
 */

type BlockKind = "pin" | "input" | "reply" | "summary";
interface Block {
	readonly id: number;
	readonly kind: BlockKind;
	/** The /context category these tokens count in, which paints the block in /context's colour. */
	readonly category: ContextLedgerCategory;
	tokens: number;
}

/** The categories the session's pinned prefix holds, in /context's order: the compiled prompt and the tool schemas. */
const PIN_CATEGORIES: ReadonlySet<ContextLedgerCategory> = new Set([
	"system",
	"tools",
	"agents",
	"skills",
	"memory",
	"project",
]);

interface BoardState {
	blocks: Block[];
	nextId: number;
	/** Prefix tokens the next request can still read from cache: the last call's read, cut at any pruning since. */
	cached: number;
	/** A main call of this turn broke the cache: the prefix it read ends here, and the break says why. */
	breakAt: number | null;
	lastBreak: CacheReportV1["breaks"][number] | null;
	/** The cache breakpoints the last call's request carried; a resumed session's messages carry none until a call. */
	marks: CacheMark[];
}

type Animation =
	| { readonly type: "drop"; readonly block: Block; frame: number }
	| { readonly type: "clear"; readonly before: Block[]; readonly ranges: Array<[number, number]>; frame: number };

const DROP_FRAMES = 6;
const CLEAR_FRAMES = 4;
const FRAME_MS = 45;
const MIN_MAIN_COLUMNS = 60;
/** The legend's categories in /context's prompt order; a category holding no tokens has no row. */
const LEGEND: ReadonlyArray<readonly [ContextLedgerCategory, string]> = [
	["system", "system"],
	["tools", "tools"],
	["agents", "agents"],
	["skills", "skills"],
	["project", "project"],
	["memory", "memory"],
	["messages", "messages"],
	["toolResults", "results"],
];
/** The two-column key rows' left column: a one-cell swatch, a space and the longest left label. */
const LEGEND_COLUMN = 2 + "cached".length;
const CLOSE_TARGET = "[×]";

/** Each category's tokens as /context attributes them, in prompt order; the in-flight turn counts in messages. */
function legendSegments(
	ledger: ContextLedger,
): Array<{ category: ContextLedgerCategory; label: string; tokens: number }> {
	const byCategory = new Map<ContextLedgerCategory, number>();
	for (const group of ledger.groups) {
		if (group.tokens <= 0) continue;
		const key = group.category === "pending" || group.category === "streaming" ? "messages" : group.category;
		byCategory.set(key, (byCategory.get(key) ?? 0) + group.tokens);
	}
	return LEGEND.flatMap(([category, label]) => {
		const tokens = byCategory.get(category) ?? 0;
		return tokens > 0 ? [{ category, label, tokens }] : [];
	});
}

/** `left` and `right` at the two ends of `width`, `left` cut first. */
function spread(left: string, right: string, width: number): string {
	const room = Math.max(1, width - visibleWidth(right) - 1);
	const fitted = truncateToWidth(left, room, GLYPH.ellipsis, false);
	return `${fitted}${" ".repeat(Math.max(1, width - visibleWidth(fitted) - visibleWidth(right)))}${right}`;
}

function emptyState(): BoardState {
	return {
		blocks: [],
		nextId: 0,
		cached: 0,
		breakAt: null,
		lastBreak: null,
		marks: [],
	};
}

const sumTokens = (blocks: readonly Block[]): number => blocks.reduce((sum, block) => sum + block.tokens, 0);

function pushBlock(state: BoardState, kind: BlockKind, category: ContextLedgerCategory, tokens: number): Block {
	const block = { id: state.nextId++, kind, category, tokens };
	state.blocks.push(block);
	return block;
}

/**
 * Take `tokens` off the oldest blocks past the pin, the trailing reply first when `replyFirst` and blocks of
 * `prefer` before any other when given; returns the spans in the layout before the cut, which the clearing draws.
 */
function shrink(
	state: BoardState,
	tokens: number,
	replyFirst: boolean,
	prefer?: ContextLedgerCategory,
): Array<[number, number]> {
	const ranges: Array<[number, number]> = [];
	let left = tokens;
	const starts = state.blocks.map((_, index) => sumTokens(state.blocks.slice(0, index)));
	const end = sumTokens(state.blocks);
	const last = state.blocks.at(-1);
	if (replyFirst && last?.kind === "reply") {
		const cut = Math.min(left, last.tokens);
		ranges.push([end - cut, end]);
		last.tokens -= cut;
		left -= cut;
	}
	const taken = state.blocks.map(() => 0);
	for (const pass of prefer ? [prefer, null] : [null]) {
		state.blocks.forEach((block, index) => {
			// The pin and a summary are never what a provider stops receiving: a compaction's estimate settles on the turns.
			if (left <= 0 || block.kind === "pin" || block.kind === "summary") return;
			if (pass !== null && block.category !== pass) return;
			const cut = Math.min(left, block.tokens);
			if (cut <= 0) return;
			const start = (starts[index] ?? 0) + (taken[index] ?? 0);
			ranges.push([start, start + cut]);
			taken[index] = (taken[index] ?? 0) + cut;
			block.tokens -= cut;
			left -= cut;
		});
	}
	state.blocks = state.blocks.filter((block) => block.tokens > 0);
	return ranges.sort((a, b) => a[0] - b[0]);
}

/**
 * One model call's usage: the prompt's growth and the reply become pieces; the cache read sets the cold prefix. The
 * growth splits as /context splits the conversation: `results` (the tool results sent since the call before, by the
 * same estimate) are tool results, and the rest, framing and tokenizer residual included, is messages.
 */
function observeCall(
	state: BoardState,
	message: Extract<AgentMessage, { role: "assistant" }>,
	ledger: ContextLedger,
	sent: ReadonlyArray<AgentMessage>,
): Block[] {
	const usage = message.usage;
	state.marks = cacheMarksFact(message).cacheMarks ?? [];
	const prompt = usage.input + usage.cacheRead + usage.cacheWrite;
	if (prompt <= 0) return [];
	if (state.blocks.length === 0) {
		const pin = ledger.meter.filter((group) => PIN_CATEGORIES.has(group.category) && group.tokens > 0);
		const total = pin.reduce((sum, group) => sum + group.tokens, 0);
		// A prefix estimate larger than the measured prompt scales down, as /context caps it (reconcileSnapshot).
		const scale = total > prompt ? prompt / total : 1;
		for (const group of pin) {
			const tokens = Math.floor(group.tokens * scale);
			if (tokens > 0) pushBlock(state, "pin", group.category, tokens);
		}
	}
	const growth = prompt - sumTokens(state.blocks);
	// A prompt smaller than the stack lost what the provider no longer received: reasoning first, then the oldest.
	if (growth < 0) shrink(state, -growth, true);
	const dropped: Block[] = [];
	if (growth > 0) {
		let results = 0;
		for (const message of sent) results += message.role === "toolResult" ? estimateAgentMessageTokens(message) : 0;
		const resultTokens = Math.min(results, growth);
		if (resultTokens > 0) dropped.push(pushBlock(state, "input", "toolResults", resultTokens));
		if (growth > resultTokens) dropped.push(pushBlock(state, "input", "messages", growth - resultTokens));
	}
	state.cached = usage.cacheRead;
	if (usage.output > 0) dropped.push(pushBlock(state, "reply", "messages", usage.output));
	return dropped;
}

/** A pruning removed `tokensBefore - tokensAfter`: a summary keeps the rest of the blocks it took as one. */
function observePrune(state: BoardState, event: ContextPrunedPayload): Array<[number, number]> {
	const removed = Math.max(0, event.tokensBefore - event.tokensAfter);
	if (removed === 0 || state.blocks.length === 0) return [];
	let ranges: Array<[number, number]>;
	if (event.stage === "llm_summary" || event.stage === "step_checkpoint") {
		const firstTurn = state.blocks.findIndex((block) => block.kind !== "pin");
		if (firstTurn < 0) return [];
		let taken = 0;
		let end = firstTurn;
		while (end < state.blocks.length && taken < removed) taken += state.blocks[end++]?.tokens ?? 0;
		const start = sumTokens(state.blocks.slice(0, firstTurn));
		ranges = [[start, start + taken]];
		const summary = taken - removed;
		// /context counts a compaction summary in Messages.
		const kept: Block[] =
			summary > 0 ? [{ id: state.nextId++, kind: "summary", category: "messages", tokens: summary }] : [];
		state.blocks.splice(firstTurn, end - firstTurn, ...kept);
	} else {
		// Superseded reads and working-set evictions stub tool output first; the event names no split, only a total.
		ranges = shrink(state, removed, false, "toolResults");
	}
	state.cached = Math.min(state.cached, ranges[0]?.[0] ?? state.cached);
	return ranges;
}

/**
 * A pruning's split is a model: the event names a total, not which messages left or how large a summary is. Once the
 * turn settles, the turns' blocks take /context's tool-result total and messages keep the rest, each block scaled in
 * place, so order and the stack's height do not change.
 */
function alignToLedger(state: BoardState, ledger: ContextLedger): void {
	const turns = state.blocks.filter((block) => block.kind !== "pin");
	const total = sumTokens(turns);
	const results = sumTokens(turns.filter((block) => block.category === "toolResults"));
	const target = Math.min(total, ledger.groups.find((group) => group.category === "toolResults")?.tokens ?? 0);
	if (results === 0 || results === total || results === target) return;
	const [resultScale, messageScale] = [target / results, (total - target) / (total - results)];
	for (const block of turns) {
		block.tokens = Math.round(block.tokens * (block.category === "toolResults" ? resultScale : messageScale));
	}
	state.blocks = state.blocks.filter((block) => block.tokens > 0);
}

function seedState(messages: ReadonlyArray<AgentMessage>, ledger: ContextLedger): BoardState {
	const state = emptyState();
	let sent: AgentMessage[] = [];
	for (const message of messages) {
		if (message.role === "assistant") {
			observeCall(state, message, ledger, sent);
			sent = [];
		} else {
			sent.push(message);
		}
	}
	return state;
}

function wellWidth(columns: number): number {
	return Math.max(8, Math.min(12, Math.floor(columns / 10)));
}

/** Rail columns for a well `cells` wide: border, gap, two walls, the cells, and the marker column. */
const railWidth = (cells: number): number => 2 * cells + 5;

interface Frame {
	state: BoardState;
	ledger: ContextLedger;
	animation: Animation | undefined;
	cells: number;
	rows: number;
}

/** Colour runs of same-colour cells as one span each. */
function paintRuns(cells: ReadonlyArray<readonly [PancodeToken, string]>): string {
	const theme = pancodeTheme();
	let out = "";
	let start = 0;
	for (let index = 1; index <= cells.length; index += 1) {
		const token = cells[start]?.[0];
		if (index < cells.length && cells[index]?.[0] === token) continue;
		if (token) {
			const text = cells
				.slice(start, index)
				.map(([, glyph]) => glyph)
				.join("");
			out += theme.fg(token, text);
		}
		start = index;
	}
	return out;
}

/**
 * Where each breakpoint sits in the stack: the install prefix inside the system prompt, whose token offset no data
 * states, at the end of the system block; the system mark past the whole pin, since the compiled prompt holds the
 * agents, skills, memory and project parts; the tool mark at the end of the tool schemas; the rolling turn mark on the
 * request's last message, below the reply it produced.
 */
function markOffsetEntries(
	blocks: readonly Block[],
	marks: readonly CacheMark[],
): Array<{ mark: CacheMark; offset: number }> {
	const endOf = (match: (block: Block) => boolean): number | null => {
		const index = blocks.map(match).lastIndexOf(true);
		return index < 0 ? null : sumTokens(blocks.slice(0, index + 1));
	};
	const last = blocks.at(-1);
	const offsets: Record<CacheMark, number | null> = {
		install: endOf((block) => block.kind === "pin" && block.category === "system"),
		system: endOf((block) => block.kind === "pin"),
		tools: endOf((block) => block.kind === "pin" && block.category === "tools"),
		turn: blocks.length > 0 ? sumTokens(blocks) - (last?.kind === "reply" ? last.tokens : 0) : null,
	};
	return marks.flatMap((mark) => {
		const offset = offsets[mark];
		return offset !== null && offset > 0 ? [{ mark, offset }] : [];
	});
}

function markOffsets(blocks: readonly Block[], marks: readonly CacheMark[]): number[] {
	return markOffsetEntries(blocks, marks).map((entry) => entry.offset);
}

/**
 * Paint the well rows top to bottom. A cell takes the block whose tokens cover its middle: its colour is that block's
 * /context category, and it is solid below the cached prefix and hatched above it, so a break hatches every row past
 * it whatever it holds.
 */
function paintWell(frame: Frame): string[] {
	const theme = pancodeTheme();
	const { state, ledger, animation, cells: width, rows } = frame;
	const blocks =
		animation?.type === "clear"
			? animation.before
			: animation?.type === "drop"
				? state.blocks.filter((block) => block.id < animation.block.id)
				: state.blocks;
	const total = sumTokens(blocks);
	const window = ledger.contextWindow > 0 ? ledger.contextWindow : Math.max(1, sumTokens(state.blocks) * 1.25);
	const perCell = window / (width * rows);
	const trigger = ledger.reserveTokens > 0 ? window - ledger.reserveTokens : null;
	const triggerRow = trigger !== null ? Math.min(rows - 1, Math.floor(trigger / perCell / width)) : -1;
	const breakRow = state.breakAt !== null && !animation ? Math.floor(state.breakAt / perCell / width) : -1;
	const flashOn = animation?.type === "clear" && animation.frame % 2 === 0;
	const pinRows = new Set(
		markOffsets(blocks, state.marks).map((end) =>
			Math.min(rows - 1, Math.floor(Math.max(0, end / perCell - 0.5) / width)),
		),
	);
	// The falling piece is prefilled this call: a wide slab for new input, a one-cell column for a reply, landing on
	// the stack's surface.
	let piece: { left: number; top: number; width: number; count: number; token: PancodeToken } | null = null;
	if (animation?.type === "drop") {
		const count = Math.max(1, Math.round(animation.block.tokens / perCell));
		const pieceWidth = animation.block.kind === "reply" ? 1 : Math.min(width, count);
		const height = Math.ceil(count / pieceWidth);
		const surface = rows - Math.ceil(total / perCell / width);
		const progress = animation.frame / DROP_FRAMES;
		// Ease out: the piece enters above the well and decelerates onto the surface.
		const top = Math.round(-height + surface * progress * (2 - progress));
		piece = {
			left: Math.min(width - pieceWidth, Math.floor(total / perCell) % width),
			top,
			width: pieceWidth,
			count,
			token: contextCategoryToken(animation.block.category),
		};
	}
	const lines: string[] = [];
	for (let screenRow = 0; screenRow < rows; screenRow += 1) {
		const row = rows - 1 - screenRow;
		const painted: Array<readonly [PancodeToken, string]> = [];
		let blockIndex = 0;
		let blockEnd = blocks[0]?.tokens ?? 0;
		for (let col = 0; col < width; col += 1) {
			const middle = (row * width + col + 0.5) * perCell;
			const pieceCell = piece ? (screenRow - piece.top) * piece.width + (col - piece.left) : -1;
			if (
				piece &&
				screenRow >= piece.top &&
				col >= piece.left &&
				col < piece.left + piece.width &&
				pieceCell < piece.count
			) {
				painted.push([piece.token, GLYPH.wellHatched]);
			} else if (middle >= total) {
				painted.push(row === triggerRow ? ["warning", GLYPH.wellTrigger] : ["meterFree", GLYPH.wellEmpty]);
			} else if (animation?.type === "clear" && animation.ranges.some(([a, b]) => middle >= a && middle < b)) {
				painted.push(["warning", flashOn ? GLYPH.wellFlash : GLYPH.wellEmpty]);
			} else {
				while (middle >= blockEnd && blockIndex < blocks.length - 1) {
					blockIndex += 1;
					blockEnd += blocks[blockIndex]?.tokens ?? 0;
				}
				painted.push([
					contextCategoryToken(blocks[blockIndex]?.category ?? "messages"),
					middle >= state.cached ? GLYPH.wellHatched : GLYPH.wellCell,
				]);
			}
		}
		const marker =
			row === breakRow
				? theme.fg("error", GLYPH.error)
				: pinRows.has(row)
					? theme.fg("info", GLYPH.wellPin)
					: row === triggerRow
						? theme.fg("warning", GLYPH.wellMarker)
						: " ";
		lines.push(
			`${theme.fg("border", GLYPH.wellWallLeft)}${paintRuns(painted)}${theme.fg("border", GLYPH.wellWallRight)}${marker}`,
		);
	}
	return lines;
}

/** The cache figures the read model folded for the session, as /usage and the exit card state them. */
function scoreRows(cache: CacheReportV1 | undefined, inner: number): Array<[string, string]> {
	const share = cache?.share;
	const measured = share !== undefined && !("kind" in share.fact) && share.fact.coverage.measured > 0;
	const rawHit = measured ? share.display : GLYPH.none;
	const hit = visibleWidth(`cache hit ${rawHit}`) > inner ? stripUsageClause(rawHit) : rawHit;
	const breaks = cache ? `${cache.breaks.length}` : GLYPH.none;
	const read = cache ? usageKnownAmount(cache.cacheRead) : null;
	return [
		["cache hit", hit],
		["from cache", read === null ? GLYPH.none : formatCount(read)],
		[
			"breaks",
			cache && cache.breaks.length > 0 && !usageUnmeasured(cache.breakUsd)
				? `${breaks} ${GLYPH.sep} ${usageFigure(cache.breakUsd)}`
				: breaks,
		],
	];
}

/** Two lines naming the lever the board's state calls for: the commands are the real ones. */
function hint(state: BoardState, ledger: ContextLedger): [PancodeToken, string, string] {
	const last = state.lastBreak;
	if (state.breakAt !== null && last) {
		const reasons = last.expectedColdReasons ?? [];
		if (reasons.length > 0) return ["error", "cache broke after", coldReasonList(reasons)];
		// A provider that read nothing from an unchanged prefix gives no section; its display is only "unknown".
		const section = last.firstDivergentSection;
		const known =
			(section.fact.kind === "measured" || section.fact.kind === "estimated") && typeof section.fact.value === "string";
		return known
			? ["error", "cache broke after", `${section.display} changed`]
			: ["error", "cache broke:", "cause not reported"];
	}
	const trigger = ledger.contextWindow - ledger.reserveTokens;
	if (ledger.reserveTokens > 0 && ledger.usedTokens >= trigger - ledger.contextWindow * 0.05) {
		return ["warning", "near the trigger:", "/compact frees room"];
	}
	if (state.blocks.length === 0) return ["annotation", "fills as calls land", ""];
	return ["annotation", "/context explains it", ""];
}

const ledgerKey = (ledger: ContextLedger): string =>
	`${ledger.contextWindow}|${ledger.reserveTokens}|${ledger.usedTokens}|${ledger.percent}|${ledger.groups.map((group) => group.tokens).join(",")}`;

export interface ContextBoardOptions {
	chat: {
		onEvent(handler: (event: ChatLoopEvent) => void): () => void;
		onSessionReset?(handler: () => void): () => void;
		contextLedger(): ContextLedger;
		isStreaming(): boolean;
		screenWindow(): { messages: ReadonlyArray<AgentMessage> } | null;
	};
	bus: Pick<TelemetryHub, "subscribe">;
	/** The read model the score is read from; absent shows no score. */
	telemetry?: Pick<TelemetryReadModel, "live" | "subscribe">;
	motion: MotionClock;
	terminal: { readonly columns: number; readonly rows?: number | undefined };
	requestRender(): void;
	/** Open the read-only /context inspection; absent, the summary has no Enter. */
	inspect?(): void;
	/** The board took or gave back the keyboard, or its selection moved: what the footer names has changed. */
	onFocusChange?(): void;
}

export interface ContextBoard extends TranscriptSide, RailFocusOwner {
	/** Show or hide the board; false when the terminal is too narrow to show it. */
	toggle(): boolean;
	dispose(): void;
}

/** The main calls' breaks the read model newly lists; a side call's break is not this prefix's. */
function newMainBreaks(view: TelemetryView, cache: CacheReportV1, seen: Set<string>): CacheReportV1["breaks"] {
	const fresh = cache.breaks.filter((entry) => !seen.has(entry.attemptId));
	for (const entry of fresh) seen.add(entry.attemptId);
	if (fresh.length === 0) return [];
	const main = new Set(view.calls({ roles: ["main"] }).calls.map((call) => call.attemptId));
	return fresh.filter((entry) => main.has(entry.attemptId));
}

/** Show or hide the board; what stops it showing when it cannot, for the operator. */
export function toggleContextBoard(board: ContextBoard | null): string | null {
	if (board?.toggle()) return null;
	return board
		? "The context board needs a wider terminal."
		: "The context board shows beside the fullscreen transcript: set interface.mode to fullscreen.";
}

export function createContextBoard(options: ContextBoardOptions): ContextBoard {
	let shown = false;
	let state = emptyState();
	let ledger: ContextLedger | null = null;
	let score: CacheReportV1 | undefined;
	const seenBreaks = new Set<string>();
	const queue: Animation[] = [];
	let revision = 0;
	let cached: { key: string; lines: string[] } | null = null;
	let unsubscribe: Array<() => void> = [];
	// A session reset fires before the chat loop swaps the messages and the ledger: the next render reseeds.
	let stale = false;
	// A resumed session's messages reach the board with the runtime, which is built after boot: it seeds once more then.
	let awaitingRuntime = false;
	let terminalSize = "";
	// A pruning since the turn settled: the next settle aligns the board's split with /context's.
	let pruned = false;
	// The messages sent since the last call: the next call's growth carries them.
	let sent: AgentMessage[] = [];
	const listeners: Array<() => void> = [];
	const motionId = "context-board";
	let focused = false;
	/** A press reached the board since `watchPress` last asked (#44). */
	let pressLanded = false;
	/** Index into `stopRows`; 0 is the summary. */
	let selected = 0;
	/** The drawn rows Up and Down walk: the summary, legend, used and session facts; never the well or a heading. */
	let stopRows: number[] = [];
	/** Top-row pointer targets for clicking the title (opens `/context`) or `[×]` (closes the rail). */
	let headerHit: { start: number; end: number } | null = null;
	let closeHit: { start: number; end: number } | null = null;

	const changed = (): void => {
		revision += 1;
		options.requestRender();
	};
	const animate = (next: Animation[]): void => {
		if (!tuiMotionAllowed()) return;
		const idle = queue.length === 0;
		queue.push(...next);
		if (!idle || queue.length === 0) return;
		options.motion.start(motionId, {
			kind: "oneshot",
			intervalMs: FRAME_MS,
			onTick: () => {
				const head = queue[0];
				if (!head) return false;
				head.frame += 1;
				if (head.frame >= (head.type === "drop" ? DROP_FRAMES : CLEAR_FRAMES)) queue.shift();
				revision += 1;
				return queue.length > 0;
			},
			onFinish: () => {
				queue.length = 0;
				revision += 1;
			},
		});
	};
	const readScore = (): void => {
		const view = options.telemetry?.live() ?? null;
		score = view?.cache();
		if (!view || !score) return;
		const main = newMainBreaks(view, score, seenBreaks);
		const last = main.at(-1);
		if (last) {
			state.breakAt = state.cached;
			state.lastBreak = last;
		}
	};
	const reseed = (): void => {
		const window = options.chat.screenWindow();
		awaitingRuntime = window === null;
		ledger = options.chat.contextLedger();
		state = seedState(window?.messages ?? [], ledger);
		sent = [];
		seenBreaks.clear();
		for (const entry of options.telemetry?.live()?.cache().breaks ?? []) seenBreaks.add(entry.attemptId);
		readScore();
		queue.length = 0;
		options.motion.stop(motionId);
	};
	const onEvent = (event: ChatLoopEvent): void => {
		if (event.type === "message_end" && event.message.role === "assistant") {
			ledger = options.chat.contextLedger();
			const dropped = observeCall(state, event.message, ledger, sent);
			sent = [];
			animate(dropped.map((block) => ({ type: "drop", block, frame: 0 })));
			changed();
		} else if (event.type === "message_end") {
			sent.push(event.message);
		} else if (event.type === "agent_start") {
			// A break stays named until the operator's next turn starts, not just until the next call of its own.
			state.breakAt = null;
			state.lastBreak = null;
			changed();
		} else if (event.type === "agent_end") {
			ledger = options.chat.contextLedger();
			if (pruned) alignToLedger(state, ledger);
			pruned = false;
			changed();
		}
	};
	const subscribe = (): void => {
		unsubscribe = [
			options.chat.onEvent(onEvent),
			options.bus.subscribe("context.pruned", (event) => {
				const before = state.blocks.map((block) => ({ ...block }));
				const ranges = observePrune(state, event);
				pruned = true;
				ledger = options.chat.contextLedger();
				if (ranges.length > 0) animate([{ type: "clear", before, ranges, frame: 0 }]);
				changed();
			}),
			// A settled call's journal batch lands just after its chat event: the score is read once per batch.
			...(options.telemetry
				? [
						options.telemetry.subscribe("calls", () => {
							readScore();
							changed();
						}),
					]
				: []),
			...(options.chat.onSessionReset
				? [
						options.chat.onSessionReset(() => {
							stale = true;
							changed();
						}),
					]
				: []),
		];
	};
	const boardWidth = (): number => railWidth(wellWidth(options.terminal.columns));

	// The split measures the board at its own width, the PanTerm rail's columns already taken, then draws it at the
	// board's width: a measure that would leave the transcript too few columns hides it for that frame.
	const setFocused = (next: boolean): void => {
		if (focused === next) return;
		focused = next;
		selected = 0;
		options.onFocusChange?.();
		options.requestRender();
	};

	const render = (width: number, viewportRows: number): string[] => {
		const lines = paint(width, viewportRows);
		// A board the split no longer draws cannot hold the keyboard; the composer gets it back, no key sent.
		if (lines.length === 0 && focused) queueMicrotask(() => setFocused(false));
		const row = focused ? stopRows[selected] : undefined;
		const line = row === undefined ? undefined : lines[row];
		if (line === undefined) return lines;
		const theme = pancodeTheme();
		const border = theme.fg("border", GLYPH.rail);
		if (!line.startsWith(border)) return lines;
		// The border cell becomes a pointer, so the selection reads without color.
		const marked = [...lines];
		marked[row as number] =
			`${theme.paint(GLYPH.right, { fg: "selectedOption", bold: true })}${line.slice(border.length)}`;
		return marked;
	};

	const paint = (width: number, viewportRows: number): string[] => {
		if (!shown || (width > boardWidth() && width - boardWidth() < MIN_MAIN_COLUMNS)) {
			headerHit = null;
			closeHit = null;
			return [];
		}
		if (stale || (awaitingRuntime && options.chat.screenWindow() !== null)) {
			stale = false;
			reseed();
			revision += 1;
		}
		// A model or setting change moves the window and the trigger between calls; no call is in flight to carry it.
		if (!options.chat.isStreaming() || ledger === null) {
			const next = options.chat.contextLedger();
			if (ledger === null || ledgerKey(next) !== ledgerKey(ledger)) revision += 1;
			ledger = next;
		}
		// The first frame after a resize lays out at the old viewport height, and one that opens the board on the welcome
		// at none; the next one sees the new.
		const size = `${options.terminal.columns}x${options.terminal.rows ?? 0}`;
		if (size !== terminalSize) {
			if (terminalSize !== "" || viewportRows === 0) options.requestRender();
			terminalSize = size;
		}
		const cells = wellWidth(options.terminal.columns);
		const panelWidth = railWidth(cells);
		const policy = tierPolicy();
		const compact = !policy.evidence;
		const detailed = policy.provenance;
		const segments = compact ? [] : legendSegments(ledger);
		const markEntries = detailed ? markOffsetEntries(state.blocks, state.marks) : [];
		const triggerTokens =
			detailed && ledger.reserveTokens > 0 ? Math.max(0, ledger.contextWindow - ledger.reserveTokens) : null;
		const factsCount = compact ? 1 : segments.length + 3;
		const detailedCount = detailed ? (triggerTokens !== null ? 1 : 0) + Math.max(1, markEntries.length) : 0;
		const sessionCount = compact ? 0 : 5 + detailedCount;
		// Title + floor + facts + (Session heading + session rows when not compact).
		const nonWellRows = 2 + factsCount + (compact ? 0 : 1 + sessionCount);
		const height = Math.max(nonWellRows + 3, viewportRows);
		const inspectable = focused && options.inspect !== undefined;
		const key = `${panelWidth}|${height}|${revision}|${skinEpoch()}|${tierRevision()}|${inspectable}`;
		if (cached?.key === key) return cached.lines;
		const inner = panelWidth - 2;
		const theme = pancodeTheme();
		const border = theme.fg("border", GLYPH.rail);
		const row = (text: string): string =>
			`${border} ${padAnsi(truncateToWidth(text, inner, GLYPH.ellipsis, false), inner)}`;
		const used = `${formatCount(ledger.usedTokens)} / ${ledger.contextWindow > 0 ? formatCount(ledger.contextWindow) : "?"}`;
		const entry = (swatch: string, label: string): string => `${swatch} ${theme.fg("annotation", label)}`;
		const legendRow = (left: string, right: string): string => row(`${padAnsi(left, LEGEND_COLUMN)} ${right}`);
		const facts = compact
			? [row(`${theme.fg("counter", used)} ${theme.fg("annotation", "used")}`)]
			: [
					...segments.map(({ category, label, tokens }) =>
						row(spread(entry(contextCategorySwatch(category), label), theme.fg("counter", formatCount(tokens)), inner)),
					),
					legendRow(
						entry(theme.fg("annotation", GLYPH.wellCell.slice(0, 1)), "cached"),
						entry(theme.fg("annotation", GLYPH.wellHatched.slice(0, 1)), "prefill"),
					),
					legendRow(entry(theme.fg("info", GLYPH.wellPin), "pin"), entry(theme.fg("warning", GLYPH.wellMarker), "compact")),
					row(`${theme.fg("counter", used)} ${theme.fg("annotation", "used")}`),
				];
		const [adviceToken, advice, adviceMore] = hint(state, ledger);
		const detailedRows = detailed
			? [
					...(triggerTokens !== null
						? [row(spread(theme.fg("annotation", "trigger"), theme.fg("counter", formatCount(triggerTokens)), inner))]
						: []),
					...(markEntries.length > 0
						? markEntries.map(({ mark, offset }) =>
								row(spread(theme.fg("annotation", `mark ${mark}`), theme.fg("counter", formatCount(offset)), inner)),
							)
						: [row(spread(theme.fg("annotation", "marks"), theme.fg("counter", GLYPH.none), inner))]),
				]
			: [];
		const session = compact
			? []
			: [
					...scoreRows(score, inner).map(([label, figure]) =>
						row(`${theme.fg("annotation", label)} ${theme.fg("counter", figure)}`),
					),
					...detailedRows,
					...[advice, adviceMore].map((text) => (text === "" ? "" : row(theme.fg(adviceToken, text)))),
				];
		const rows = height - nonWellRows;
		const percent = ledger.percent;
		const percentText = percent === null ? "?" : `${Math.round(percent)}%`;
		const closeWidth = visibleWidth(CLOSE_TARGET);
		const rightPlain = `${percentText} ${CLOSE_TARGET}`;
		const titleText = inspectable ? "Inspect context" : "Context";
		const titleRoom = Math.max(1, inner - visibleWidth(rightPlain) - 1);
		const shownTitle = truncateToWidth(titleText, titleRoom, GLYPH.ellipsis, false);
		const title = theme.style("sectionHeading", shownTitle, { bold: true });
		const titlePad = Math.max(1, inner - visibleWidth(shownTitle) - visibleWidth(rightPlain));
		const closeStart = 2 + inner - closeWidth;
		headerHit = { start: 2, end: closeStart };
		closeHit = { start: closeStart, end: 2 + inner };
		const well = paintWell({ state, ledger, animation: queue[0], cells, rows }).map((line) => `${border} ${line}`);
		const lines = [
			row(
				`${title}${" ".repeat(titlePad)}${theme.fg(contextPercentRole(percent), percentText)} ${theme.fg("keyboardHint", CLOSE_TARGET)}`,
			),
			...well,
			row(theme.fg("border", GLYPH.wellFloor.repeat(2 * cells + 2))),
			...facts,
			...(compact
				? []
				: [
						row(theme.style("sectionHeading", "Session", { bold: true })),
						...session.map((line) => (line === "" ? row("") : line)),
					]),
		];
		const factsAt = 2 + well.length;
		const sessionAt = factsAt + facts.length + 1;
		stopRows = [
			0,
			...facts.map((_, i) => factsAt + i),
			...(compact ? [] : session.flatMap((line, i) => (line === "" ? [] : [sessionAt + i]))),
		];
		if (selected >= stopRows.length) selected = Math.max(0, stopRows.length - 1);
		cached = { key, lines };
		return lines;
	};

	const setShown = (next: boolean): void => {
		if (shown === next) return;
		shown = next;
		if (!shown) setFocused(false);
		if (shown) {
			reseed();
			subscribe();
		} else {
			for (const off of unsubscribe) off();
			unsubscribe = [];
			options.motion.stop(motionId);
			queue.length = 0;
			cached = null;
			stale = false;
			awaitingRuntime = false;
		}
		for (const listener of listeners) listener();
		changed();
	};

	return {
		render,
		invalidate: () => {
			cached = null;
		},
		shown: () => shown,
		toggle(): boolean {
			if (!shown && options.terminal.columns - boardWidth() < MIN_MAIN_COLUMNS) return false;
			setShown(!shown);
			return true;
		},
		onShownChange: (listener) => listeners.push(listener),
		dispose: () => setShown(false),
		isFocused: () => focused && shown,
		canFocus: () => shown || options.terminal.columns - boardWidth() >= MIN_MAIN_COLUMNS,
		focus(): boolean {
			if (!shown) {
				if (options.terminal.columns - boardWidth() < MIN_MAIN_COLUMNS) return false;
				setShown(true);
			}
			setFocused(true);
			return true;
		},
		blur: () => setFocused(false),
		// Top-row clicks open `/context` (title) or close the rail (`[×]`); clicks below still allow text selection.
		handleMouse(event): TuiMouseEventResult | undefined {
			if (event.type === "press") pressLanded = true;
			if (!shown || event.shift || event.ctrl || event.alt || event.button !== "left") return undefined;
			if (event.y !== 0) return undefined;
			if (closeHit !== null && event.x >= closeHit.start && event.x < closeHit.end) {
				if (event.type !== "press") return { handled: true, render: false };
				setShown(false);
				return { handled: true, render: true };
			}
			if (options.inspect && headerHit !== null && event.x >= headerHit.start && event.x < headerHit.end) {
				if (event.type !== "press") return { handled: true, render: false };
				options.inspect();
				return { handled: true, render: true };
			}
			return undefined;
		},
		watchPress(): () => void {
			pressLanded = false;
			return () => {
				if (!pressLanded) setFocused(false);
			};
		},
		handleFocusKey(data: string): boolean {
			if (!focused || !shown) return false;
			if (matchesKey(data, "escape")) setFocused(false);
			else if (matchesKey(data, "up")) selected = Math.max(0, selected - 1);
			else if (matchesKey(data, "down")) selected = Math.min(Math.max(0, stopRows.length - 1), selected + 1);
			else if (matchesKey(data, "enter")) {
				// Only the summary has a destination; Enter on a fact does nothing rather than guess one.
				if (selected === 0) options.inspect?.();
			} else return false;
			// The footer refreshed before this key landed; it has to read the selection the key left.
			options.onFocusChange?.();
			options.requestRender();
			return true;
		},
		focusHint: (): RailFocusHint => ({
			owner: "Context board",
			enter: selected === 0 && options.inspect !== undefined ? "inspect context" : null,
			escBack: false,
		}),
	};
}
