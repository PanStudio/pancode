// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
/**
 * Built-in Arena TUI canvas (`/arena`).
 *
 * Runs one prompt on 2 to 4 configured connection/models side by side in live
 * PanCode panes (both in-TUI split columns/grid and optional real PanCode mux
 * panes in an owned `"arena"` tab), keeps identities strictly blind until the
 * operator votes, reveals model/duration/tokens/cost immediately on vote, and
 * tracks Elo standings over `.pancode/data/arena/`.
 */
import type { NotificationLevel } from "../../core/views/notice-words.js";
import type { MuxContract } from "../../domains/panes/contract.js";
import type { ProvidersContract } from "../../domains/providers/index.js";
import type { Component, OverlayHandle, TUI } from "../../engine/tui.js";
import { Input, isKeyRelease, matchesKey, visibleWidth, wrapTextWithAnsi } from "../../engine/tui.js";
import {
	arenaMatchView,
	choiceFitsMatch,
	computeStandings,
	isArenaChoice,
	listMatches,
	readArenaLiveStream,
	readMatch,
	readVote,
	recordVote,
} from "../../lib/arena/store.js";
import {
	ARENA_LABELS,
	ARENA_MAX_CONTENDERS,
	ARENA_MIN_CONTENDERS,
	type ArenaAutonomy,
	type ArenaChoice,
	type ArenaContenderSpec,
	type ArenaLiveContenderStream,
	type ArenaMatch,
	type ArenaMatchView,
	type ArenaOpenRequest,
	type ArenaVote,
} from "../../lib/arena/types.js";
import type { ArenaRunner } from "../../session-control/arena-runner.js";
import { loadProjectVerifierCatalog } from "../../tools/verify/catalog.js";
import { localKey } from "../keyboard-owner.js";
import {
	buildResponsiveHint,
	centeredWindow,
	fitRows,
	type HintEntry,
	type RowBudgetedBody,
	selectionLabel,
	selectionMark,
	showPancodeOverlayFrame,
} from "../overlay-frame.js";
import { dotSep, emptyState, GLYPH, padAnsi, pancodeTheme, rule } from "../theme/index.js";
import {
	type ArenaContenderOption,
	arenaContenderOptions,
	arenaPaneLayout,
	formatContenderSpec,
	renderContenderPane,
	renderMatchHistoryRow,
	renderStandingsLines,
	zipArenaColumns,
} from "./arena-model.js";
import { type ArenaMuxPanesController, createArenaMuxPanesController } from "./arena-mux-panes.js";

const LIVE_POLL_MS = 300;
const DEFAULT_TIMEOUT_SECONDS = 600;

type ArenaScreen = "arena" | "new" | "matches" | "standings";
type NewMatchFocus = "contenders" | "prompt" | "options";

export interface ArenaOverlayDeps {
	runner: ArenaRunner;
	providers: ProvidersContract;
	workspace: string;
	mux: MuxContract | null;
	initialRequest?: ArenaOpenRequest;
	notify: (level: NotificationLevel, text: string, key?: string) => void;
	onClose: () => void;
	requestRender: () => void;
}

class ArenaOverlayView implements Component, RowBudgetedBody {
	private screen: ArenaScreen = "arena";
	private rows = 20;
	private tick = 0;
	private disposed = false;
	private activeMatchId: string | null = null;
	private contentMode: "output" | "diff" = "output";
	private focusedPane = 0;
	private zoomed = false;
	private paneScrolls: number[] = [0, 0, 0, 0];
	private paneFollow: boolean[] = [true, true, true, true];
	private paneMaxScrolls: number[] = [0, 0, 0, 0];

	// Inline blind vote bar state
	private voting = false;
	private voteReplace = false;
	private voteChoice: ArenaChoice | null = null;
	private readonly voteNoteInput = new Input();
	private voteBusy = false;

	// Cancel confirmation (press x twice while running)
	private cancelArmed = false;

	// Matches history state
	private matchesIndex = 0;

	// Standings state
	private standingsSuiteIndex = 0;
	private standingsScroll = 0;

	// New match composer state
	private newFocus: NewMatchFocus = "contenders";
	private contenderOptions: ArenaContenderOption[] = [];
	private contenderCursor = 0;
	private readonly contenderFilterInput = new Input();
	private selectedContenders: ArenaContenderSpec[] = [];
	private readonly promptInput = new Input();
	private newReadOnly = false;
	private newAutonomy: ArenaAutonomy = "default";
	private availableChecks: string[] = [];
	private newCheckIndex = -1;
	private readonly suiteInput = new Input();
	private newOptionCursor = 0;

	private statusMessage: { level: "info" | "warn" | "error"; text: string } | null = null;
	private readonly muxPanes: ArenaMuxPanesController;
	private readonly unsubscribeRunner: () => void;
	private readonly pollTimer: ReturnType<typeof setInterval>;

	constructor(private readonly deps: ArenaOverlayDeps) {
		this.muxPanes = createArenaMuxPanesController(deps.mux, () => deps.workspace);
		this.contenderOptions = arenaContenderOptions(deps.providers.list());
		const catalog = loadProjectVerifierCatalog(deps.workspace);
		if (catalog.ok && catalog.source) {
			this.availableChecks = catalog.source.checks.map((check) => check.id);
		}
		this.unsubscribeRunner = deps.runner.subscribe(() => {
			if (this.disposed) return;
			const snap = deps.runner.snapshot();
			if (snap.match !== null && (this.activeMatchId === null || snap.running)) {
				this.activeMatchId = snap.match.id;
			}
			this.deps.requestRender();
		});
		this.pollTimer = setInterval(() => {
			if (this.disposed) return;
			const snap = this.deps.runner.snapshot();
			const viewingRunning = snap.running || this.currentMatch()?.status === "running";
			if (viewingRunning) {
				this.tick += 1;
				this.deps.requestRender();
			}
		}, LIVE_POLL_MS);
		this.applyInitialRequest(deps.initialRequest);
	}

	private activeTextInput(): Input | null {
		if (this.voting && this.voteChoice !== null) return this.voteNoteInput;
		if (this.screen !== "new") return null;
		if (this.newFocus === "prompt") return this.promptInput;
		if (this.newFocus === "contenders") return this.contenderFilterInput;
		if (this.newFocus === "options" && this.newOptionCursor === 3) return this.suiteInput;
		return null;
	}

	get keyboardScope(): "edit" | "browse" {
		return this.activeTextInput() !== null ? "edit" : "browse";
	}

	undoInput(): boolean {
		const input = this.activeTextInput();
		if (input === null) return false;
		input.applyEdit("undo");
		this.deps.requestRender();
		return true;
	}

	setBodyRows(rows: number): void {
		if (rows > 0) this.rows = Math.max(1, Math.floor(rows));
	}

	dispose(): void {
		if (this.disposed) return;
		this.disposed = true;
		clearInterval(this.pollTimer);
		this.unsubscribeRunner();
	}

	invalidate(): void {}

	private applyInitialRequest(request: ArenaOpenRequest | undefined): void {
		const snap = this.deps.runner.snapshot();
		const matches = listMatches(this.deps.runner.dataDir);
		if (request === undefined || request.mode === "home") {
			if (snap.match !== null) {
				this.activeMatchId = snap.match.id;
				this.screen = "arena";
			} else if (matches.length > 0 && matches[0] !== undefined) {
				this.activeMatchId = matches[0].match.id;
				this.screen = "arena";
			} else {
				this.screen = "new";
			}
			return;
		}
		if (request.mode === "new") {
			this.screen = "new";
			return;
		}
		if (request.mode === "list") {
			this.screen = "matches";
			return;
		}
		if (request.mode === "standings") {
			this.screen = "standings";
			if (request.suite !== undefined) {
				const suites = this.availableSuites(matches);
				const idx = suites.indexOf(request.suite);
				this.standingsSuiteIndex = idx >= 0 ? idx + 1 : 0;
			}
			return;
		}
		if (request.mode === "show") {
			if (readMatch(this.deps.runner.dataDir, request.matchId) !== null) {
				this.activeMatchId = request.matchId;
				this.screen = "arena";
			} else {
				this.statusMessage = { level: "error", text: `No arena match '${request.matchId}' found.` };
				this.screen = matches.length > 0 ? "matches" : "new";
			}
			return;
		}
		if (request.mode === "vote") {
			this.activeMatchId = request.matchId;
			this.screen = "arena";
			void this.submitVote(request.matchId, request.choice, request.note ?? null, request.replace === true);
			return;
		}
		if (request.mode === "run") {
			this.screen = "arena";
			this.launchMatch({
				prompt: request.prompt,
				contenders: [...request.contenders],
				suite: request.suite ?? null,
				check: request.check ?? null,
				readOnly: request.readOnly === true,
				autonomy: request.autonomy ?? "default",
				timeoutSeconds: request.timeoutSeconds ?? DEFAULT_TIMEOUT_SECONDS,
				maxCostUsd: request.maxCostUsd ?? null,
			});
		}
	}

	private currentMatch(): ArenaMatch | null {
		const snap = this.deps.runner.snapshot();
		if (this.activeMatchId !== null) {
			if (snap.match?.id === this.activeMatchId) return snap.match;
			const fromDisk = readMatch(this.deps.runner.dataDir, this.activeMatchId);
			if (fromDisk !== null) return fromDisk;
		}
		if (snap.match !== null) return snap.match;
		const latest = listMatches(this.deps.runner.dataDir)[0];
		return latest?.match ?? null;
	}

	private availableSuites(entries: ReadonlyArray<{ match: ArenaMatch; vote: ArenaVote | null }>): string[] {
		const set = new Set<string>();
		for (const { match } of entries) {
			if (match.suite !== null && match.suite.length > 0) set.add(match.suite);
		}
		return [...set].sort();
	}

	private launchMatch(request: Parameters<ArenaRunner["start"]>[0]): void {
		this.paneScrolls = [0, 0, 0, 0];
		this.paneFollow = [true, true, true, true];
		this.focusedPane = 0;
		this.zoomed = false;
		this.contentMode = "output";
		this.voting = false;
		this.voteChoice = null;
		this.cancelArmed = false;
		this.statusMessage = null;
		this.screen = "arena";
		void this.deps.runner
			.start(request)
			.then((match) => {
				if (this.disposed) return;
				this.activeMatchId = match.id;
				this.deps.requestRender();
			})
			.catch((error: unknown) => {
				if (this.disposed) return;
				const msg = error instanceof Error ? error.message : String(error);
				this.statusMessage = { level: "error", text: msg };
				this.deps.notify("warning", `arena: ${msg}`, "arena:run-error");
				this.deps.requestRender();
			});
		this.deps.requestRender();
	}

	private async submitVote(matchId: string, choice: ArenaChoice, note: string | null, replace: boolean): Promise<void> {
		if (this.voteBusy) return;
		this.voteBusy = true;
		this.deps.requestRender();
		try {
			const vote = await recordVote(this.deps.runner.dataDir, matchId, { choice, note, replace });
			if (this.disposed) return;
			this.voting = false;
			this.voteChoice = null;
			this.voteNoteInput.applyEdit("clear");
			this.statusMessage = {
				level: "info",
				text: `Recorded vote: ${vote.choice}${vote.replaced ? " (replaced)" : ""}. Contender identities revealed.`,
			};
			this.deps.notify("success", `arena: recorded ${vote.choice} for ${matchId} — identities revealed`, "arena:vote");
		} catch (error) {
			if (this.disposed) return;
			const msg = error instanceof Error ? error.message : String(error);
			this.statusMessage = { level: "error", text: msg };
			this.deps.notify("warning", `arena vote: ${msg}`, "arena:vote-error");
		} finally {
			this.voteBusy = false;
			if (!this.disposed) this.deps.requestRender();
		}
	}

	getTitle(): string {
		const snap = this.deps.runner.snapshot();
		const liveBadge = snap.running ? " (running)" : "";
		if (this.screen === "new") return `Arena ${GLYPH.sep} New Match${liveBadge}`;
		if (this.screen === "matches") return `Arena ${GLYPH.sep} Matches${liveBadge}`;
		if (this.screen === "standings") return `Arena ${GLYPH.sep} Standings${liveBadge}`;
		const match = this.currentMatch();
		return match ? `Arena ${GLYPH.sep} ${match.id}${liveBadge}` : `Arena${liveBadge}`;
	}

	getHint(innerWidth: number): string {
		if (this.voting) {
			const entries: HintEntry[] =
				this.voteChoice === null
					? [
							{ key: "A-D", verb: "pick winner" },
							{ key: "t", verb: "tie" },
							{ key: "x", verb: "both-bad" },
						]
					: [
							{ key: "type", verb: "optional note" },
							{ key: "Enter", verb: `confirm ${this.voteChoice}` },
						];
			return buildResponsiveHint(entries, "cancel")(innerWidth);
		}
		if (this.screen === "new") {
			return buildResponsiveHint(
				[
					{ key: "Tab", verb: "next field" },
					...(this.newFocus === "contenders" ? [{ key: "Space", verb: "toggle contender" }] : []),
					...(this.newFocus === "options" ? [{ key: "Space", verb: "cycle option" }] : []),
					{ key: "Enter", verb: this.newFocus === "prompt" ? "start match" : "next / start" },
				],
				"back",
			)(innerWidth);
		}
		if (this.screen === "matches") {
			return buildResponsiveHint(
				[
					{ key: GLYPH.upDown, verb: "select" },
					{ key: "Enter", verb: "open match" },
					{ key: "n", verb: "new" },
					{ key: "s", verb: "standings" },
				],
				"close",
			)(innerWidth);
		}
		if (this.screen === "standings") {
			return buildResponsiveHint(
				[
					{ key: "f", verb: "suite filter" },
					{ key: "m", verb: "matches" },
					{ key: "n", verb: "new" },
					{ key: "a", verb: "arena" },
				],
				"close",
			)(innerWidth);
		}
		const match = this.currentMatch();
		const vote = match ? readVote(this.deps.runner.dataDir, match.id) : null;
		const isRunning = this.deps.runner.snapshot().running && this.deps.runner.snapshot().match?.id === match?.id;
		const entries: HintEntry[] = [
			{ key: `${GLYPH.leftRight}/1-4`, verb: "pane" },
			{ key: GLYPH.upDown, verb: "scroll" },
			{ key: "d", verb: this.contentMode === "output" ? "diff" : "output" },
			{ key: "z", verb: this.zoomed ? "unzoom" : "zoom" },
			...(match?.status === "complete"
				? [{ key: vote === null ? "v" : "V", verb: vote === null ? "vote blind" : "revote", critical: true }]
				: []),
			...(isRunning ? [{ key: "x", verb: this.cancelArmed ? "confirm cancel" : "cancel", critical: true }] : []),
			...(this.muxPanes.available()
				? [{ key: "p", verb: this.muxPanes.isOpen() ? "reopen mux panes" : "open mux panes" }]
				: []),
			{ key: "n", verb: "new" },
			{ key: "m", verb: "matches" },
			{ key: "s", verb: "standings" },
		];
		return buildResponsiveHint(entries, this.zoomed ? "back" : "close")(innerWidth);
	}

	render(width: number): string[] {
		const safeWidth = Math.max(1, Math.floor(width));
		const bodyHeight = Math.max(1, this.rows);
		if (this.screen === "new") return this.renderNewMatch(safeWidth, bodyHeight);
		if (this.screen === "matches") return this.renderMatches(safeWidth, bodyHeight);
		if (this.screen === "standings") return this.renderStandings(safeWidth, bodyHeight);
		return this.renderArena(safeWidth, bodyHeight);
	}

	private renderTabStrip(width: number): string {
		const theme = pancodeTheme();
		const tab = (key: string, label: string, active: boolean): string =>
			active
				? theme.style("selectedOption", `[${key}] ${label}`, { bold: true, bg: "selectionBackground" })
				: theme.fg("annotation", `[${key}] ${label}`);
		const tabs = [
			tab("a", "Arena", this.screen === "arena"),
			tab("n", "New", this.screen === "new"),
			tab("m", "Matches", this.screen === "matches"),
			tab("s", "Standings", this.screen === "standings"),
		].join("  ");
		const right = this.muxPanes.available()
			? theme.fg(
					"guidance",
					this.muxPanes.isOpen() ? `mux panes: ${this.muxPanes.layout()} ([L] layout, [P] close)` : "[p] open mux panes",
				)
			: "";
		const gap = Math.max(2, width - visibleWidth(tabs) - visibleWidth(right));
		return padAnsi(`${tabs}${" ".repeat(gap)}${right}`, width, GLYPH.ellipsis);
	}

	private renderArena(width: number, height: number): string[] {
		const theme = pancodeTheme();
		const match = this.currentMatch();
		const lines: string[] = [this.renderTabStrip(width)];
		if (match === null) {
			lines.push(rule(theme, width, { fillToken: "border" }));
			lines.push(
				...emptyState(theme, "No arena matches yet.", width, {
					remedy: "Press [n] to launch a side-by-side blind match across 2-4 models.",
				}),
			);
			return fitRows(lines, width, height);
		}
		const vote = readVote(this.deps.runner.dataDir, match.id);
		const view = arenaMatchView(this.deps.runner.dataDir, match, vote);
		const count = view.entries.length;
		if (this.focusedPane >= count) this.focusedPane = Math.max(0, count - 1);

		const snap = this.deps.runner.snapshot();
		const isLive = snap.running && snap.match?.id === match.id;
		const statusToken = view.status === "complete" ? "success" : view.status === "running" ? "harnessAction" : "error";
		const badges = [
			theme.style(statusToken, view.status, { bold: true }),
			theme.fg("annotation", view.isolation),
			...(view.autonomy === "yolo" ? [theme.fg("warning", "yolo (contained)")] : []),
			...(view.check ? [theme.fg("annotation", `check:${view.check}`)] : []),
			...(view.suite ? [theme.fg("annotation", `suite:${view.suite}`)] : []),
			view.vote !== null
				? theme.style("success", `voted: ${view.vote.choice}${view.vote.note ? ` (${view.vote.note})` : ""}`, {
						bold: true,
					})
				: view.status === "complete"
					? theme.fg("guidance", "blind — press [v] to vote & reveal")
					: theme.fg("annotation", "blind"),
		].join(dotSep(theme));
		lines.push(
			padAnsi(
				`${theme.fg("groupHeading", "Prompt:")} ${theme.fg("body", view.prompt.replace(/\s+/gu, " "))}`,
				width,
				GLYPH.ellipsis,
			),
		);
		lines.push(padAnsi(badges, width, GLYPH.ellipsis));
		if (isLive && snap.progress) {
			lines.push(padAnsi(theme.fg("harnessAction", `${GLYPH.running} ${snap.progress}`), width, GLYPH.ellipsis));
		} else if (this.statusMessage !== null) {
			const token =
				this.statusMessage.level === "error" ? "error" : this.statusMessage.level === "warn" ? "warning" : "success";
			lines.push(padAnsi(theme.fg(token, this.statusMessage.text), width, GLYPH.ellipsis));
		}

		// Optional inline blind vote bar at the bottom; reserve its rows first so voting is never clipped on short terminals.
		const voteBarLines = this.voting ? this.renderVoteBar(view, width) : [];
		const paneAreaHeight = Math.max(0, height - lines.length - voteBarLines.length - 1);
		if (paneAreaHeight > 0) {
			lines.push(rule(theme, width, { fillToken: "border" }));

			const liveStreams: Array<ArenaLiveContenderStream | null> = view.entries.map((_, slot) => {
				const contenderIdx = match.order[slot];
				return contenderIdx === undefined
					? null
					: readArenaLiveStream(this.deps.runner.dataDir, match, contenderIdx, view.revealed);
			});
			const rawLayout = arenaPaneLayout(count, width, this.zoomed);
			const layout = rawLayout.mode === "grid2x2" && paneAreaHeight < 9 ? { mode: "single" as const, width } : rawLayout;

			if (layout.mode === "single") {
				// Single-pane switcher bar so operator always sees all contenders A..D even on narrow/short terminals or when zoomed.
				const showSwitcher = paneAreaHeight >= 2;
				if (showSwitcher) {
					const switcher = view.entries
						.map((entry, idx) => {
							const active = idx === this.focusedPane;
							const tag = entry.reveal ? `${entry.label}:${entry.reveal.model}` : entry.label;
							const text = `[${idx + 1}] ${tag} (${entry.status})`;
							return active
								? theme.style("selectedOption", text, { bold: true, bg: "selectionBackground" })
								: theme.fg("annotation", text);
						})
						.join("  ");
					lines.push(padAnsi(switcher, width, GLYPH.ellipsis));
				}
				const entry = view.entries[this.focusedPane];
				if (entry !== undefined) {
					const rendered = renderContenderPane({
						view,
						entry,
						live: liveStreams[this.focusedPane] ?? null,
						focused: true,
						contentMode: this.contentMode,
						scrollOffset: this.paneScrolls[this.focusedPane] ?? 0,
						followTail: this.paneFollow[this.focusedPane] ?? true,
						width,
						height: Math.max(1, paneAreaHeight - (showSwitcher ? 1 : 0)),
						tick: this.tick,
					});
					this.paneMaxScrolls[this.focusedPane] = rendered.maxScroll;
					this.paneScrolls[this.focusedPane] = rendered.appliedScroll;
					lines.push(...rendered.lines);
				}
			} else if (layout.mode === "columns") {
				const cols = view.entries.map((entry, idx) => {
					const rendered = renderContenderPane({
						view,
						entry,
						live: liveStreams[idx] ?? null,
						focused: idx === this.focusedPane,
						contentMode: this.contentMode,
						scrollOffset: this.paneScrolls[idx] ?? 0,
						followTail: this.paneFollow[idx] ?? true,
						width: layout.colWidths[idx] ?? 28,
						height: paneAreaHeight,
						tick: this.tick,
					});
					this.paneMaxScrolls[idx] = rendered.maxScroll;
					this.paneScrolls[idx] = rendered.appliedScroll;
					return rendered.lines;
				});
				lines.push(...zipArenaColumns(cols, layout.colWidths));
			} else {
				// 2x2 grid for 4 contenders on medium terminals (requires >= 9 rows)
				const topHeight = Math.floor((paneAreaHeight - 1) / 2);
				const bottomHeight = paneAreaHeight - 1 - topHeight;
				const renderRow = (indices: [number, number], rowHeight: number): string[] => {
					const cols = indices.map((idx, colPos) => {
						const entry = view.entries[idx];
						if (entry === undefined) return Array.from({ length: rowHeight }, () => "");
						const rendered = renderContenderPane({
							view,
							entry,
							live: liveStreams[idx] ?? null,
							focused: idx === this.focusedPane,
							contentMode: this.contentMode,
							scrollOffset: this.paneScrolls[idx] ?? 0,
							followTail: this.paneFollow[idx] ?? true,
							width: layout.colWidths[colPos] ?? 28,
							height: rowHeight,
							tick: this.tick,
						});
						this.paneMaxScrolls[idx] = rendered.maxScroll;
						this.paneScrolls[idx] = rendered.appliedScroll;
						return rendered.lines;
					});
					return zipArenaColumns(cols, layout.colWidths);
				};
				lines.push(...renderRow([0, 1], topHeight));
				lines.push(rule(theme, width, { fillToken: "border" }));
				lines.push(...renderRow([2, 3], bottomHeight));
			}
		}

		if (voteBarLines.length > 0 && lines.length + voteBarLines.length > height) {
			lines.splice(Math.max(0, height - voteBarLines.length));
		}
		lines.push(...voteBarLines);
		return fitRows(lines, width, height);
	}

	private renderVoteBar(view: ArenaMatchView, width: number): string[] {
		const theme = pancodeTheme();
		const labels = view.entries.map((e) => e.label).join(" / ");
		const out: string[] = [rule(theme, width, { fillToken: "selectedOption" })];
		if (this.voteChoice === null) {
			out.push(
				padAnsi(
					`${theme.style("selectedOption", this.voteReplace ? "Replace vote:" : "Vote blind:", { bold: true })}  ${theme.fg("body", `press [${labels}] to pick winner, [t] tie, [x] both-bad, [Esc] cancel`)}`,
					width,
					GLYPH.ellipsis,
				),
			);
		} else {
			out.push(
				padAnsi(
					`${theme.style("selectedOption", `Confirm vote "${this.voteChoice}"`, { bold: true })}  ${theme.fg("annotation", "(optional note below; Enter submits & reveals, Esc backs out)")}`,
					width,
					GLYPH.ellipsis,
				),
			);
			this.voteNoteInput.focused = true;
			const inputRows = this.voteNoteInput.render(Math.max(1, width - 8));
			out.push(padAnsi(`  Note: ${inputRows[0] ?? ""}`, width, GLYPH.ellipsis));
		}
		return out;
	}

	private filteredContenderOptions(): ArenaContenderOption[] {
		const q = this.contenderFilterInput.getValue().trim().toLowerCase();
		if (q.length === 0) return this.contenderOptions;
		return this.contenderOptions.filter(
			(opt) => opt.key.toLowerCase().includes(q) || opt.reason.toLowerCase().includes(q),
		);
	}

	private renderNewMatch(width: number, height: number): string[] {
		const theme = pancodeTheme();
		const header: string[] = [this.renderTabStrip(width), rule(theme, width, { fillToken: "border" })];
		const body: string[] = [];
		let focusLine = 0;
		const chosenSummary =
			this.selectedContenders.length === 0
				? theme.fg("annotation", "none selected — pick 2 to 4 below with [Space]")
				: this.selectedContenders
						.map((c, i) => theme.style("guidance", `${i + 1}:${formatContenderSpec(c)}`, { bold: true }))
						.join("  ");
		body.push(
			padAnsi(`${theme.style("groupHeading", "Contenders:", { bold: true })} ${chosenSummary}`, width, GLYPH.ellipsis),
		);
		if (this.statusMessage !== null) {
			const token = this.statusMessage.level === "error" ? "error" : "warning";
			body.push(padAnsi(theme.fg(token, this.statusMessage.text), width, GLYPH.ellipsis));
		}

		// Prompt section
		const promptFocused = this.newFocus === "prompt";
		body.push(
			padAnsi(
				theme.style(promptFocused ? "selectedOption" : "groupHeading", `${promptFocused ? GLYPH.cursor : " "} Prompt:`, {
					bold: promptFocused,
				}),
				width,
				GLYPH.ellipsis,
			),
		);
		this.promptInput.focused = promptFocused;
		if (promptFocused) focusLine = body.length;
		const promptLines = this.promptInput.render(Math.max(1, width - 4));
		body.push(padAnsi(`  ${promptLines[0] ?? ""}`, width, GLYPH.ellipsis));

		// Options section (compact 1-line summary or interactive rows)
		const optsFocused = this.newFocus === "options";
		const checkLabel = this.newCheckIndex >= 0 ? (this.availableChecks[this.newCheckIndex] ?? "none") : "none";
		const optLabels = [
			`isolation: ${this.newReadOnly ? "read-only" : "git worktree"}`,
			`autonomy: ${this.newAutonomy === "yolo" ? "yolo (contained)" : "default"}`,
			`check: ${checkLabel}`,
			`suite: ${this.suiteInput.getValue().trim() || "(none)"}`,
		];
		const optRow = optLabels
			.map((label, idx) =>
				optsFocused && idx === this.newOptionCursor
					? theme.style("selectedOption", `[${label}]`, { bold: true, bg: "selectionBackground" })
					: theme.fg("annotation", label),
			)
			.join(`  ${GLYPH.sep}  `);
		if (optsFocused) focusLine = body.length;
		body.push(
			padAnsi(
				`${theme.style(optsFocused ? "selectedOption" : "groupHeading", `${optsFocused ? GLYPH.cursor : " "} Options:`, { bold: optsFocused })} ${optRow}`,
				width,
				GLYPH.ellipsis,
			),
		);
		body.push(rule(theme, width, { fillToken: "divider" }));

		// Contender list section
		const listFocused = this.newFocus === "contenders";
		const filterValue = this.contenderFilterInput.getValue();
		body.push(
			padAnsi(
				`${theme.style(listFocused ? "selectedOption" : "groupHeading", `${listFocused ? GLYPH.cursor : " "} Pick 2-4 models`, { bold: listFocused })}  ${theme.fg("annotation", filterValue.length > 0 ? `filter: ${filterValue}` : "(type to filter, Space toggles, Tab moves to prompt)")}`,
				width,
				GLYPH.ellipsis,
			),
		);
		const filtered = this.filteredContenderOptions();
		const bodyBudget = Math.max(1, height - header.length);
		const listHeight = Math.max(1, bodyBudget - body.length);
		if (filtered.length === 0) {
			if (listFocused) focusLine = body.length;
			body.push(
				...wrapTextWithAnsi(
					theme.fg(
						"annotation",
						this.contenderOptions.length === 0
							? "No configured connection/model pairs found. Configure connections in /settings first."
							: `No models match '${filterValue}'. Backspace clears the filter.`,
					),
					width,
				),
			);
		} else {
			if (this.contenderCursor >= filtered.length) this.contenderCursor = Math.max(0, filtered.length - 1);
			const [start, end] = centeredWindow(filtered.length, this.contenderCursor, listHeight);
			for (let idx = start; idx < end; idx += 1) {
				const opt = filtered[idx];
				if (opt === undefined) continue;
				const focusedRow = listFocused && idx === this.contenderCursor;
				if (focusedRow) focusLine = body.length;
				const pickSlot = this.selectedContenders.findIndex((c) => c.connection === opt.connection && c.model === opt.model);
				const mark =
					pickSlot >= 0 ? theme.style("success", `[${pickSlot + 1}]`, { bold: true }) : theme.fg("annotation", "[ ]");
				const statusMeta = opt.available
					? theme.fg("annotation", opt.reason)
					: theme.fg("warning", `unavailable: ${opt.reason}`);
				body.push(
					padAnsi(
						`${selectionMark(focusedRow)} ${mark} ${selectionLabel(focusedRow, opt.key)}  ${statusMeta}`,
						width,
						GLYPH.ellipsis,
					),
				);
			}
		}
		if (height <= header.length) {
			return fitRows(header, width, height);
		}
		if (body.length > bodyBudget) {
			const [start, end] = centeredWindow(body.length, focusLine, bodyBudget);
			return fitRows([...header, ...body.slice(start, end)], width, height);
		}
		return fitRows([...header, ...body], width, height);
	}

	private renderMatches(width: number, height: number): string[] {
		const theme = pancodeTheme();
		const entries = listMatches(this.deps.runner.dataDir);
		const lines: string[] = [this.renderTabStrip(width), rule(theme, width, { fillToken: "border" })];
		if (entries.length === 0) {
			lines.push(
				...emptyState(theme, "No arena matches recorded in this project.", width, {
					remedy: "Press [n] to start a side-by-side blind match.",
				}),
			);
			return fitRows(lines, width, height);
		}
		if (this.matchesIndex >= entries.length) this.matchesIndex = Math.max(0, entries.length - 1);
		const listHeight = Math.max(1, height - lines.length);
		const [start, end] = centeredWindow(entries.length, this.matchesIndex, listHeight);
		for (let idx = start; idx < end; idx += 1) {
			const entry = entries[idx];
			if (entry !== undefined) lines.push(renderMatchHistoryRow(entry, idx === this.matchesIndex, width));
		}
		return fitRows(lines, width, height);
	}

	private renderStandings(width: number, height: number): string[] {
		const theme = pancodeTheme();
		const entries = listMatches(this.deps.runner.dataDir);
		const suites = this.availableSuites(entries);
		if (this.standingsSuiteIndex > suites.length) this.standingsSuiteIndex = 0;
		const suite = this.standingsSuiteIndex === 0 ? null : (suites[this.standingsSuiteIndex - 1] ?? null);
		const standings = computeStandings(entries, suite);
		const header = [this.renderTabStrip(width), rule(theme, width, { fillToken: "border" })];
		const body = renderStandingsLines(standings, width);
		const bodyHeight = Math.max(1, height - header.length);
		const maxScroll = Math.max(0, body.length - bodyHeight);
		this.standingsScroll = Math.max(0, Math.min(this.standingsScroll, maxScroll));
		return fitRows([...header, ...body.slice(this.standingsScroll, this.standingsScroll + bodyHeight)], width, height);
	}

	handleInput(raw: string): void {
		if (isKeyRelease(raw)) return;
		const data = localKey(raw);
		if (this.voting) {
			this.handleVoteInput(data);
			return;
		}
		if (this.screen === "new") {
			this.handleNewMatchInput(data);
			return;
		}
		if (this.screen === "matches") {
			this.handleMatchesInput(data);
			return;
		}
		if (this.screen === "standings") {
			this.handleStandingsInput(data);
			return;
		}
		this.handleArenaInput(data);
	}

	private handleVoteInput(data: string): void {
		const match = this.currentMatch();
		if (match === null) {
			this.voting = false;
			this.voteChoice = null;
			this.deps.requestRender();
			return;
		}
		if (matchesKey(data, "escape")) {
			if (this.voteChoice !== null) {
				this.voteChoice = null;
				this.voteNoteInput.applyEdit("clear");
			} else {
				this.voting = false;
			}
			this.deps.requestRender();
			return;
		}
		if (this.voteChoice === null) {
			const upper = data.toUpperCase();
			let picked: ArenaChoice | null = null;
			if ((ARENA_LABELS as ReadonlyArray<string>).includes(upper)) picked = upper as ArenaChoice;
			else if (data === "t" || data === "T") picked = "tie";
			else if (data === "x" || data === "X") picked = "both-bad";
			if (picked !== null && isArenaChoice(picked) && choiceFitsMatch(match, picked)) {
				this.voteChoice = picked;
				this.deps.requestRender();
			}
			return;
		}
		if (matchesKey(data, "enter")) {
			const note = this.voteNoteInput.getValue().trim();
			void this.submitVote(match.id, this.voteChoice, note.length > 0 ? note : null, this.voteReplace);
			return;
		}
		this.voteNoteInput.handleInput(data);
		this.deps.requestRender();
	}

	private handleNewMatchInput(data: string): void {
		if (matchesKey(data, "escape")) {
			if (this.newFocus === "contenders" && this.contenderFilterInput.getValue().length > 0) {
				this.contenderFilterInput.applyEdit("clear");
				this.contenderCursor = 0;
				this.deps.requestRender();
				return;
			}
			if (this.currentMatch() !== null) {
				this.screen = "arena";
				this.deps.requestRender();
			} else {
				this.deps.onClose();
			}
			return;
		}
		if (matchesKey(data, "tab") || matchesKey(data, "shift+tab")) {
			const order: NewMatchFocus[] = ["contenders", "prompt", "options"];
			const delta = matchesKey(data, "shift+tab") ? -1 : 1;
			this.newFocus = order[(order.indexOf(this.newFocus) + delta + order.length) % order.length] as NewMatchFocus;
			this.deps.requestRender();
			return;
		}
		if (this.newFocus === "prompt") {
			if (matchesKey(data, "enter")) {
				this.tryLaunchFromForm();
				return;
			}
			this.promptInput.handleInput(data);
			this.deps.requestRender();
			return;
		}
		if (this.newFocus === "options") {
			if (matchesKey(data, "left")) {
				this.newOptionCursor = (this.newOptionCursor + 3) % 4;
			} else if (matchesKey(data, "right")) {
				this.newOptionCursor = (this.newOptionCursor + 1) % 4;
			} else if (matchesKey(data, "enter")) {
				this.tryLaunchFromForm();
			} else if (this.newOptionCursor === 3) {
				this.suiteInput.handleInput(data);
			} else if (data === " " || matchesKey(data, "up") || matchesKey(data, "down")) {
				if (this.newOptionCursor === 0) this.newReadOnly = !this.newReadOnly;
				else if (this.newOptionCursor === 1) this.newAutonomy = this.newAutonomy === "default" ? "yolo" : "default";
				else if (this.newOptionCursor === 2 && this.availableChecks.length > 0) {
					const total = this.availableChecks.length + 1;
					const next = ((this.newCheckIndex + 1 + 1) % total) - 1;
					this.newCheckIndex = next;
				}
			}
			this.deps.requestRender();
			return;
		}
		// contenders picker focus
		const filtered = this.filteredContenderOptions();
		if (matchesKey(data, "up")) {
			if (filtered.length > 0) this.contenderCursor = (this.contenderCursor - 1 + filtered.length) % filtered.length;
			this.deps.requestRender();
			return;
		}
		if (matchesKey(data, "down")) {
			if (filtered.length > 0) this.contenderCursor = (this.contenderCursor + 1) % filtered.length;
			this.deps.requestRender();
			return;
		}
		if (data === " ") {
			const opt = filtered[this.contenderCursor];
			if (opt !== undefined) this.toggleContender(opt);
			this.deps.requestRender();
			return;
		}
		if (matchesKey(data, "enter")) {
			if (this.selectedContenders.length >= ARENA_MIN_CONTENDERS && this.promptInput.getValue().trim().length > 0) {
				this.tryLaunchFromForm();
			} else if (this.selectedContenders.length >= ARENA_MIN_CONTENDERS) {
				this.newFocus = "prompt";
			} else {
				const opt = filtered[this.contenderCursor];
				if (opt !== undefined) this.toggleContender(opt);
			}
			this.deps.requestRender();
			return;
		}
		this.contenderFilterInput.handleInput(data);
		this.contenderCursor = 0;
		this.deps.requestRender();
	}

	private toggleContender(opt: ArenaContenderOption): void {
		const idx = this.selectedContenders.findIndex((c) => c.connection === opt.connection && c.model === opt.model);
		if (idx >= 0) {
			this.selectedContenders.splice(idx, 1);
			this.statusMessage = null;
			return;
		}
		if (this.selectedContenders.length >= ARENA_MAX_CONTENDERS) {
			this.statusMessage = { level: "warn", text: `At most ${ARENA_MAX_CONTENDERS} contenders per match.` };
			return;
		}
		this.selectedContenders.push({ connection: opt.connection, model: opt.model });
		this.statusMessage = null;
	}

	private tryLaunchFromForm(): void {
		if (this.selectedContenders.length < ARENA_MIN_CONTENDERS) {
			this.statusMessage = {
				level: "error",
				text: `Select ${ARENA_MIN_CONTENDERS} to ${ARENA_MAX_CONTENDERS} contenders first (currently ${this.selectedContenders.length}).`,
			};
			this.newFocus = "contenders";
			this.deps.requestRender();
			return;
		}
		const prompt = this.promptInput.getValue().trim();
		if (prompt.length === 0) {
			this.statusMessage = { level: "error", text: "Enter a prompt for the contenders." };
			this.newFocus = "prompt";
			this.deps.requestRender();
			return;
		}
		const check = this.newCheckIndex >= 0 ? (this.availableChecks[this.newCheckIndex] ?? null) : null;
		const suite = this.suiteInput.getValue().trim() || null;
		this.launchMatch({
			prompt,
			contenders: [...this.selectedContenders],
			suite,
			check,
			readOnly: this.newReadOnly,
			autonomy: this.newAutonomy,
			timeoutSeconds: DEFAULT_TIMEOUT_SECONDS,
			maxCostUsd: null,
		});
	}

	private handleMatchesInput(data: string): void {
		const entries = listMatches(this.deps.runner.dataDir);
		if (matchesKey(data, "escape")) {
			this.deps.onClose();
			return;
		}
		if (data === "n") {
			this.screen = "new";
		} else if (data === "s") {
			this.screen = "standings";
		} else if (data === "a") {
			this.screen = "arena";
		} else if (matchesKey(data, "up") || data === "k") {
			if (entries.length > 0) this.matchesIndex = (this.matchesIndex - 1 + entries.length) % entries.length;
		} else if (matchesKey(data, "down") || data === "j") {
			if (entries.length > 0) this.matchesIndex = (this.matchesIndex + 1) % entries.length;
		} else if (matchesKey(data, "enter")) {
			const picked = entries[this.matchesIndex];
			if (picked !== undefined) {
				this.activeMatchId = picked.match.id;
				this.paneScrolls = [0, 0, 0, 0];
				this.paneFollow = [true, true, true, true];
				this.focusedPane = 0;
				this.zoomed = false;
				this.statusMessage = null;
				this.screen = "arena";
			}
		}
		this.deps.requestRender();
	}

	private handleStandingsInput(data: string): void {
		if (matchesKey(data, "escape")) {
			this.deps.onClose();
			return;
		}
		if (data === "a") {
			this.screen = "arena";
		} else if (data === "n") {
			this.screen = "new";
		} else if (data === "m") {
			this.screen = "matches";
		} else if (data === "f") {
			const suites = this.availableSuites(listMatches(this.deps.runner.dataDir));
			this.standingsSuiteIndex = (this.standingsSuiteIndex + 1) % (suites.length + 1);
			this.standingsScroll = 0;
		} else if (matchesKey(data, "up") || data === "k") {
			this.standingsScroll = Math.max(0, this.standingsScroll - 1);
		} else if (matchesKey(data, "down") || data === "j") {
			this.standingsScroll += 1;
		}
		this.deps.requestRender();
	}

	private handleArenaInput(data: string): void {
		if (data !== "x") this.cancelArmed = false;
		if (matchesKey(data, "escape")) {
			if (this.zoomed) {
				this.zoomed = false;
				this.deps.requestRender();
				return;
			}
			this.deps.onClose();
			return;
		}
		if (data === "n") {
			this.screen = "new";
			this.statusMessage = null;
			this.deps.requestRender();
			return;
		}
		if (data === "m") {
			this.screen = "matches";
			this.deps.requestRender();
			return;
		}
		if (data === "s") {
			this.screen = "standings";
			this.deps.requestRender();
			return;
		}
		const match = this.currentMatch();
		if (match === null) return;
		const count = match.order.length;
		if (matchesKey(data, "left") || matchesKey(data, "shift+tab")) {
			this.focusedPane = (this.focusedPane - 1 + count) % count;
		} else if (matchesKey(data, "right") || matchesKey(data, "tab")) {
			this.focusedPane = (this.focusedPane + 1) % count;
		} else if (data >= "1" && data <= "4") {
			const slot = Number(data) - 1;
			if (slot < count) this.focusedPane = slot;
		} else if (data === "d") {
			this.contentMode = this.contentMode === "output" ? "diff" : "output";
			this.paneScrolls = [0, 0, 0, 0];
			this.paneFollow = [true, true, true, true];
		} else if (data === "z") {
			this.zoomed = !this.zoomed;
		} else if (data === "v" || data === "V") {
			if (match.status !== "complete") {
				this.statusMessage = { level: "warn", text: "Wait until all contenders finish before voting." };
			} else {
				const existing = readVote(this.deps.runner.dataDir, match.id);
				if (existing !== null && data === "v") {
					this.statusMessage = {
						level: "info",
						text: `Already voted ${existing.choice}. Press [V] to replace your vote.`,
					};
				} else {
					this.voting = true;
					this.voteReplace = existing !== null;
					this.voteChoice = null;
					this.voteNoteInput.applyEdit("clear");
					this.statusMessage = null;
				}
			}
		} else if (data === "x") {
			const snap = this.deps.runner.snapshot();
			if (snap.running && snap.match?.id === match.id) {
				if (!this.cancelArmed) {
					this.cancelArmed = true;
					this.statusMessage = { level: "warn", text: "Press [x] again to cancel the running arena match." };
				} else {
					this.cancelArmed = false;
					this.deps.runner.cancel();
				}
			}
		} else if (data === "p") {
			void this.muxPanes.open(this.deps.runner.dataDir, match.id, count).then((result) => {
				if (this.disposed) return;
				if (result.ok) {
					this.statusMessage = result.warning
						? {
								level: "warn",
								text: `Opened ${result.count} blind panes in mux tab "arena" (arrange skipped: ${result.warning}).`,
							}
						: {
								level: "info",
								text: `Opened ${result.count} blind panes in mux tab "arena" (${result.layout}).`,
							};
					this.deps.notify("success", `arena: opened ${result.count} blind panes in tab "arena"`, "arena:mux");
				} else {
					this.statusMessage = { level: "warn", text: result.reason };
				}
				this.deps.requestRender();
			});
		} else if (data === "L" && this.muxPanes.isOpen()) {
			void this.muxPanes.cycleLayout().then((result) => {
				if (this.disposed) return;
				this.statusMessage = result.ok
					? { level: "info", text: `Rearranged "arena" tab to ${result.layout}.` }
					: { level: "warn", text: result.reason };
				this.deps.requestRender();
			});
		} else if (data === "P" && this.muxPanes.isOpen()) {
			void this.muxPanes.close().then((closed) => {
				if (this.disposed) return;
				this.statusMessage = { level: "info", text: `Closed ${closed} arena mux pane(s).` };
				this.deps.requestRender();
			});
		} else {
			this.scrollFocusedPane(data);
		}
		this.deps.requestRender();
	}

	private scrollFocusedPane(data: string): void {
		const idx = this.focusedPane;
		const page = Math.max(1, this.rows - 8);
		const current = this.paneScrolls[idx] ?? 0;
		const max = this.paneMaxScrolls[idx] ?? 0;
		if (matchesKey(data, "up") || data === "k") {
			this.paneFollow[idx] = false;
			this.paneScrolls[idx] = Math.max(0, current - 1);
		} else if (matchesKey(data, "down") || data === "j") {
			this.paneFollow[idx] = false;
			this.paneScrolls[idx] = Math.min(max, current + 1);
		} else if (matchesKey(data, "pageUp")) {
			this.paneFollow[idx] = false;
			this.paneScrolls[idx] = Math.max(0, current - page);
		} else if (matchesKey(data, "pageDown")) {
			this.paneFollow[idx] = false;
			this.paneScrolls[idx] = Math.min(max, current + page);
		} else if (data === "g") {
			this.paneFollow[idx] = false;
			this.paneScrolls[idx] = 0;
		} else if (data === "G") {
			this.paneFollow[idx] = true;
			this.paneScrolls[idx] = max;
		}
	}
}

export function openArenaOverlay(
	tui: TUI,
	deps: Omit<ArenaOverlayDeps, "requestRender"> & { width: number },
): OverlayHandle {
	const view = new ArenaOverlayView({
		...deps,
		requestRender: () => tui.requestRender(),
	});
	const handle = showPancodeOverlayFrame(tui, view, {
		markerId: "arena",
		canvas: true,
		anchor: "center",
		width: Math.max(40, deps.width),
		title: () => view.getTitle(),
		footerHint: (innerWidth) => view.getHint(innerWidth),
	});
	return {
		...handle,
		hide(): void {
			view.dispose();
			handle.hide();
		},
	};
}
