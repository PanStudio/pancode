// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { formatCount } from "../core/format-time.js";
import type { CacheReportV1 } from "../core/telemetry/dto.js";
import type { TelemetryHub } from "../core/telemetry/hub.js";
import type { ContextPrunedPayload } from "../core/telemetry/live-events.js";
import type { ContextLedger, ContextLedgerCategory } from "../domains/session/context-ledger.js";
import type { TelemetryReadModel } from "../domains/telemetry/contract.js";
import { truncateToWidth } from "../engine/tui.js";
import type { AgentMessage, Usage } from "../engine/types.js";
import type { ChatLoopEvent } from "../session-control/chat-loop.js";
import { contextPercentRole } from "./context-meter.js";
import type { TranscriptSide } from "./layout.js";
import { type MotionClock, tuiMotionAllowed } from "./motion.js";
import { GLYPH, type PancodeToken, padAnsi, pancodeTheme } from "./theme/index.js";
import { skinEpoch } from "./theme/tokens.js";

/**
 * The context board: the context window drawn as a well that fills from the floor, beside the fullscreen transcript.
 * Every cell is measured. A model call's provider usage sets the stack: the prompt it sent fills the well in order,
 * the prefix its provider served from cache stays cold, and what it prefilled again is hot. The prompt's growth since
 * the call before drops in as a wide piece and the call's reply as a tall one. A `context.pruned` event clears the
 * cells it removed: a summary leaves one dense block where many were, an eviction leaves none.
 *
 * Hidden, it subscribes to nothing and costs nothing. Shown, it rebuilds from the live messages' usage and repaints
 * only at a call's end, a pruning, or a resize; the animation is a few frames on the shared motion clock.
 */

type BlockKind = "pin" | "input" | "reply" | "summary";
interface Block {
	readonly id: number;
	readonly kind: BlockKind;
	tokens: number;
}

/** The categories the session's pinned prefix holds: the compiled system prompt and the tool schemas. */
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
	/** The read model counted the last call a cache break: the prefix it read ends here. */
	breakAt: number | null;
}

type Animation =
	| { readonly type: "drop"; readonly block: Block; frame: number }
	| { readonly type: "clear"; readonly before: Block[]; readonly ranges: Array<[number, number]>; frame: number };

const DROP_FRAMES = 6;
const CLEAR_FRAMES = 4;
const FRAME_MS = 45;
const MIN_MAIN_COLUMNS = 60;
/** Title, floor, used, three score rows and the hint. */
const NON_WELL_ROWS = 7;

function emptyState(): BoardState {
	return {
		blocks: [],
		nextId: 0,
		cached: 0,
		breakAt: null,
	};
}

const sumTokens = (blocks: readonly Block[]): number => blocks.reduce((sum, block) => sum + block.tokens, 0);

function pushBlock(state: BoardState, kind: BlockKind, tokens: number): Block {
	const block = { id: state.nextId++, kind, tokens };
	state.blocks.push(block);
	return block;
}

/** Take `tokens` off the oldest blocks past the pin, the trailing reply first when `replyFirst`; returns the spans. */
function shrink(state: BoardState, tokens: number, replyFirst: boolean): Array<[number, number]> {
	const ranges: Array<[number, number]> = [];
	let left = tokens;
	const last = state.blocks.at(-1);
	if (replyFirst && last?.kind === "reply") {
		const cut = Math.min(left, last.tokens);
		const end = sumTokens(state.blocks);
		ranges.push([end - cut, end]);
		last.tokens -= cut;
		left -= cut;
	}
	let offset = 0;
	for (const block of state.blocks) {
		if (left <= 0) break;
		const before = block.tokens;
		if (block.kind !== "pin") {
			const cut = Math.min(left, before);
			ranges.push([offset, offset + cut]);
			block.tokens -= cut;
			left -= cut;
		}
		// The spans are in the layout before the cut, which the clearing animation draws.
		offset += before;
	}
	state.blocks = state.blocks.filter((block) => block.tokens > 0);
	return ranges;
}

/** One model call's usage: the prompt's growth and the reply become pieces; the cache read sets the cold prefix. */
function observeCall(state: BoardState, usage: Usage, ledger: ContextLedger): Block[] {
	const prompt = usage.input + usage.cacheRead + usage.cacheWrite;
	if (prompt <= 0) return [];
	if (state.blocks.length === 0) {
		const pin = ledger.meter.reduce((sum, group) => sum + (PIN_CATEGORIES.has(group.category) ? group.tokens : 0), 0);
		if (pin > 0) pushBlock(state, "pin", Math.min(prompt, pin));
	}
	const growth = prompt - sumTokens(state.blocks);
	// A prompt smaller than the stack lost what the provider no longer received: reasoning first, then the oldest.
	if (growth < 0) shrink(state, -growth, true);
	const dropped = growth > 0 ? [pushBlock(state, "input", growth)] : [];
	state.breakAt = null;
	state.cached = usage.cacheRead;
	if (usage.output > 0) dropped.push(pushBlock(state, "reply", usage.output));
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
		const kept = summary > 0 ? [{ id: state.nextId++, kind: "summary" as const, tokens: summary }] : [];
		state.blocks.splice(firstTurn, end - firstTurn, ...kept);
	} else {
		ranges = shrink(state, removed, false);
	}
	state.cached = Math.min(state.cached, ranges[0]?.[0] ?? state.cached);
	return ranges;
}

function seedState(messages: ReadonlyArray<AgentMessage>, ledger: ContextLedger): BoardState {
	const state = emptyState();
	for (const message of messages) {
		if (message.role === "assistant") observeCall(state, message.usage, ledger);
	}
	return state;
}

function cellToken(kind: BlockKind, index: number, hot: boolean): PancodeToken {
	if (hot) return kind === "reply" ? "attention" : "warning";
	if (kind === "pin") return "meterSystem";
	if (kind === "summary") return "meterMemory";
	return index % 2 === 0 ? "meterResults" : "meterConversation";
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

/** Colour runs of same-token cells as one span each. */
function paintRuns(cells: ReadonlyArray<[PancodeToken, string]>): string {
	const theme = pancodeTheme();
	let out = "";
	let start = 0;
	for (let index = 1; index <= cells.length; index += 1) {
		if (index < cells.length && cells[index]?.[0] === cells[start]?.[0]) continue;
		const token = cells[start]?.[0];
		if (token)
			out += theme.fg(
				token,
				cells
					.slice(start, index)
					.map(([, text]) => text)
					.join(""),
			);
		start = index;
	}
	return out;
}

/** Paint the well rows top to bottom: each cell is the block whose tokens cover its middle, cold below the cache. */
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
	// The falling piece: a wide slab for new input, a narrow column for a reply, landing on the stack's surface.
	let piece: { left: number; top: number; width: number; count: number; token: PancodeToken } | null = null;
	if (animation?.type === "drop") {
		const count = Math.max(1, Math.round(animation.block.tokens / perCell));
		const pieceWidth = Math.min(width, count, animation.block.kind === "reply" ? 2 : width);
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
			token: cellToken(animation.block.kind, animation.block.id, true),
		};
	}
	const lines: string[] = [];
	for (let screenRow = 0; screenRow < rows; screenRow += 1) {
		const row = rows - 1 - screenRow;
		const painted: Array<[PancodeToken, string]> = [];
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
				painted.push([piece.token, GLYPH.wellCell]);
			} else if (middle >= total) {
				painted.push(row === triggerRow ? ["warning", GLYPH.wellTrigger] : ["meterFree", GLYPH.wellEmpty]);
			} else {
				while (middle >= blockEnd && blockIndex < blocks.length - 1) {
					blockIndex += 1;
					blockEnd += blocks[blockIndex]?.tokens ?? 0;
				}
				const kind = blocks[blockIndex]?.kind ?? "input";
				const flashing = animation?.type === "clear" && animation.ranges.some(([a, b]) => middle >= a && middle < b);
				painted.push(
					flashing
						? ["warning", flashOn ? GLYPH.wellFlash : GLYPH.wellEmpty]
						: [cellToken(kind, blockIndex, middle >= state.cached), kind === "summary" ? GLYPH.wellDense : GLYPH.wellCell],
				);
			}
		}
		const marker =
			row === breakRow ? theme.fg("error", GLYPH.error) : row === triggerRow ? theme.fg("warning", GLYPH.wellMarker) : " ";
		lines.push(
			`${theme.fg("border", GLYPH.wellWallLeft)}${paintRuns(painted)}${theme.fg("border", GLYPH.wellWallRight)}${marker}`,
		);
	}
	return lines;
}

/** The cache figures the read model folded for the session, as /usage and the exit card state them. */
function scoreRows(cache: CacheReportV1 | undefined): Array<[string, string]> {
	const share = cache?.share;
	const measured = share !== undefined && !("kind" in share.fact) && share.fact.coverage.measured > 0;
	return [
		["cache hit", measured ? share.display : "?"],
		["from cache", cache ? cache.cacheRead.display : "?"],
		["breaks", cache ? `${cache.breaks.length} ${GLYPH.sep} ${cache.breakUsd.display}` : "?"],
	];
}

/** One line naming the lever the board's state calls for. */
function hint(state: BoardState, ledger: ContextLedger, cache: CacheReportV1 | undefined): [PancodeToken, string] {
	const last = cache?.breaks.at(-1);
	if (state.breakAt !== null && last) {
		return ["error", `cache broke: ${last.expectedColdReasons?.[0] ?? last.firstDivergentSection.display}`];
	}
	const trigger = ledger.contextWindow - ledger.reserveTokens;
	if (ledger.reserveTokens > 0 && ledger.usedTokens >= trigger - ledger.contextWindow * 0.05) {
		return ["warning", "near the trigger: /compact"];
	}
	if (state.blocks.length === 0) return ["annotation", "fills at the next call"];
	return ["annotation", "/context-view explains it"];
}

export interface ContextBoardOptions {
	chat: {
		onEvent(handler: (event: ChatLoopEvent) => void): () => void;
		onSessionReset?(handler: () => void): () => void;
		contextLedger(): ContextLedger;
		screenWindow(): { messages: ReadonlyArray<AgentMessage> } | null;
	};
	bus: Pick<TelemetryHub, "subscribe">;
	/** The read model the score is read from; absent shows no score. */
	telemetry?: Pick<TelemetryReadModel, "live" | "subscribe">;
	motion: MotionClock;
	getTerminalColumns(): number;
	requestRender(): void;
}

export interface ContextBoard extends TranscriptSide {
	/** Show or hide the board; false when the terminal is too narrow to show it. */
	toggle(): boolean;
	dispose(): void;
}

export function createContextBoard(options: ContextBoardOptions): ContextBoard {
	let shown = false;
	let state = emptyState();
	let ledger: ContextLedger | null = null;
	const queue: Animation[] = [];
	let revision = 0;
	let cached: { key: string; lines: string[] } | null = null;
	let unsubscribe: Array<() => void> = [];
	let breaksSeen = 0;
	const listeners: Array<() => void> = [];
	const motionId = "context-board";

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
	const reseed = (): void => {
		ledger = options.chat.contextLedger();
		state = seedState(options.chat.screenWindow()?.messages ?? [], ledger);
		breaksSeen = options.telemetry?.live()?.cache().breaks.length ?? 0;
		queue.length = 0;
		options.motion.stop(motionId);
	};
	const onEvent = (event: ChatLoopEvent): void => {
		if (event.type === "message_end" && event.message.role === "assistant") {
			ledger = options.chat.contextLedger();
			const dropped = observeCall(state, event.message.usage, ledger);
			animate(dropped.map((block) => ({ type: "drop", block, frame: 0 })));
			changed();
		} else if (event.type === "agent_end") {
			ledger = options.chat.contextLedger();
			changed();
		}
	};
	const subscribe = (): void => {
		unsubscribe = [
			options.chat.onEvent(onEvent),
			options.bus.subscribe("context.pruned", (event) => {
				const before = state.blocks.map((block) => ({ ...block }));
				const ranges = observePrune(state, event);
				ledger = options.chat.contextLedger();
				if (ranges.length > 0) animate([{ type: "clear", before, ranges, frame: 0 }]);
				changed();
			}),
			// A settled call's journal batch lands just after its chat event; a break it adds is the last call's.
			...(options.telemetry
				? [
						options.telemetry.subscribe("calls", () => {
							const breaks = options.telemetry?.live()?.cache().breaks.length ?? 0;
							if (breaks > breaksSeen) state.breakAt = state.cached;
							breaksSeen = breaks;
							changed();
						}),
					]
				: []),
			...(options.chat.onSessionReset
				? [
						options.chat.onSessionReset(() => {
							reseed();
							changed();
						}),
					]
				: []),
		];
	};
	const fits = (): boolean =>
		options.getTerminalColumns() - railWidth(wellWidth(options.getTerminalColumns())) >= MIN_MAIN_COLUMNS;

	const render = (_width: number, viewportRows: number): string[] => {
		if (!shown || ledger === null || !fits()) return [];
		const cells = wellWidth(options.getTerminalColumns());
		const width = railWidth(cells);
		const height = Math.max(NON_WELL_ROWS + 3, viewportRows);
		const key = `${width}|${height}|${revision}|${skinEpoch()}`;
		if (cached?.key === key) return cached.lines;
		const theme = pancodeTheme();
		const border = theme.fg("border", GLYPH.rail);
		const inner = width - 2;
		const row = (text: string): string =>
			`${border} ${padAnsi(truncateToWidth(text, inner, GLYPH.ellipsis, false), inner)}`;
		const rows = height - NON_WELL_ROWS;
		const percent = ledger.percent;
		const percentText = percent === null ? "?" : `${Math.round(percent)}%`;
		const title = theme.style("sectionHeading", "Context", { bold: true });
		const titlePad = Math.max(1, inner - 7 - percentText.length);
		const used = `${formatCount(ledger.usedTokens)} / ${ledger.contextWindow > 0 ? formatCount(ledger.contextWindow) : "?"}`;
		const cache = options.telemetry?.live()?.cache();
		const [adviceToken, advice] = hint(state, ledger, cache);
		const lines = [
			row(`${title}${" ".repeat(titlePad)}${theme.fg(contextPercentRole(percent), percentText)}`),
			...paintWell({ state, ledger, animation: queue[0], cells, rows }).map((line) => `${border} ${line}`),
			row(theme.fg("border", GLYPH.wellFloor.repeat(2 * cells + 2))),
			row(`${theme.fg("counter", used)} ${theme.fg("annotation", "used")}`),
			...scoreRows(cache).map(([label, figure]) => row(`${theme.fg("annotation", label)} ${theme.fg("counter", figure)}`)),
			row(theme.fg(adviceToken, advice)),
		];
		cached = { key, lines };
		return lines;
	};

	const setShown = (next: boolean): void => {
		if (shown === next) return;
		shown = next;
		if (shown) {
			reseed();
			subscribe();
		} else {
			for (const off of unsubscribe) off();
			unsubscribe = [];
			options.motion.stop(motionId);
			queue.length = 0;
			cached = null;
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
			if (!shown && !fits()) return false;
			setShown(!shown);
			return true;
		},
		onShownChange: (listener) => listeners.push(listener),
		dispose: () => setShown(false),
	};
}
