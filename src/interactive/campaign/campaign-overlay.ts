// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
/**
 * Built-in Campaign TUI canvas (`/campaign`).
 *
 * Inspects any campaign directory produced by `pancode campaign run --out <dir>`
 * or launched directly in-TUI under `.pancode/data/campaign/<id>/`:
 * - Split-pane Matrix + multi-tab Entry Inspector (Overview, Context/Cache,
 *   Live Output, Stderr) with real-time polling during active runs
 * - Side-by-Side Baseline vs Candidate comparison (`p` pin, `c` compare) with
 *   explicit deltas across grade, gates, refusals, loop-guard, tokens, context,
 *   and wall time
 * - Discovered Campaigns browser (`l`) and in-TUI New Campaign launcher (`n`)
 */
import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import type { NotificationLevel } from "../../core/views/notice-words.js";
import type { ProvidersContract } from "../../domains/providers/index.js";
import type { Component, OverlayHandle, TUI } from "../../engine/tui.js";
import { Input, isKeyRelease, matchesKey, truncateToWidth } from "../../engine/tui.js";
import {
	discoverCampaigns,
	parseCampaignRosterYaml,
	readCampaignDir,
	readCampaignEntryStderr,
	readCampaignEntryStream,
} from "../../lib/campaign/store.js";
import type {
	CampaignAutonomy,
	CampaignEntryResult,
	CampaignLiveStream,
	CampaignOpenRequest,
	CampaignRosterEntry,
	CampaignSummary,
} from "../../lib/campaign/types.js";
import type { CampaignRunner } from "../../session-control/campaign-runner.js";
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
import { dotSep, GLYPH, pancodeTheme, rule } from "../theme/index.js";
import {
	type CampaignDetailTab,
	type CampaignModelOption,
	campaignCompareLayout,
	campaignModelOptions,
	campaignSplitLayout,
	renderCampaignCompareView,
	renderCampaignDetailPane,
	renderCampaignHeader,
	renderCampaignListLines,
	renderCampaignMatrixPane,
	zipTwoColumns,
} from "./campaign-model.js";

const LIVE_POLL_MS = 450;
const DEFAULT_TIMEOUT_SECONDS = 1800;

type CampaignScreen = "campaign" | "list" | "new";
type CampaignFocusPane = "matrix" | "detail";
type NewCampaignFocus = "roster" | "prompt" | "options";

export interface CampaignOverlayDeps {
	runner: CampaignRunner;
	providers: ProvidersContract;
	workspace: string;
	initialRequest?: CampaignOpenRequest;
	notify: (level: NotificationLevel, text: string, key?: string) => void;
	onClose: () => void;
	requestRender: () => void;
}

class CampaignOverlayView implements Component, RowBudgetedBody {
	private screen: CampaignScreen = "campaign";
	private rows = 20;
	private tick = 0;
	private disposed = false;

	private extraDirs: string[] = [];
	private campaigns: CampaignSummary[] = [];
	private activeDir: string | null = null;
	private activeSummary: CampaignSummary | null = null;
	private listSelected = 0;

	private focusPane: CampaignFocusPane = "matrix";
	private selectedEntry = 0;
	private pinnedEntry: number | null = null;
	private compareMode = false;
	private zoomed = false;
	private detailTab: CampaignDetailTab = "overview";
	private detailScroll = 0;
	private compareScroll = 0;
	private cancelArmed = false;

	private newFocus: NewCampaignFocus = "roster";
	private modelOptions: CampaignModelOption[] = [];
	private modelCursor = 0;
	private chosenModels = new Set<string>();
	private promptInput = new Input();
	private fixtureInput = new Input();
	private armInput = new Input();
	private optionField: "fixture" | "repeat" | "autonomy" | "arm" = "fixture";
	private repeatCount = 1;
	private autonomy: CampaignAutonomy = "default";
	private statusNote: string | null = null;

	private pollTimer: ReturnType<typeof setInterval> | null = null;
	private unsubscribeRunner: (() => void) | null = null;

	constructor(private readonly deps: CampaignOverlayDeps) {
		this.fixtureInput.setValue(".");
		this.refreshModels();
		this.unsubscribeRunner = this.deps.runner.subscribe(() => {
			if (this.disposed) return;
			const live = this.deps.runner.active();
			if (live) {
				this.activeDir = live.summary.record.out;
				this.activeSummary = live.summary;
				if (!this.extraDirs.includes(live.summary.record.out)) this.extraDirs.push(live.summary.record.out);
			}
			this.syncPollTimer();
			this.deps.requestRender();
		});
		this.applyInitialRequest(deps.initialRequest);
	}

	private activeTextInput(): Input | null {
		if (this.screen !== "new") return null;
		if (this.newFocus === "prompt") return this.promptInput;
		if (this.newFocus === "options" && this.optionField === "fixture") return this.fixtureInput;
		if (this.newFocus === "options" && this.optionField === "arm") return this.armInput;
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

	invalidate(): void {
		// Recomputed on render.
	}

	dispose(): void {
		this.disposed = true;
		if (this.pollTimer !== null) {
			clearInterval(this.pollTimer);
			this.pollTimer = null;
		}
		this.unsubscribeRunner?.();
		this.unsubscribeRunner = null;
	}

	private refreshModels(): void {
		this.modelOptions = campaignModelOptions(this.deps.providers.list());
		if (this.chosenModels.size === 0) {
			for (const opt of this.modelOptions.filter((m) => m.available).slice(0, 2)) {
				this.chosenModels.add(opt.key);
			}
		}
		this.modelCursor = Math.max(0, Math.min(this.modelCursor, Math.max(0, this.modelOptions.length - 1)));
	}

	private refreshCampaigns(preserveDir = true): void {
		const live = this.deps.runner.active();
		if (live && !this.extraDirs.includes(live.summary.record.out)) {
			this.extraDirs.push(live.summary.record.out);
		}
		this.campaigns = discoverCampaigns(this.deps.workspace, this.extraDirs);
		if (live) {
			const idx = this.campaigns.findIndex((c) => c.record.out === live.summary.record.out);
			if (idx >= 0) this.campaigns[idx] = live.summary;
			else this.campaigns.unshift(live.summary);
		}
		if (preserveDir && this.activeDir !== null) {
			const found =
				(live && live.summary.record.out === this.activeDir ? live.summary : null) ?? readCampaignDir(this.activeDir);
			if (found) {
				this.activeSummary = found;
				this.clampSelections();
				return;
			}
		}
		const first = this.campaigns[0];
		if (first) {
			this.activeDir = first.record.out;
			this.activeSummary = first;
		} else {
			this.activeSummary = null;
		}
		this.clampSelections();
	}

	private clampSelections(): void {
		const count = this.activeSummary?.record.entries.length ?? 0;
		this.selectedEntry = count === 0 ? 0 : Math.max(0, Math.min(this.selectedEntry, count - 1));
		if (this.pinnedEntry !== null && this.pinnedEntry >= count) this.pinnedEntry = null;
		this.listSelected =
			this.campaigns.length === 0 ? 0 : Math.max(0, Math.min(this.listSelected, this.campaigns.length - 1));
	}

	private syncPollTimer(): void {
		const running = this.deps.runner.active()?.running === true || this.activeSummary?.aggregate === "running";
		if (running && this.pollTimer === null && !this.disposed) {
			this.pollTimer = setInterval(() => {
				if (this.disposed) return;
				this.tick++;
				if (this.activeDir !== null && this.deps.runner.active()?.summary.record.out !== this.activeDir) {
					const fresh = readCampaignDir(this.activeDir);
					if (fresh) this.activeSummary = fresh;
				}
				this.deps.requestRender();
			}, LIVE_POLL_MS);
		} else if (!running && this.pollTimer !== null) {
			clearInterval(this.pollTimer);
			this.pollTimer = null;
		}
	}

	private applyInitialRequest(request?: CampaignOpenRequest): void {
		if (!request || request.mode === "home") {
			this.refreshCampaigns(false);
			this.screen = this.activeSummary ? "campaign" : "list";
			this.syncPollTimer();
			return;
		}
		if (request.mode === "list") {
			this.refreshCampaigns(false);
			this.screen = "list";
			this.syncPollTimer();
			return;
		}
		if (request.mode === "new") {
			this.refreshCampaigns(false);
			if (request.prompt) this.promptInput.setValue(request.prompt);
			this.screen = "new";
			this.newFocus = request.prompt ? "roster" : "prompt";
			this.syncPollTimer();
			return;
		}
		if (request.mode === "show") {
			const dir = resolve(this.deps.workspace, request.dir);
			const summary = readCampaignDir(dir);
			if (!summary) {
				this.refreshCampaigns(false);
				this.statusNote = `No campaign entries found in ${dir}`;
				this.screen = "list";
			} else {
				if (!this.extraDirs.includes(dir)) this.extraDirs.push(dir);
				this.activeDir = dir;
				this.activeSummary = summary;
				this.selectedEntry = 0;
				this.pinnedEntry = null;
				this.screen = "campaign";
				this.refreshCampaigns(true);
			}
			this.syncPollTimer();
			return;
		}
		if (request.mode === "run") {
			this.startFromRequest(request);
		}
	}

	private startFromRequest(request: Extract<CampaignOpenRequest, { mode: "run" }>): void {
		let roster: CampaignRosterEntry[] = [...request.contenders];
		if (request.rosterFile) {
			const rosterPath = resolve(this.deps.workspace, request.rosterFile);
			try {
				roster = parseCampaignRosterYaml(readFileSync(rosterPath, "utf8"));
			} catch (error) {
				this.statusNote = error instanceof Error ? error.message : String(error);
				this.screen = "new";
				this.deps.notify("error", `campaign: ${this.statusNote}`, "campaign:error");
				return;
			}
		}
		if (roster.length === 0) {
			this.promptInput.setValue(request.prompt);
			this.statusNote = "Pick at least one roster model and press Ctrl+S to launch";
			this.screen = "new";
			this.newFocus = "roster";
			return;
		}
		let answers = "answers: []\n";
		if (request.answersFile) {
			const answersPath = resolve(this.deps.workspace, request.answersFile);
			if (!existsSync(answersPath)) {
				this.statusNote = `answers file not found: ${answersPath}`;
				this.screen = "new";
				this.deps.notify("error", `campaign: ${this.statusNote}`, "campaign:error");
				return;
			}
			answers = readFileSync(answersPath, "utf8");
		}
		this.launchCampaign({
			fixture: request.fixture ?? ".",
			roster,
			prompt: request.prompt,
			answersFile: request.answersFile ?? null,
			answers,
			out: request.out ?? null,
			repeat: request.repeat ?? 1,
			timeoutSeconds: request.timeoutSeconds ?? DEFAULT_TIMEOUT_SECONDS,
			autonomy: request.autonomy ?? "default",
			probe: request.probe ?? null,
			grader: request.grader ?? null,
			arm: request.arm ?? null,
			...(request.preset !== undefined ? { preset: request.preset } : {}),
		});
	}

	private launchCampaign(req: Parameters<CampaignRunner["start"]>[0]): void {
		this.statusNote = null;
		this.screen = "campaign";
		this.compareMode = false;
		this.selectedEntry = 0;
		this.pinnedEntry = null;
		this.detailScroll = 0;
		void this.deps.runner
			.start(req)
			.then((summary) => {
				if (this.disposed) return;
				this.activeDir = summary.record.out;
				this.activeSummary = summary;
				if (!this.extraDirs.includes(summary.record.out)) this.extraDirs.push(summary.record.out);
				this.refreshCampaigns(true);
				this.syncPollTimer();
				this.deps.requestRender();
			})
			.catch((error) => {
				if (this.disposed) return;
				const msg = error instanceof Error ? error.message : String(error);
				this.statusNote = msg;
				this.deps.notify("error", `campaign: ${msg}`, "campaign:error");
				this.deps.requestRender();
			});
	}

	private currentEntry(): CampaignEntryResult | null {
		return this.activeSummary?.record.entries[this.selectedEntry] ?? null;
	}

	private comparePair(): { baseline: CampaignEntryResult; candidate: CampaignEntryResult } | null {
		const entries = this.activeSummary?.record.entries ?? [];
		if (entries.length < 2) return null;
		const baseIdx = this.pinnedEntry ?? (this.selectedEntry === 0 ? 1 : 0);
		let candIdx = this.selectedEntry;
		if (candIdx === baseIdx) candIdx = baseIdx === 0 ? 1 : 0;
		const baseline = entries[baseIdx];
		const candidate = entries[candIdx];
		if (!baseline || !candidate) return null;
		return { baseline, candidate };
	}

	private detailMetaFor(entry: CampaignEntryResult | null): { stream: CampaignLiveStream; stderr: string } {
		if (!entry) return { stream: { text: "", tools: [], turns: 0, lastEvent: null, bytes: 0 }, stderr: "" };
		return {
			stream: readCampaignEntryStream(entry.dir),
			stderr: readCampaignEntryStderr(entry.dir),
		};
	}

	getTitle(): string {
		if (this.screen === "list") return `Campaigns (${this.campaigns.length})`;
		if (this.screen === "new") return `New Campaign (${this.chosenModels.size} selected)`;
		if (!this.activeSummary) return "Campaign";
		const live = this.deps.runner.active();
		if (live?.running && live.summary.record.out === this.activeSummary.record.out) {
			return `Campaign ${GLYPH.sep} ${live.progress}`;
		}
		const base = this.compareMode ? "Campaign Compare" : "Campaign";
		return `${base} ${GLYPH.sep} ${this.activeSummary.totals.completed}/${this.activeSummary.totals.total} completed`;
	}

	getHint(width: number): string {
		let entries: HintEntry[];
		let escapeHint: HintEntry | "close" | "back";
		if (this.screen === "list") {
			entries = [
				{ key: GLYPH.upDown, verb: "select" },
				{ key: "Enter", verb: "open" },
				{ key: "n", verb: "new" },
				{ key: "r", verb: "refresh" },
			];
			escapeHint = this.activeSummary ? "back" : "close";
		} else if (this.screen === "new") {
			entries = [
				{ key: "Tab", verb: "section" },
				{ key: "Space", verb: "toggle model" },
				{ key: "Ctrl+S", verb: "launch" },
			];
			escapeHint = "back";
		} else if (this.compareMode) {
			entries = [
				{ key: GLYPH.upDown, verb: "scroll" },
				{ key: "[ / ]", verb: "candidate" },
				{ key: "p", verb: "pin" },
				{ key: "c", verb: "matrix" },
			];
			escapeHint = { key: "Esc", verb: "matrix" };
		} else {
			const running = this.deps.runner.active()?.running === true;
			entries = [
				{ key: GLYPH.upDown, verb: this.focusPane === "matrix" ? "entry" : "scroll" },
				{ key: "Tab", verb: "pane" },
				{ key: "1-4", verb: "tab" },
				{ key: "p", verb: "pin" },
				{ key: "c", verb: "compare" },
				{ key: "z", verb: this.zoomed ? "unzoom" : "zoom" },
				{ key: "l", verb: "list" },
				{ key: "n", verb: "new" },
				...(running ? [{ key: "x", verb: this.cancelArmed ? "confirm stop" : "stop" }] : [{ key: "r", verb: "reload" }]),
			];
			escapeHint = this.zoomed ? { key: "Esc", verb: "unzoom" } : "close";
		}
		return buildResponsiveHint(entries, escapeHint)(width);
	}

	handleInput(data: string): void {
		if (isKeyRelease(data)) return;
		if (this.screen === "list") {
			this.handleListInput(data);
			return;
		}
		if (this.screen === "new") {
			this.handleNewInput(data);
			return;
		}
		this.handleCampaignInput(data);
	}

	private handleListInput(data: string): void {
		const key = localKey(data);
		if (matchesKey(data, "escape") || matchesKey(data, "ctrl+c")) {
			if (this.activeSummary) this.screen = "campaign";
			else this.deps.onClose();
			this.deps.requestRender();
			return;
		}
		if (matchesKey(data, "up") || key === "k") {
			if (this.campaigns.length > 0) {
				this.listSelected = (this.listSelected - 1 + this.campaigns.length) % this.campaigns.length;
				this.deps.requestRender();
			}
			return;
		}
		if (matchesKey(data, "down") || key === "j") {
			if (this.campaigns.length > 0) {
				this.listSelected = (this.listSelected + 1) % this.campaigns.length;
				this.deps.requestRender();
			}
			return;
		}
		if (matchesKey(data, "enter")) {
			const picked = this.campaigns[this.listSelected];
			if (picked) {
				this.activeDir = picked.record.out;
				this.activeSummary = readCampaignDir(picked.record.out) ?? picked;
				this.selectedEntry = 0;
				this.pinnedEntry = null;
				this.compareMode = false;
				this.detailScroll = 0;
				this.screen = "campaign";
				this.syncPollTimer();
				this.deps.requestRender();
			}
			return;
		}
		if (key === "n") {
			this.refreshModels();
			this.screen = "new";
			this.deps.requestRender();
			return;
		}
		if (key === "r") {
			this.refreshCampaigns(true);
			this.deps.requestRender();
		}
	}

	private handleNewInput(data: string): void {
		const key = localKey(data);
		if (matchesKey(data, "escape") || matchesKey(data, "ctrl+c")) {
			this.screen = this.activeSummary ? "campaign" : "list";
			this.deps.requestRender();
			return;
		}
		if (matchesKey(data, "ctrl+s")) {
			this.submitNewCampaign();
			return;
		}
		if (matchesKey(data, "tab")) {
			this.newFocus = this.newFocus === "roster" ? "prompt" : this.newFocus === "prompt" ? "options" : "roster";
			this.deps.requestRender();
			return;
		}
		if (this.newFocus === "prompt") {
			if (matchesKey(data, "enter")) {
				this.newFocus = "roster";
				this.deps.requestRender();
				return;
			}
			this.promptInput.handleInput(data);
			this.deps.requestRender();
			return;
		}
		if (this.newFocus === "roster") {
			if (matchesKey(data, "up") || key === "k") {
				if (this.modelOptions.length > 0) {
					this.modelCursor = (this.modelCursor - 1 + this.modelOptions.length) % this.modelOptions.length;
					this.deps.requestRender();
				}
				return;
			}
			if (matchesKey(data, "down") || key === "j") {
				if (this.modelOptions.length > 0) {
					this.modelCursor = (this.modelCursor + 1) % this.modelOptions.length;
					this.deps.requestRender();
				}
				return;
			}
			if (data === " " || matchesKey(data, "enter")) {
				const opt = this.modelOptions[this.modelCursor];
				if (opt) {
					if (this.chosenModels.has(opt.key)) this.chosenModels.delete(opt.key);
					else this.chosenModels.add(opt.key);
					this.deps.requestRender();
				}
				return;
			}
			return;
		}
		if (matchesKey(data, "up")) {
			const order: Array<typeof this.optionField> = ["fixture", "repeat", "autonomy", "arm"];
			const idx = order.indexOf(this.optionField);
			this.optionField = order[(idx - 1 + order.length) % order.length] ?? "fixture";
			this.deps.requestRender();
			return;
		}
		if (matchesKey(data, "down")) {
			const order: Array<typeof this.optionField> = ["fixture", "repeat", "autonomy", "arm"];
			const idx = order.indexOf(this.optionField);
			this.optionField = order[(idx + 1) % order.length] ?? "fixture";
			this.deps.requestRender();
			return;
		}
		if (this.optionField === "repeat") {
			if (matchesKey(data, "left") || data === "-") this.repeatCount = Math.max(1, this.repeatCount - 1);
			else if (matchesKey(data, "right") || data === "+" || data === " ")
				this.repeatCount = Math.min(10, this.repeatCount + 1);
			this.deps.requestRender();
			return;
		}
		if (this.optionField === "autonomy") {
			if (matchesKey(data, "left") || matchesKey(data, "right") || data === " " || matchesKey(data, "enter")) {
				this.autonomy = this.autonomy === "default" ? "yolo" : "default";
				this.deps.requestRender();
			}
			return;
		}
		if (this.optionField === "fixture") {
			this.fixtureInput.handleInput(data);
			this.deps.requestRender();
			return;
		}
		this.armInput.handleInput(data);
		this.deps.requestRender();
	}

	private submitNewCampaign(): void {
		const prompt = this.promptInput.getValue().trim();
		if (prompt.length === 0) {
			this.statusNote = "Enter a prompt before launching";
			this.newFocus = "prompt";
			this.deps.requestRender();
			return;
		}
		const roster: CampaignRosterEntry[] = [];
		for (const opt of this.modelOptions) {
			if (!this.chosenModels.has(opt.key)) continue;
			roster.push({ connection: opt.connection, model: opt.model, thinking: null, label: opt.key });
		}
		if (roster.length === 0) {
			this.statusNote = "Select at least one model in the roster";
			this.newFocus = "roster";
			this.deps.requestRender();
			return;
		}
		const fixture = this.fixtureInput.getValue().trim() || ".";
		const arm = this.armInput.getValue().trim() || null;
		this.launchCampaign({
			fixture,
			roster,
			prompt,
			answersFile: null,
			answers: "answers: []\n",
			out: null,
			repeat: this.repeatCount,
			timeoutSeconds: DEFAULT_TIMEOUT_SECONDS,
			autonomy: this.autonomy,
			probe: null,
			grader: null,
			arm,
		});
	}

	private handleCampaignInput(data: string): void {
		const key = localKey(data);
		if (this.cancelArmed && key !== "x") {
			this.cancelArmed = false;
			this.deps.requestRender();
		}
		if (matchesKey(data, "escape") || matchesKey(data, "ctrl+c")) {
			if (this.compareMode) {
				this.compareMode = false;
				this.deps.requestRender();
				return;
			}
			if (this.zoomed) {
				this.zoomed = false;
				this.deps.requestRender();
				return;
			}
			this.deps.onClose();
			return;
		}

		const count = this.activeSummary?.record.entries.length ?? 0;

		if (this.compareMode) {
			if (matchesKey(data, "up") || key === "k") {
				this.compareScroll = Math.max(0, this.compareScroll - 1);
			} else if (matchesKey(data, "down") || key === "j") {
				this.compareScroll += 1;
			} else if (matchesKey(data, "pageUp")) {
				this.compareScroll = Math.max(0, this.compareScroll - Math.max(4, this.rows - 6));
			} else if (matchesKey(data, "pageDown")) {
				this.compareScroll += Math.max(4, this.rows - 6);
			} else if ((key === "[" || matchesKey(data, "left")) && count > 1) {
				this.selectedEntry = (this.selectedEntry - 1 + count) % count;
				this.compareScroll = 0;
			} else if ((key === "]" || matchesKey(data, "right")) && count > 1) {
				this.selectedEntry = (this.selectedEntry + 1) % count;
				this.compareScroll = 0;
			} else if (key === "p" && count > 1) {
				this.pinnedEntry = this.selectedEntry;
			} else if (key === "c") {
				this.compareMode = false;
			}
			this.deps.requestRender();
			return;
		}

		if (matchesKey(data, "tab") || matchesKey(data, "left") || matchesKey(data, "right")) {
			this.focusPane = this.focusPane === "matrix" ? "detail" : "matrix";
			this.deps.requestRender();
			return;
		}
		if (matchesKey(data, "up") || key === "k") {
			if (this.focusPane === "matrix" && count > 0) {
				this.selectedEntry = (this.selectedEntry - 1 + count) % count;
				this.detailScroll = 0;
			} else {
				this.detailScroll = Math.max(0, this.detailScroll - 1);
			}
			this.deps.requestRender();
			return;
		}
		if (matchesKey(data, "down") || key === "j") {
			if (this.focusPane === "matrix" && count > 0) {
				this.selectedEntry = (this.selectedEntry + 1) % count;
				this.detailScroll = 0;
			} else {
				this.detailScroll += 1;
			}
			this.deps.requestRender();
			return;
		}
		if (matchesKey(data, "pageUp")) {
			this.detailScroll = Math.max(0, this.detailScroll - Math.max(4, this.rows - 8));
			this.deps.requestRender();
			return;
		}
		if (matchesKey(data, "pageDown")) {
			this.detailScroll += Math.max(4, this.rows - 8);
			this.deps.requestRender();
			return;
		}
		if (key === "1") {
			this.detailTab = "overview";
			this.detailScroll = 0;
			this.deps.requestRender();
			return;
		}
		if (key === "2") {
			this.detailTab = "context";
			this.detailScroll = 0;
			this.deps.requestRender();
			return;
		}
		if (key === "3") {
			this.detailTab = "output";
			this.detailScroll = 0;
			this.deps.requestRender();
			return;
		}
		if (key === "4") {
			this.detailTab = "stderr";
			this.detailScroll = 0;
			this.deps.requestRender();
			return;
		}
		if (key === "v") {
			const order: CampaignDetailTab[] = ["overview", "context", "output", "stderr"];
			this.detailTab = order[(order.indexOf(this.detailTab) + 1) % order.length] ?? "overview";
			this.detailScroll = 0;
			this.deps.requestRender();
			return;
		}
		if (key === "p" && count > 0) {
			this.pinnedEntry = this.pinnedEntry === this.selectedEntry ? null : this.selectedEntry;
			this.deps.requestRender();
			return;
		}
		if (key === "c") {
			if (count < 2) {
				this.statusNote = "Need at least 2 entries to compare side by side";
			} else {
				this.compareMode = true;
				this.compareScroll = 0;
				this.statusNote = null;
			}
			this.deps.requestRender();
			return;
		}
		if (key === "z") {
			this.zoomed = !this.zoomed;
			this.deps.requestRender();
			return;
		}
		if (key === "l") {
			this.refreshCampaigns(true);
			this.screen = "list";
			this.deps.requestRender();
			return;
		}
		if (key === "n") {
			this.refreshModels();
			this.screen = "new";
			this.deps.requestRender();
			return;
		}
		if (key === "r") {
			this.refreshCampaigns(true);
			this.syncPollTimer();
			this.deps.requestRender();
			return;
		}
		if (key === "x" && this.deps.runner.active()?.running) {
			if (!this.cancelArmed) {
				this.cancelArmed = true;
			} else {
				this.cancelArmed = false;
				this.deps.runner.cancel();
			}
			this.deps.requestRender();
		}
	}

	render(width: number): string[] {
		const safeW = Math.max(1, Math.floor(width));
		if (this.screen === "list") return this.renderList(safeW);
		if (this.screen === "new") return this.renderNew(safeW);
		return this.renderCampaign(safeW);
	}

	private renderList(width: number): string[] {
		const theme = pancodeTheme();
		const lines: string[] = [];
		if (this.statusNote) {
			lines.push(truncateToWidth(theme.fg("warning", this.statusNote), width, GLYPH.ellipsis, true));
			lines.push("");
		}
		const rows = renderCampaignListLines(this.campaigns, this.listSelected, width);
		const bodyBudget = Math.max(1, this.rows - lines.length);
		const [start, end] = centeredWindow(rows.length, this.listSelected, bodyBudget);
		lines.push(...rows.slice(start, end));
		return fitRows(lines, width, this.rows);
	}

	private renderNew(width: number): string[] {
		const theme = pancodeTheme();
		const lines: string[] = [];
		if (this.statusNote) {
			lines.push(truncateToWidth(theme.fg("warning", this.statusNote), width, GLYPH.ellipsis, true));
		}
		const sec = (id: NewCampaignFocus, label: string): string =>
			this.newFocus === id
				? `${theme.fg("accent", GLYPH.laneOwner)} ${theme.style("accent", label, { bold: true })}`
				: `${theme.fg("annotation", GLYPH.laneCurrent)} ${theme.fg("annotation", label)}`;

		let focusLine = 0;
		lines.push(sec("prompt", "Prompt"));
		if (this.newFocus === "prompt") focusLine = lines.length;
		lines.push(...this.promptInput.render(width));
		lines.push("");

		lines.push(sec("roster", `Roster (${this.chosenModels.size} selected)`));
		const maxModels = Math.max(1, this.rows - lines.length - 7);
		if (this.modelOptions.length === 0) {
			if (this.newFocus === "roster") focusLine = lines.length;
			lines.push(theme.fg("annotation", "  No configured provider models found."));
		} else {
			const [start, end] = centeredWindow(this.modelOptions.length, this.modelCursor, maxModels);
			for (let absIdx = start; absIdx < end; absIdx++) {
				const opt = this.modelOptions[absIdx];
				if (!opt) continue;
				const selected = this.newFocus === "roster" && absIdx === this.modelCursor;
				if (selected) focusLine = lines.length;
				const checked = this.chosenModels.has(opt.key)
					? theme.fg("success", GLYPH.ok)
					: theme.fg("annotation", GLYPH.hollow);
				const avail = opt.available ? "" : theme.fg("warning", ` (${opt.reason || "unavailable"})`);
				lines.push(
					truncateToWidth(
						`${selectionMark(selected)} ${checked} ${selectionLabel(selected, opt.key)}${avail}`,
						width,
						GLYPH.ellipsis,
						true,
					),
				);
			}
		}

		lines.push("");
		lines.push(sec("options", "Options"));
		const optRow = (field: typeof this.optionField, label: string, body: string): string => {
			const active = this.newFocus === "options" && this.optionField === field;
			if (active) focusLine = lines.length;
			return truncateToWidth(
				`${selectionMark(active)} ${selectionLabel(active, label.padEnd(10))} ${body}`,
				width,
				GLYPH.ellipsis,
				true,
			);
		};
		const inputW = Math.max(1, width - 16);
		lines.push(optRow("fixture", "Fixture", this.fixtureInput.render(inputW)[0] ?? "."));
		lines.push(optRow("repeat", "Repeat", `${this.repeatCount}x ${theme.fg("annotation", "(- / +)")}`));
		lines.push(optRow("autonomy", "Autonomy", `${this.autonomy} ${theme.fg("annotation", "(Space toggles)")}`));
		lines.push(optRow("arm", "Arm label", this.armInput.render(inputW)[0] ?? ""));
		if (lines.length > this.rows) {
			const [start, end] = centeredWindow(lines.length, focusLine, this.rows);
			return fitRows(lines.slice(start, end), width, this.rows);
		}
		return fitRows(lines, width, this.rows);
	}

	private renderCampaign(width: number): string[] {
		const theme = pancodeTheme();
		const summary = this.activeSummary;
		if (!summary) {
			return fitRows(
				[
					theme.fg("annotation", "No campaign loaded."),
					theme.fg("annotation", "Press n to launch a campaign, l to list campaigns, or run /campaign show <dir>."),
				],
				width,
				this.rows,
			);
		}
		const live = this.deps.runner.active();
		const progress = live && live.summary.record.out === summary.record.out ? live.progress : null;
		const lines: string[] = [...renderCampaignHeader(summary, width, progress, this.tick)];
		if (this.statusNote) {
			lines.push(truncateToWidth(theme.fg("warning", this.statusNote), width, GLYPH.ellipsis, true));
		}
		lines.push(rule(theme, width));

		const bodyHeight = Math.max(1, this.rows - lines.length);

		if (this.compareMode) {
			const pair = this.comparePair();
			if (!pair) {
				lines.push(theme.fg("annotation", "Need at least 2 entries to compare side by side."));
				return fitRows(lines, width, this.rows);
			}
			const baseStream = readCampaignEntryStream(pair.baseline.dir);
			const candStream = readCampaignEntryStream(pair.candidate.dir);
			const layout = campaignCompareLayout(width);
			const modeLabel = layout.mode === "columns" ? "side-by-side" : "stacked";
			lines.push(
				truncateToWidth(
					theme.fg(
						"annotation",
						[`Compare (${modeLabel})`, "p to pin baseline", "[ / ] to cycle candidate"].join(dotSep(theme)),
					),
					width,
					GLYPH.ellipsis,
					true,
				),
			);
			const cmp = renderCampaignCompareView({
				summary,
				baseline: pair.baseline,
				candidate: pair.candidate,
				baselineStream: baseStream,
				candidateStream: candStream,
				scrollOffset: this.compareScroll,
				width,
				height: Math.max(1, bodyHeight - 1),
			});
			this.compareScroll = Math.min(this.compareScroll, cmp.maxScroll);
			lines.push(...cmp.lines);
			return fitRows(lines, width, this.rows);
		}

		const layout = campaignSplitLayout(width, this.zoomed);
		const entry = this.currentEntry();
		const detailData = this.detailMetaFor(entry);

		if (layout.mode === "split") {
			const left = renderCampaignMatrixPane({
				summary,
				selectedIndex: this.selectedEntry,
				pinnedIndex: this.pinnedEntry,
				focused: this.focusPane === "matrix",
				width: layout.leftWidth,
				height: bodyHeight,
				tick: this.tick,
			});
			const right = renderCampaignDetailPane({
				summary,
				entry,
				stream: detailData.stream,
				stderrText: detailData.stderr,
				tab: this.detailTab,
				scrollOffset: this.detailScroll,
				focused: this.focusPane === "detail",
				width: layout.rightWidth,
				height: bodyHeight,
			});
			this.detailScroll = Math.min(this.detailScroll, right.maxScroll);
			lines.push(...zipTwoColumns(left, right.lines, layout.leftWidth, layout.rightWidth));
		} else {
			const showSwitcher = bodyHeight >= 4;
			const paneHeight = showSwitcher ? bodyHeight - 1 : bodyHeight;
			if (showSwitcher) {
				const tab = (active: boolean, label: string): string =>
					active
						? theme.style("selectedOption", `[${label}]`, { bold: true, bg: "selectionBackground" })
						: theme.fg("annotation", label);
				const modeTag = this.zoomed ? "zoomed, z unzooms" : "narrow, Tab switches";
				lines.push(
					truncateToWidth(
						`${tab(this.focusPane === "matrix", "Matrix")}  ${tab(this.focusPane === "detail", "Detail")}  ${theme.fg("annotation", `(${modeTag})`)}`,
						width,
						GLYPH.ellipsis,
						true,
					),
				);
			}
			if (this.focusPane === "matrix") {
				lines.push(
					...renderCampaignMatrixPane({
						summary,
						selectedIndex: this.selectedEntry,
						pinnedIndex: this.pinnedEntry,
						focused: true,
						width: layout.width,
						height: paneHeight,
						tick: this.tick,
					}),
				);
			} else {
				const detail = renderCampaignDetailPane({
					summary,
					entry,
					stream: detailData.stream,
					stderrText: detailData.stderr,
					tab: this.detailTab,
					scrollOffset: this.detailScroll,
					focused: true,
					width: layout.width,
					height: paneHeight,
				});
				this.detailScroll = Math.min(this.detailScroll, detail.maxScroll);
				lines.push(...detail.lines);
			}
		}

		return fitRows(lines, width, this.rows);
	}
}

export function openCampaignOverlay(
	tui: TUI,
	deps: Omit<CampaignOverlayDeps, "requestRender"> & { width: number },
): OverlayHandle {
	const view = new CampaignOverlayView({
		...deps,
		requestRender: () => tui.requestRender(),
	});
	const handle = showPancodeOverlayFrame(tui, view, {
		markerId: "campaign",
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
