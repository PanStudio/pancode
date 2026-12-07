// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
/**
 * `pancode panes _arena --match <match-dir> --slot <0..3>`: live blind contender
 * viewer that runs inside a PanCode mux pane (herdr / PanTerm).
 *
 * Receives only the match directory and the blind display slot (0=A .. 3=D), never
 * the contender identity or input position. Reads `match.json`, `vote.json`,
 * `contender-N.ndjson`, and `contender-N.diff`, redacting all identifying text
 * until `vote.json` is written. Once the operator votes in PanCode, the pane
 * flips automatically to reveal the connection/model, duration, tokens and cost.
 */
import { appendFileSync, statSync } from "node:fs";
import path from "node:path";
import { GLYPH } from "../core/glyphs.js";
import { COLOR_DEPTHS, type ColorDepth } from "../core/terminal-preferences.js";
import { truncateToWidth, visibleWidth, wrapTextWithAnsi } from "../engine/tui-primitives.js";
import { arenaMatchView, isArenaMatchId, readArenaLiveStream, readMatch, readVote } from "../lib/arena/store.js";
import {
	ARENA_LABELS,
	type ArenaEntryView,
	type ArenaLiveContenderStream,
	type ArenaMatchView,
} from "../lib/arena/types.js";
import { createRolePaint, type RolePaint } from "./role-paint.js";

const POLL_MS = 250;

function spinnerGlyph(tick: number): string {
	const frames = [GLYPH.phaseWaiting, GLYPH.phaseThinking, GLYPH.phaseWriting, GLYPH.running] as const;
	return frames[tick % frames.length] ?? GLYPH.running;
}

interface ParsedArgs {
	matchDir: string;
	slot: number;
	taps: string | null;
	colorDepth?: ColorDepth;
}

function parseArgs(argv: ReadonlyArray<string>): ParsedArgs | string {
	let matchDir: string | undefined;
	let slot: number | undefined;
	let taps: string | null = null;
	let colorDepth: ColorDepth | undefined;
	for (let i = 0; i < argv.length; i += 1) {
		const arg = argv[i];
		const value = argv[i + 1];
		if (arg === "--match" || arg === "--slot" || arg === "--dock-taps" || arg === "--color-depth") {
			if (value === undefined) return `${arg} requires a value`;
			i += 1;
			if (arg === "--match") matchDir = value;
			else if (arg === "--slot") {
				const parsed = Number(value);
				if (!Number.isInteger(parsed) || parsed < 0 || parsed >= ARENA_LABELS.length) {
					return "--slot must be an integer from 0 to 3";
				}
				slot = parsed;
			} else if (arg === "--dock-taps") taps = value;
			else {
				const depth = COLOR_DEPTHS.find((entry) => entry === value);
				if (depth === undefined) return `--color-depth takes one of ${COLOR_DEPTHS.join(", ")}`;
				colorDepth = depth;
			}
			continue;
		}
		return `unknown argument: ${arg ?? ""}`;
	}
	if (matchDir === undefined) return "--match <dir> is required";
	if (slot === undefined) return "--slot <0..3> is required";
	return { matchDir, slot, taps, ...(colorDepth !== undefined ? { colorDepth } : {}) };
}

function fileStamp(filePath: string): string {
	try {
		const st = statSync(filePath);
		return `${st.mtimeMs}:${st.size}`;
	} catch {
		return "missing";
	}
}

function padLine(line: string, width: number): string {
	const clipped = truncateToWidth(line, Math.max(1, width), GLYPH.ellipsis, true);
	const pad = Math.max(0, width - visibleWidth(clipped));
	return pad > 0 ? `${clipped}${" ".repeat(pad)}` : clipped;
}

function colorDiffLine(paint: RolePaint, line: string): string {
	if (line.startsWith("+++") || line.startsWith("---")) return paint.fg("groupHeading", line);
	if (line.startsWith("@@")) return paint.fg("guidance", line);
	if (line.startsWith("+")) return paint.fg("success", line);
	if (line.startsWith("-")) return paint.fg("error", line);
	return paint.fg("body", line);
}

function formatDuration(ms: number | null): string {
	if (ms === null || !Number.isFinite(ms)) return "?";
	return `${(ms / 1000).toFixed(1)}s`;
}

function buildBodyLines(
	paint: RolePaint,
	view: ArenaMatchView,
	entry: ArenaEntryView,
	live: ArenaLiveContenderStream | null,
	mode: "output" | "diff",
	width: number,
): string[] {
	const out: string[] = [];
	if (mode === "diff") {
		if (entry.diff !== null && entry.diff.trim().length > 0) {
			for (const raw of entry.diff.trimEnd().split("\n")) {
				for (const wrapped of wrapTextWithAnsi(colorDiffLine(paint, raw), width)) out.push(wrapped);
			}
			if (entry.diffTruncated) out.push(paint.fg("annotation", "... diff truncated at 256 KiB"));
		} else {
			out.push(
				paint.fg(
					"annotation",
					entry.status === "running" || entry.status === "pending"
						? "Diff will appear once this contender finishes."
						: view.isolation === "read-only"
							? "Read-only match — no diff."
							: "No file changes.",
				),
			);
		}
		if (entry.check !== null) {
			out.push("");
			const checkRole = entry.check.exitCode === 0 ? "success" : "error";
			out.push(paint.fg(checkRole, `check ${entry.check.id}: exit ${entry.check.exitCode ?? "?"}`));
			for (const raw of entry.check.tail.split("\n").slice(-20)) {
				for (const wrapped of wrapTextWithAnsi(paint.fg("annotation", raw), width)) out.push(wrapped);
			}
		}
		return out;
	}
	if (live?.activeTool) {
		out.push(paint.fg("harnessAction", `${GLYPH.cursor} ${live.activeTool}`));
	}
	if (live !== null && live.tools.length > 0) {
		const recent = live.tools.slice(-4).join(` ${GLYPH.sep} `);
		for (const wrapped of wrapTextWithAnsi(paint.fg("annotation", `tools: ${recent}`), width)) out.push(wrapped);
		out.push("");
	}
	const text = entry.finalText.length > 0 ? entry.finalText : (live?.text ?? "");
	if (text.trim().length > 0) {
		for (const raw of text.split("\n")) {
			if (raw.length === 0) out.push("");
			else for (const wrapped of wrapTextWithAnsi(paint.fg("body", raw), width)) out.push(wrapped);
		}
	} else if (entry.status === "running" || entry.status === "pending") {
		out.push(paint.fg("annotation", "Waiting for contender output..."));
	} else {
		out.push(paint.fg("annotation", "(no text output)"));
	}
	if (entry.error !== null) {
		out.push("");
		for (const wrapped of wrapTextWithAnsi(paint.fg("error", `error: ${entry.error}`), width)) out.push(wrapped);
	}
	return out;
}

export async function runArenaPaneViewer(argv: ReadonlyArray<string>): Promise<number> {
	const parsed = parseArgs(argv);
	if (typeof parsed === "string") {
		process.stderr.write(`pancode panes _arena: ${parsed}\n`);
		return 2;
	}
	const matchId = path.basename(parsed.matchDir);
	const root = path.dirname(parsed.matchDir);
	if (!isArenaMatchId(matchId)) {
		process.stderr.write(`pancode panes _arena: invalid match directory ${parsed.matchDir}\n`);
		return 2;
	}
	const paint = createRolePaint(parsed.colorDepth);

	const readState = (): {
		view: ArenaMatchView | null;
		entry: ArenaEntryView | null;
		live: ArenaLiveContenderStream | null;
	} => {
		const match = readMatch(root, matchId);
		if (match === null) return { view: null, entry: null, live: null };
		const vote = readVote(root, matchId);
		const view = arenaMatchView(root, match, vote);
		const entry = view.entries[parsed.slot] ?? null;
		const contenderIndex = match.order[parsed.slot];
		const live = contenderIndex !== undefined ? readArenaLiveStream(root, match, contenderIndex, view.revealed) : null;
		return { view, entry, live };
	};

	if (process.stdout.isTTY !== true || process.stdin.isTTY !== true) {
		const { view, entry, live } = readState();
		if (view === null || entry === null) {
			process.stdout.write(`arena pane: match ${matchId} slot ${ARENA_LABELS[parsed.slot]} unavailable\n`);
			return 0;
		}
		const lines = buildBodyLines(paint, view, entry, live, "output", 80);
		process.stdout.write(`${entry.label} (${entry.status})\n${lines.join("\n")}\n`);
		return 0;
	}

	const { PassiveProcessTerminal, TuiAltScreen, isKeyRelease, matchesKey } = await import("../engine/tui-primitives.js");
	const terminal = new PassiveProcessTerminal();
	const tui = new TuiAltScreen(terminal);
	let mode: "output" | "diff" = "output";
	let scrollOffset = 0;
	let followTail = true;
	let tick = 0;
	let lastStamp = "";
	let state = readState();

	const refresh = (): void => {
		const match = readMatch(root, matchId);
		const contenderIndex = match?.order[parsed.slot];
		const stamp = [
			fileStamp(path.join(parsed.matchDir, "match.json")),
			fileStamp(path.join(parsed.matchDir, "vote.json")),
			contenderIndex !== undefined ? fileStamp(path.join(parsed.matchDir, `contender-${contenderIndex + 1}.ndjson`)) : "",
			contenderIndex !== undefined ? fileStamp(path.join(parsed.matchDir, `contender-${contenderIndex + 1}.diff`)) : "",
		].join("|");
		const running = state.entry?.status === "running" || state.entry?.status === "pending";
		if (stamp !== lastStamp) {
			lastStamp = stamp;
			state = readState();
			tui.requestRender();
		} else if (running) {
			tick = (tick + 1) % 4;
			tui.requestRender();
		}
	};

	const component = {
		render(width: number): string[] {
			const safeWidth = Math.max(20, width);
			const totalRows = Math.max(6, terminal.rows);
			const { view, entry, live } = state;
			const label = ARENA_LABELS[parsed.slot] ?? "A";
			if (view === null || entry === null) {
				return [padLine(paint.fg("annotation", `Arena ${label}: waiting for match ${matchId}...`), safeWidth)];
			}
			const isRunning = entry.status === "running" || entry.status === "pending";
			const spinner = isRunning ? `${spinnerGlyph(tick)} ` : "";
			const statusRole =
				entry.status === "done"
					? "success"
					: entry.status === "failed" || entry.status === "timed-out"
						? "error"
						: "harnessAction";
			const winner = view.vote?.choice === entry.label ? paint.fg("success", " [WINNER]") : "";
			const identity =
				entry.reveal !== null
					? paint.fg("guidance", ` = ${entry.reveal.connection}/${entry.reveal.model}`)
					: paint.fg("annotation", " (blind)");
			const header1 = `${paint.fg("selectedOption", `ARENA ${entry.label}`)}${identity}${winner}  ${paint.fg(statusRole, `${spinner}${entry.status}`)}`;
			const turns = entry.turns ?? live?.turns ?? 0;
			const tools = entry.toolCalls ?? live?.toolCalls ?? 0;
			const writes = entry.writes ?? live?.writes ?? 0;
			const diffPart = entry.diffStat
				? `diff ${entry.diffStat.files}f +${entry.diffStat.insertions}/-${entry.diffStat.deletions}`
				: view.isolation;
			const revealMeta =
				entry.reveal !== null
					? ` ${GLYPH.sep} ${formatDuration(entry.reveal.durationMs)} ${GLYPH.sep} ${entry.reveal.tokens} tok ${GLYPH.sep} ${entry.reveal.cost}`
					: "";
			const header2 = paint.fg(
				"annotation",
				`turns ${turns} ${GLYPH.sep} tools ${tools} ${GLYPH.sep} writes ${writes} ${GLYPH.sep} ${diffPart}${revealMeta}`,
			);
			const divider = paint.fg("border", GLYPH.rule.repeat(safeWidth));
			const footer = paint.fg(
				"keyboardHint",
				`[d] ${mode === "output" ? "diff" : "output"} ${GLYPH.sep} [${GLYPH.upDown}/PgUp/PgDn] scroll ${GLYPH.sep} [q] close`,
			);
			const bodyHeight = Math.max(1, totalRows - 4);
			const bodyLines = buildBodyLines(paint, view, entry, live, mode, safeWidth);
			const maxScroll = Math.max(0, bodyLines.length - bodyHeight);
			if (followTail && isRunning && mode === "output") scrollOffset = maxScroll;
			else scrollOffset = Math.max(0, Math.min(scrollOffset, maxScroll));
			const visible = bodyLines.slice(scrollOffset, scrollOffset + bodyHeight);
			while (visible.length < bodyHeight) visible.push("");
			return [
				padLine(header1, safeWidth),
				padLine(header2, safeWidth),
				divider,
				...visible.map((line) => padLine(line, safeWidth)),
				padLine(footer, safeWidth),
			];
		},
		handleInput(data: string): void {
			if (isKeyRelease(data)) return;
			if (data === "q" || matchesKey(data, "ctrl+c") || matchesKey(data, "escape")) {
				if (parsed.taps !== null) {
					try {
						appendFileSync(parsed.taps, "hide\n");
					} catch {
						// Best effort.
					}
				}
				cleanup();
				return;
			}
			if (data === "d") {
				mode = mode === "output" ? "diff" : "output";
				scrollOffset = 0;
				followTail = mode === "output";
				tui.requestRender();
				return;
			}
			const page = Math.max(1, terminal.rows - 5);
			if (matchesKey(data, "up") || data === "k") {
				followTail = false;
				scrollOffset = Math.max(0, scrollOffset - 1);
			} else if (matchesKey(data, "down") || data === "j") {
				followTail = false;
				scrollOffset += 1;
			} else if (matchesKey(data, "pageUp")) {
				followTail = false;
				scrollOffset = Math.max(0, scrollOffset - page);
			} else if (matchesKey(data, "pageDown")) {
				followTail = false;
				scrollOffset += page;
			} else if (data === "g") {
				followTail = false;
				scrollOffset = 0;
			} else if (data === "G") {
				followTail = true;
				scrollOffset = Number.MAX_SAFE_INTEGER;
			}
			tui.requestRender();
		},
		invalidate(): void {},
	};

	tui.addChild(component);
	tui.setFocus(component);
	const timer = setInterval(refresh, POLL_MS);
	let resolveDone: (() => void) | null = null;
	const done = new Promise<void>((resolve) => {
		resolveDone = resolve;
	});
	let closed = false;
	const cleanup = (): void => {
		if (closed) return;
		closed = true;
		clearInterval(timer);
		tui.stop();
		resolveDone?.();
	};
	process.once("SIGINT", cleanup);
	process.once("SIGTERM", cleanup);
	tui.start();
	tui.requestRender();
	await done;
	return 0;
}
