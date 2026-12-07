// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
/**
 * Pure presentation and geometry helpers for the built-in Arena TUI surface.
 *
 * Computes side-by-side pane geometry (columns, 2x2 grid, or focused single-pane
 * fallback on narrow terminals), builds blind-safe pane lines (live output, tool
 * trace, colorized unified diff, check tail), projects configured provider models
 * for the New Match picker, and formats match history and Elo standings tables.
 */
import type { ConnectionStatus } from "../../domains/providers/index.js";
import { modelIdsForStatus } from "../../domains/providers/index.js";
import { truncateToWidth, visibleWidth, wrapTextWithAnsi } from "../../engine/tui.js";
import type {
	ArenaContenderSpec,
	ArenaEntryView,
	ArenaLiveContenderStream,
	ArenaMatch,
	ArenaMatchView,
	ArenaStandings,
	ArenaVote,
} from "../../lib/arena/types.js";
import { selectionLabel, selectionMark } from "../overlay-frame.js";
import { dotSep, GLYPH, padAnsi, pancodeTheme, rule } from "../theme/index.js";

/** Narrowest side-by-side pane column that still reads cleanly. */
const ARENA_MIN_COL_WIDTH = 28;
/** Vertical separator between side-by-side panes. */
const ARENA_PANE_SEP = ` ${GLYPH.rail} `;
const ARENA_PANE_SEP_WIDTH = 3;

function arenaSpinnerGlyph(tick: number): string {
	const frames = [GLYPH.phaseWaiting, GLYPH.phaseThinking, GLYPH.phaseWriting, GLYPH.running] as const;
	return frames[tick % frames.length] ?? GLYPH.running;
}

export type ArenaPaneGrid =
	| { mode: "columns"; cols: number; colWidths: number[] }
	| { mode: "grid2x2"; colWidths: [number, number] }
	| { mode: "single"; width: number };

/**
 * Compute side-by-side pane geometry for `count` contenders at `totalWidth`.
 *
 * - Prefers all `count` contenders side by side in columns when each gets at least 28 cells.
 * - For 4 contenders on medium terminals (60..120 cols), falls back to a 2x2 grid before
 *   collapsing to a single focused pane.
 * - When `zoomed` is true or the terminal is narrower than two readable columns, renders
 *   the focused pane at full width (switching via 1-4 / Left / Right / Tab).
 */
export function arenaPaneLayout(count: number, totalWidth: number, zoomed: boolean): ArenaPaneGrid {
	const safeCount = Math.max(1, count);
	const safeWidth = Math.max(1, Math.floor(totalWidth));
	if (zoomed || safeCount === 1) return { mode: "single", width: safeWidth };
	const sepTotal = ARENA_PANE_SEP_WIDTH * (safeCount - 1);
	const colFloor = Math.floor((safeWidth - sepTotal) / safeCount);
	if (colFloor >= ARENA_MIN_COL_WIDTH) {
		const remainder = safeWidth - sepTotal - colFloor * safeCount;
		const colWidths = Array.from({ length: safeCount }, (_, index) => colFloor + (index < remainder ? 1 : 0));
		return { mode: "columns", cols: safeCount, colWidths };
	}
	if (safeCount === 4) {
		const twoColFloor = Math.floor((safeWidth - ARENA_PANE_SEP_WIDTH) / 2);
		if (twoColFloor >= ARENA_MIN_COL_WIDTH) {
			const extra = safeWidth - ARENA_PANE_SEP_WIDTH - twoColFloor * 2;
			return { mode: "grid2x2", colWidths: [twoColFloor + extra, twoColFloor] };
		}
	}
	return { mode: "single", width: safeWidth };
}

export interface ArenaContenderOption {
	key: string;
	connection: string;
	model: string;
	available: boolean;
	reason: string;
}

/**
 * Enumerate real configured `<connection>/<model>` pairs from `providers.list()`.
 * Never synthesizes fallback or hardcoded model names.
 */
export function arenaContenderOptions(statuses: ReadonlyArray<ConnectionStatus>): ArenaContenderOption[] {
	const seen = new Set<string>();
	const options: ArenaContenderOption[] = [];
	for (const status of statuses) {
		const connId = status.connection.id;
		const models = new Set<string>(modelIdsForStatus(status));
		if (typeof status.connection.defaultModel === "string" && status.connection.defaultModel.trim().length > 0) {
			models.add(status.connection.defaultModel.trim());
		}
		for (const model of models) {
			const key = `${connId}/${model}`;
			if (seen.has(key)) continue;
			seen.add(key);
			options.push({
				key,
				connection: connId,
				model,
				available: status.available,
				reason: status.available ? status.connection.runtime : status.reason,
			});
		}
	}
	options.sort((a, b) => Number(b.available) - Number(a.available) || a.key.localeCompare(b.key));
	return options;
}

export function formatContenderSpec(spec: ArenaContenderSpec): string {
	return `${spec.connection}/${spec.model}`;
}

function formatSeconds(ms: number | null): string {
	if (ms === null || !Number.isFinite(ms)) return "?";
	return `${(ms / 1000).toFixed(1)}s`;
}

function colorDiffLine(line: string): string {
	const theme = pancodeTheme();
	if (line.startsWith("+++") || line.startsWith("---")) return theme.style("groupHeading", line, { bold: true });
	if (line.startsWith("@@")) return theme.fg("guidance", line);
	if (line.startsWith("+")) return theme.fg("success", line);
	if (line.startsWith("-")) return theme.fg("error", line);
	return theme.fg("body", line);
}

/** Build the scrollable body lines for one contender pane at `width`. */
function buildContenderPaneLines(
	view: ArenaMatchView,
	entry: ArenaEntryView,
	live: ArenaLiveContenderStream | null,
	contentMode: "output" | "diff",
	width: number,
): string[] {
	const theme = pancodeTheme();
	const safeWidth = Math.max(8, width);
	const lines: string[] = [];

	if (contentMode === "diff") {
		if (entry.diff !== null && entry.diff.trim().length > 0) {
			for (const raw of entry.diff.trimEnd().split("\n")) {
				for (const wrapped of wrapTextWithAnsi(colorDiffLine(raw), safeWidth)) lines.push(wrapped);
			}
			if (entry.diffTruncated) {
				lines.push(theme.fg("annotation", `${GLYPH.ellipsis} diff truncated at 256 KiB (full diff on disk)`));
			}
		} else {
			const msg =
				entry.status === "running" || entry.status === "pending"
					? "Diff appears once this contender settles."
					: view.isolation === "read-only"
						? "Read-only match — no diff captured."
						: "No file edits.";
			lines.push(...wrapTextWithAnsi(theme.fg("annotation", msg), safeWidth));
		}
		if (entry.check !== null) {
			lines.push("");
			const tone = entry.check.exitCode === 0 ? "success" : "error";
			lines.push(
				truncateToWidth(
					theme.style(tone, `check ${entry.check.id}: exit ${entry.check.exitCode ?? "?"}`, { bold: true }),
					safeWidth,
					GLYPH.ellipsis,
					true,
				),
			);
			for (const raw of entry.check.tail.split("\n").slice(-16)) {
				for (const wrapped of wrapTextWithAnsi(theme.fg("annotation", raw), safeWidth)) lines.push(wrapped);
			}
		}
		return lines;
	}

	if (live?.activeTool) {
		lines.push(
			truncateToWidth(theme.fg("harnessAction", `${GLYPH.cursor} ${live.activeTool}`), safeWidth, GLYPH.ellipsis, true),
		);
	}
	if (live !== null && live.tools.length > 0) {
		const summary = live.tools.slice(-3).join(` ${GLYPH.sep} `);
		for (const wrapped of wrapTextWithAnsi(theme.fg("annotation", `tools: ${summary}`), safeWidth)) lines.push(wrapped);
		lines.push("");
	}
	const bodyText = entry.finalText.length > 0 ? entry.finalText : (live?.text ?? "");
	if (bodyText.trim().length > 0) {
		for (const raw of bodyText.split("\n")) {
			if (raw.length === 0) lines.push("");
			else for (const wrapped of wrapTextWithAnsi(theme.fg("assistantProse", raw), safeWidth)) lines.push(wrapped);
		}
	} else if (entry.status === "running" || entry.status === "pending") {
		lines.push(theme.fg("annotation", "Waiting for contender output..."));
	} else {
		lines.push(theme.fg("annotation", "(no text answer)"));
	}
	if (entry.check !== null) {
		lines.push("");
		const tone = entry.check.exitCode === 0 ? "success" : "error";
		lines.push(
			truncateToWidth(
				theme.fg(tone, `check ${entry.check.id}: exit ${entry.check.exitCode ?? "?"}`),
				safeWidth,
				GLYPH.ellipsis,
				true,
			),
		);
	}
	if (entry.error !== null) {
		lines.push("");
		for (const wrapped of wrapTextWithAnsi(theme.fg("error", `error: ${entry.error}`), safeWidth)) lines.push(wrapped);
	}
	return lines;
}

export interface RenderContenderPaneOptions {
	view: ArenaMatchView;
	entry: ArenaEntryView;
	live: ArenaLiveContenderStream | null;
	focused: boolean;
	contentMode: "output" | "diff";
	scrollOffset: number;
	followTail: boolean;
	width: number;
	height: number;
	tick: number;
}

/** Render one contender pane column (`height` rows, each exactly `width` cells). */
export function renderContenderPane(options: RenderContenderPaneOptions): {
	lines: string[];
	maxScroll: number;
	appliedScroll: number;
} {
	const { view, entry, live, focused, contentMode, width, height, tick } = options;
	const theme = pancodeTheme();
	const safeWidth = Math.max(1, Math.floor(width));
	const safeHeight = Math.max(1, Math.floor(height));
	const isRunning = entry.status === "running" || entry.status === "pending";
	const spinner = isRunning ? `${arenaSpinnerGlyph(tick)} ` : "";
	const statusToken =
		entry.status === "done"
			? "success"
			: entry.status === "failed" || entry.status === "timed-out"
				? "error"
				: "harnessAction";
	const cursor = focused ? `${theme.fg("selectedOption", GLYPH.cursor)} ` : "  ";
	const winner = view.vote?.choice === entry.label ? theme.style("success", ` ${GLYPH.favorite}`, { bold: true }) : "";
	const titleName =
		entry.reveal !== null
			? `${theme.style(focused ? "selectedOption" : "groupHeading", entry.label, { bold: true })} ${theme.fg("guidance", `${entry.reveal.connection}/${entry.reveal.model}`)}`
			: `${theme.style(focused ? "selectedOption" : "groupHeading", `Contender ${entry.label}`, { bold: true })}`;
	const statusBadge = theme.fg(statusToken, `${spinner}${entry.status}`);
	const headLine = padAnsi(`${cursor}${titleName}${winner}  ${statusBadge}`, safeWidth, GLYPH.ellipsis);

	const turns = entry.turns ?? live?.turns ?? 0;
	const tools = entry.toolCalls ?? live?.toolCalls ?? 0;
	const writes = entry.writes ?? live?.writes ?? 0;
	const blocks = entry.blocks ?? live?.blocks ?? 0;
	const diffMeta = entry.diffStat
		? `${entry.diffStat.files}f +${entry.diffStat.insertions}/-${entry.diffStat.deletions}`
		: view.isolation === "read-only"
			? "ro"
			: "0f";
	const metrics =
		entry.reveal !== null
			? `${formatSeconds(entry.reveal.durationMs)}${dotSep(theme)}${entry.reveal.tokens}${dotSep(theme)}${entry.reveal.cost}`
			: `t:${turns} tools:${tools} w:${writes}${blocks > 0 ? ` blk:${blocks}` : ""} ${GLYPH.sep} ${diffMeta}`;
	const metaLine = padAnsi(`  ${theme.fg("annotation", metrics)}`, safeWidth, GLYPH.ellipsis);
	const divider = rule(theme, safeWidth, { fillToken: focused ? "selectedOption" : "border" });

	const header = [headLine, metaLine, divider];
	if (safeHeight <= header.length) {
		return {
			lines: header.slice(0, safeHeight),
			maxScroll: 0,
			appliedScroll: 0,
		};
	}
	const bodyHeight = safeHeight - header.length;
	const allBody = buildContenderPaneLines(view, entry, live, contentMode, safeWidth);
	const maxScroll = Math.max(0, allBody.length - bodyHeight);
	const appliedScroll =
		options.followTail && isRunning && contentMode === "output"
			? maxScroll
			: Math.max(0, Math.min(options.scrollOffset, maxScroll));
	const visible = allBody
		.slice(appliedScroll, appliedScroll + bodyHeight)
		.map((line) => padAnsi(line, safeWidth, GLYPH.ellipsis));
	while (visible.length < bodyHeight) visible.push(" ".repeat(safeWidth));

	return {
		lines: [...header, ...visible],
		maxScroll,
		appliedScroll,
	};
}

/** Zip side-by-side pane columns into horizontal rows with a vertical divider. */
export function zipArenaColumns(
	columns: ReadonlyArray<ReadonlyArray<string>>,
	widths: ReadonlyArray<number>,
): string[] {
	const theme = pancodeTheme();
	const sep = theme.fg("border", ARENA_PANE_SEP);
	const height = columns.reduce((max, col) => Math.max(max, col.length), 0);
	const rows: string[] = [];
	for (let row = 0; row < height; row += 1) {
		rows.push(columns.map((col, idx) => padAnsi(col[row] ?? "", widths[idx] ?? 1, GLYPH.ellipsis)).join(sep));
	}
	return rows;
}

/** Render the Elo standings table for the Arena Standings tab. */
export function renderStandingsLines(standings: ArenaStandings, width: number): string[] {
	const theme = pancodeTheme();
	const safeWidth = Math.max(24, width);
	const lines: string[] = [];
	const suiteText = standings.suite !== null ? `suite: ${standings.suite}` : "all suites";
	lines.push(
		padAnsi(
			`${theme.style("sectionHeading", "Standings", { bold: true })}${dotSep(theme)}${theme.fg("annotation", `${suiteText} ${GLYPH.sep} ${standings.votedMatches}/${standings.matches} voted`)}`,
			safeWidth,
			GLYPH.ellipsis,
		),
	);
	lines.push(rule(theme, safeWidth, { fillToken: "border" }));
	if (standings.standings.length === 0) {
		lines.push(
			...wrapTextWithAnsi(
				theme.fg(
					"annotation",
					standings.matches === 0
						? "No arena matches recorded yet. Press [n] to start a side-by-side match."
						: `No voted matches yet (${standings.matches} recorded). Open a completed match and vote blind to populate standings.`,
				),
				safeWidth,
			),
		);
		return lines;
	}
	const rankW = 3;
	const statsW = 28;
	const eloW = 12;
	const idW = Math.max(14, safeWidth - rankW - statsW - eloW - 4);
	const header = `${"#".padEnd(rankW)} ${"CONNECTION / MODEL".padEnd(idW)} ${"V  W  L  T  BAD".padEnd(statsW)} ${"ELO".padStart(eloW)}`;
	lines.push(padAnsi(theme.style("groupHeading", header, { bold: true }), safeWidth, GLYPH.ellipsis));
	lines.push(rule(theme, safeWidth, { fillToken: "divider" }));
	for (const [index, row] of standings.standings.entries()) {
		const rank = String(index + 1).padEnd(rankW);
		const identity = truncateToWidth(row.identity, idW, GLYPH.ellipsis, true);
		const paddedId = `${identity}${" ".repeat(Math.max(0, idW - visibleWidth(identity)))}`;
		const record = `${String(row.votes).padStart(2)} ${String(row.wins).padStart(2)} ${String(row.losses).padStart(2)} ${String(row.ties).padStart(2)} ${String(row.bad).padStart(3)}`;
		const paddedRecord = record.padEnd(statsW);
		const elo = row.score === null ? `n/a (<${standings.minVotesForScore})` : String(row.score);
		const eloPainted =
			row.score === null
				? theme.fg("annotation", elo.padStart(eloW))
				: theme.style("success", elo.padStart(eloW), { bold: true });
		lines.push(
			padAnsi(
				`${theme.fg("annotation", rank)} ${theme.fg("body", paddedId)} ${theme.fg("metadata", paddedRecord)} ${eloPainted}`,
				safeWidth,
				GLYPH.ellipsis,
			),
		);
	}
	lines.push("");
	lines.push(
		...wrapTextWithAnsi(
			theme.fg(
				"annotation",
				`Elo starts at 1000 (K=32, split across opponents) and appears after ${standings.minVotesForScore} votes. Standings come solely from your recorded votes; PanCode never judges.`,
			),
			safeWidth,
		),
	);
	return lines;
}

/** Render one match row for the Matches history list (never reveals unvoted identities). */
export function renderMatchHistoryRow(
	entry: { match: ArenaMatch; vote: ArenaVote | null },
	selected: boolean,
	width: number,
): string {
	const theme = pancodeTheme();
	const { match, vote } = entry;
	const cursor = selectionMark(selected);
	const statusToken = match.status === "complete" ? "success" : match.status === "running" ? "harnessAction" : "error";
	const voteLabel = vote !== null ? `vote:${vote.choice}` : match.status === "complete" ? "unvoted" : match.status;
	const suite = match.suite ? ` [${match.suite}]` : "";
	const prefix = `${cursor} ${selectionLabel(selected, match.id)} ${theme.fg(statusToken, match.status.padEnd(8))} ${theme.fg("annotation", `${match.contenders.length}x`)} ${theme.fg(vote !== null ? "guidance" : "annotation", voteLabel.padEnd(11))}${theme.fg("annotation", suite)} `;
	const room = Math.max(8, width - visibleWidth(prefix));
	const prompt = truncateToWidth(match.prompt.replace(/\s+/gu, " ").trim(), room, GLYPH.ellipsis, true);
	return padAnsi(`${prefix}${theme.fg("body", prompt)}`, width, GLYPH.ellipsis);
}
