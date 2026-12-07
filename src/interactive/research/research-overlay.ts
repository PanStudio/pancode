// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
/**
 * Built-in Research hill-climb TUI canvas (`/research`).
 *
 * Shows the objective metric trajectory over runs (monotone kept-baseline
 * frontier + kept/rejected candidate points), split-pane Iteration Timeline +
 * 3-tab Inspector (Summary, Raw Interleaved Samples & CI, Files & Agent),
 * deterministic bootstrap regrade audit (`g`), campaign browser (`l`), and
 * live `pancode research start|resume|stop` controls.
 */
import type { NotificationLevel } from "../../core/views/notice-words.js";
import type { Component, OverlayHandle, TUI } from "../../engine/tui.js";
import { Input, isKeyRelease, matchesKey, truncateToWidth } from "../../engine/tui.js";
import {
	listResearchCampaigns,
	readResearchCampaign,
	readResearchSamples,
	recomputeResearchCampaign,
} from "../../lib/research/store.js";
import type {
	ResearchAutonomy,
	ResearchCampaignView,
	ResearchDirection,
	ResearchOpenRequest,
	ResearchRegradeReport,
} from "../../lib/research/types.js";
import type { ResearchRunner } from "../../session-control/research-runner.js";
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
import { GLYPH, pancodeTheme, rule } from "../theme/index.js";
import {
	type ResearchDetailTab,
	renderHillClimbChart,
	renderResearchDetailPane,
	renderResearchHeader,
	renderResearchListLines,
	renderResearchTimelinePane,
	researchSplitLayout,
	researchTimelineRows,
	zipResearchColumns,
} from "./research-model.js";

const LIVE_POLL_MS = 600;

type ResearchScreen = "research" | "list" | "new";
type ResearchFocusPane = "timeline" | "detail";
type NewField = "check" | "metric" | "direction" | "iterations" | "trials" | "gates" | "scope" | "autonomy" | "goal";

export interface ResearchOverlayDeps {
	runner: ResearchRunner;
	workspace: string;
	initialRequest?: ResearchOpenRequest;
	notify: (level: NotificationLevel, text: string, key?: string) => void;
	onClose: () => void;
	requestRender: () => void;
}

class ResearchOverlayView implements Component, RowBudgetedBody {
	private screen: ResearchScreen = "research";
	private rows = 22;
	private tick = 0;
	private disposed = false;

	private campaigns: ResearchCampaignView[] = [];
	private activeId: string | null = null;
	private activeView: ResearchCampaignView | null = null;
	private regrade: ResearchRegradeReport | null = null;
	private listSelected = 0;

	private focusPane: ResearchFocusPane = "timeline";
	private selectedRow = 0;
	private detailTab: ResearchDetailTab = "summary";
	private detailScroll = 0;
	private zoomed = false;
	private stopArmed = false;
	private statusNote: string | null = null;

	// New campaign composer state
	private availableChecks: Array<{ id: string; kind: string }> = [];
	private checksError: string | null = null;
	private checkIdx = 0;
	private selectedGates = new Set<string>();
	private gateCursor = 0;
	private activeField: NewField = "check";
	private metricInput = new Input();
	private metricTouched = false;
	private direction: ResearchDirection = "min";
	private maxIterations = 5;
	private trials = 5;
	private scopeInput = new Input();
	private goalInput = new Input();
	private autonomy: ResearchAutonomy = "default";

	private pollTimer: ReturnType<typeof setInterval> | null = null;
	private unsubscribeRunner: (() => void) | null = null;

	constructor(private readonly deps: ResearchOverlayDeps) {
		this.refreshChecks();
		this.syncMetricDefault();
		this.unsubscribeRunner = this.deps.runner.subscribe(() => {
			if (this.disposed) return;
			const proc = this.deps.runner.active();
			if (proc?.campaignId) {
				this.activeId = proc.campaignId;
				this.refreshData(true);
			}
			if (proc?.error) this.statusNote = proc.error;
			this.syncPollTimer();
			this.deps.requestRender();
		});
		this.applyInitialRequest(deps.initialRequest);
	}

	private activeTextInput(): Input | null {
		if (this.screen !== "new") return null;
		if (this.activeField === "metric") return this.metricInput;
		if (this.activeField === "scope") return this.scopeInput;
		if (this.activeField === "goal") return this.goalInput;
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

	private refreshChecks(): void {
		try {
			const catalog = loadProjectVerifierCatalog(this.deps.workspace);
			if (catalog.ok && catalog.source) {
				this.availableChecks = catalog.source.checks.map((c) => ({ id: c.id, kind: c.kind }));
				this.checksError = null;
			} else {
				this.availableChecks = [];
				this.checksError = catalog.ok ? null : (catalog.reason ?? null);
			}
		} catch (error) {
			this.availableChecks = [];
			this.checksError = error instanceof Error ? error.message : String(error);
		}
		this.checkIdx = Math.max(0, Math.min(this.checkIdx, Math.max(0, this.availableChecks.length - 1)));
		const validIds = new Set(this.availableChecks.map((c) => c.id));
		for (const id of [...this.selectedGates]) {
			if (!validIds.has(id)) this.selectedGates.delete(id);
		}
		this.pruneObjectiveFromGates();
	}

	private gateCandidates(): string[] {
		const objId = this.availableChecks[this.checkIdx]?.id;
		return this.availableChecks.map((c) => c.id).filter((id) => id !== objId);
	}

	private pruneObjectiveFromGates(): void {
		const objId = this.availableChecks[this.checkIdx]?.id;
		if (objId !== undefined) this.selectedGates.delete(objId);
		const candidates = this.gateCandidates();
		this.gateCursor = candidates.length === 0 ? 0 : Math.max(0, Math.min(this.gateCursor, candidates.length - 1));
	}

	private syncMetricDefault(): void {
		if (this.metricTouched) return;
		const selected = this.availableChecks[this.checkIdx];
		this.metricInput.setValue(selected?.kind === "perf-budget" ? "wall_ms" : "");
	}

	private refreshData(preserveId = true): void {
		const prevId = this.activeView?.campaign.id ?? null;
		const prevCount = this.activeView?.iterations.length ?? -1;
		this.campaigns = listResearchCampaigns(this.deps.runner.dataDir);
		if (preserveId && this.activeId !== null) {
			const fresh = readResearchCampaign(this.deps.runner.dataDir, this.activeId);
			if (fresh) {
				this.activeView = fresh;
				if (fresh.campaign.id !== prevId || fresh.iterations.length !== prevCount) this.regrade = null;
				this.clampSelections();
				return;
			}
		}
		const first = this.campaigns[0];
		if (first) {
			this.activeId = first.campaign.id;
			this.activeView = first;
			if (first.campaign.id !== prevId || first.iterations.length !== prevCount) this.regrade = null;
		} else {
			this.activeView = null;
			this.regrade = null;
		}
		this.clampSelections();
	}

	private clampSelections(): void {
		const rowCount = this.activeView ? researchTimelineRows(this.activeView).length : 0;
		this.selectedRow = rowCount === 0 ? 0 : Math.max(0, Math.min(this.selectedRow, rowCount - 1));
		this.listSelected =
			this.campaigns.length === 0 ? 0 : Math.max(0, Math.min(this.listSelected, this.campaigns.length - 1));
	}

	private isLive(): boolean {
		return this.deps.runner.active()?.running === true || this.activeView?.lockLive === true;
	}

	private syncPollTimer(): void {
		const live = this.isLive();
		if (live && this.pollTimer === null && !this.disposed) {
			this.pollTimer = setInterval(() => {
				if (this.disposed) return;
				this.tick++;
				const proc = this.deps.runner.active();
				if (proc?.campaignId && this.activeId !== proc.campaignId) {
					this.activeId = proc.campaignId;
				}
				this.refreshData(true);
				this.deps.requestRender();
			}, LIVE_POLL_MS);
		} else if (!live && this.pollTimer !== null) {
			clearInterval(this.pollTimer);
			this.pollTimer = null;
		}
	}

	private applyInitialRequest(request?: ResearchOpenRequest): void {
		if (!request || request.mode === "home") {
			this.refreshData(false);
			this.screen = this.activeView ? "research" : "list";
			this.syncPollTimer();
			return;
		}
		if (request.mode === "list") {
			this.refreshData(false);
			this.screen = "list";
			this.syncPollTimer();
			return;
		}
		if (request.mode === "new") {
			this.refreshData(false);
			this.refreshChecks();
			this.syncMetricDefault();
			this.screen = "new";
			this.syncPollTimer();
			return;
		}
		if (request.mode === "show") {
			this.activeId = request.id;
			this.refreshData(true);
			if (!this.activeView || this.activeView.campaign.id !== request.id) {
				this.statusNote = `Research campaign '${request.id}' not found under .pancode/data/research/`;
				this.screen = "list";
			} else {
				this.screen = "research";
				if (request.regrade) this.runRegrade();
			}
			this.syncPollTimer();
			return;
		}
		if (request.mode === "resume") {
			this.activeId = request.id;
			this.refreshData(true);
			this.screen = "research";
			try {
				this.deps.runner.resume(request.id);
				this.statusNote = null;
			} catch (error) {
				this.statusNote = error instanceof Error ? error.message : String(error);
			}
			this.syncPollTimer();
			return;
		}
		if (request.mode === "start") {
			this.activeId = null;
			this.activeView = null;
			this.regrade = null;
			this.selectedRow = 0;
			this.detailScroll = 0;
			this.screen = "research";
			try {
				this.deps.runner.start(request.request);
				this.statusNote = null;
			} catch (error) {
				this.statusNote = error instanceof Error ? error.message : String(error);
			}
			this.syncPollTimer();
		}
	}

	private runRegrade(): void {
		if (!this.activeView) return;
		const report = recomputeResearchCampaign(this.deps.runner.dataDir, this.activeView.campaign.id);
		this.regrade = report;
		if (!report) {
			this.statusNote = "Could not recompute campaign samples";
		} else if (report.agrees) {
			this.statusNote = `Bootstrap audit passed across ${report.grades.length} measured grade(s)`;
		} else {
			const diffs = report.grades.filter((g) => !g.agrees).map((g) => (g.of === "aa" ? "A/A" : `it-${g.of}`));
			this.statusNote = `Bootstrap audit DISAGREED on: ${diffs.join(", ")}`;
		}
	}

	getTitle(): string {
		if (this.screen === "list") return `Research Campaigns (${this.campaigns.length})`;
		if (this.screen === "new") return "New Research Hill-Climb";
		const proc = this.deps.runner.active();
		if (proc?.running) return `Research ${GLYPH.sep} ${proc.step}`;
		if (!this.activeView) return "Research";
		const obj = this.activeView.campaign.objective;
		return `Research ${GLYPH.sep} ${obj.direction} ${obj.metric} (${this.activeView.ratchets} kept)`;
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
			escapeHint = this.activeView ? "back" : "close";
		} else if (this.screen === "new") {
			entries = [
				{ key: GLYPH.upDown, verb: "field" },
				{ key: GLYPH.leftRight, verb: "adjust" },
				{ key: "Ctrl+S", verb: "start" },
			];
			escapeHint = "back";
		} else {
			const running = this.deps.runner.active()?.running === true;
			if (!this.activeView) {
				entries = [
					{ key: "l", verb: "list" },
					{ key: "n", verb: "new" },
					...(running ? [{ key: "x", verb: this.stopArmed ? "confirm stop" : "stop" }] : [{ key: "r", verb: "refresh" }]),
				];
				escapeHint = "close";
			} else {
				entries = [
					{ key: GLYPH.upDown, verb: this.focusPane === "timeline" ? "step" : "scroll" },
					{ key: "Tab", verb: "pane" },
					{ key: "1-3", verb: "tab" },
					{ key: "g", verb: "regrade audit" },
					{ key: "z", verb: this.zoomed ? "unzoom" : "zoom" },
					{ key: "l", verb: "list" },
					{ key: "n", verb: "new" },
					...(running
						? [{ key: "x", verb: this.stopArmed ? "confirm stop" : "stop" }]
						: [
								{ key: "R", verb: "resume" },
								{ key: "r", verb: "refresh" },
							]),
				];
				escapeHint = this.zoomed ? { key: "Esc", verb: "unzoom" } : "close";
			}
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
		this.handleResearchInput(data);
	}

	private handleListInput(data: string): void {
		const key = localKey(data);
		if (matchesKey(data, "escape") || matchesKey(data, "ctrl+c")) {
			if (this.activeView) this.screen = "research";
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
				this.activeId = picked.campaign.id;
				this.activeView = readResearchCampaign(this.deps.runner.dataDir, picked.campaign.id) ?? picked;
				this.regrade = null;
				this.selectedRow = 0;
				this.detailScroll = 0;
				this.statusNote = null;
				this.screen = "research";
				this.syncPollTimer();
				this.deps.requestRender();
			}
			return;
		}
		if (key === "n") {
			this.refreshChecks();
			this.syncMetricDefault();
			this.statusNote = null;
			this.screen = "new";
			this.deps.requestRender();
			return;
		}
		if (key === "r") {
			this.refreshData(true);
			this.deps.requestRender();
		}
	}

	private handleNewInput(data: string): void {
		const order: NewField[] = [
			"check",
			"metric",
			"direction",
			"iterations",
			"trials",
			"gates",
			"scope",
			"autonomy",
			"goal",
		];
		if (matchesKey(data, "escape") || matchesKey(data, "ctrl+c")) {
			this.screen = this.activeView ? "research" : "list";
			this.deps.requestRender();
			return;
		}
		if (matchesKey(data, "ctrl+s")) {
			this.submitStart();
			return;
		}
		if (matchesKey(data, "tab") || matchesKey(data, "down")) {
			this.activeField = order[(order.indexOf(this.activeField) + 1) % order.length] ?? "check";
			this.deps.requestRender();
			return;
		}
		if (matchesKey(data, "shift+tab") || matchesKey(data, "up")) {
			this.activeField = order[(order.indexOf(this.activeField) - 1 + order.length) % order.length] ?? "check";
			this.deps.requestRender();
			return;
		}

		if (this.activeField === "check") {
			if (this.availableChecks.length > 0) {
				if (matchesKey(data, "left")) {
					this.checkIdx = (this.checkIdx - 1 + this.availableChecks.length) % this.availableChecks.length;
					this.pruneObjectiveFromGates();
					this.syncMetricDefault();
				} else if (matchesKey(data, "right") || data === " ") {
					this.checkIdx = (this.checkIdx + 1) % this.availableChecks.length;
					this.pruneObjectiveFromGates();
					this.syncMetricDefault();
				}
				this.deps.requestRender();
			}
			return;
		}
		if (this.activeField === "direction") {
			if (matchesKey(data, "left") || matchesKey(data, "right") || data === " " || matchesKey(data, "enter")) {
				this.direction = this.direction === "min" ? "max" : "min";
				this.deps.requestRender();
			}
			return;
		}
		if (this.activeField === "iterations") {
			if (matchesKey(data, "left") || data === "-") this.maxIterations = Math.max(1, this.maxIterations - 1);
			else if (matchesKey(data, "right") || data === "+" || data === " ") {
				this.maxIterations = Math.min(100, this.maxIterations + 1);
			}
			this.deps.requestRender();
			return;
		}
		if (this.activeField === "trials") {
			if (matchesKey(data, "left") || data === "-") this.trials = Math.max(2, this.trials - 1);
			else if (matchesKey(data, "right") || data === "+" || data === " ") this.trials = Math.min(50, this.trials + 1);
			this.deps.requestRender();
			return;
		}
		if (this.activeField === "gates") {
			const candidates = this.gateCandidates();
			if (candidates.length > 0) {
				if (matchesKey(data, "left")) {
					this.gateCursor = (this.gateCursor - 1 + candidates.length) % candidates.length;
				} else if (matchesKey(data, "right")) {
					this.gateCursor = (this.gateCursor + 1) % candidates.length;
				} else if (data === " " || matchesKey(data, "enter")) {
					const target = candidates[this.gateCursor];
					if (target !== undefined) {
						if (this.selectedGates.has(target)) this.selectedGates.delete(target);
						else this.selectedGates.add(target);
					}
				}
				this.deps.requestRender();
			}
			return;
		}
		if (this.activeField === "autonomy") {
			if (matchesKey(data, "left") || matchesKey(data, "right") || data === " " || matchesKey(data, "enter")) {
				this.autonomy = this.autonomy === "default" ? "yolo" : "default";
				this.deps.requestRender();
			}
			return;
		}
		if (this.activeField === "metric") {
			this.metricTouched = true;
			this.metricInput.handleInput(data);
			this.deps.requestRender();
			return;
		}
		if (this.activeField === "scope") {
			this.scopeInput.handleInput(data);
			this.deps.requestRender();
			return;
		}
		this.goalInput.handleInput(data);
		this.deps.requestRender();
	}

	private submitStart(): void {
		const check = this.availableChecks[this.checkIdx]?.id;
		if (!check) {
			this.statusNote = "Declare at least one check in .pancode/verifiers.yaml first";
			this.deps.requestRender();
			return;
		}
		const metric = this.metricInput.getValue().trim();
		if (metric.length === 0) {
			this.statusNote = "Enter a JSON metric key printed by the objective check";
			this.activeField = "metric";
			this.deps.requestRender();
			return;
		}
		const scope = this.scopeInput
			.getValue()
			.split(/[,\s]+/u)
			.map((s) => s.trim())
			.filter(Boolean);
		const gates = [...this.selectedGates].filter((id) => id !== check);
		const goal = this.goalInput.getValue().trim();
		try {
			this.activeId = null;
			this.activeView = null;
			this.regrade = null;
			this.selectedRow = 0;
			this.detailScroll = 0;
			this.deps.runner.start({
				check,
				metric,
				direction: this.direction,
				maxIterations: this.maxIterations,
				trials: this.trials,
				gates,
				scope,
				autonomy: this.autonomy,
				...(goal.length > 0 ? { goal } : {}),
			});
			this.statusNote = null;
			this.screen = "research";
			this.syncPollTimer();
		} catch (error) {
			this.statusNote = error instanceof Error ? error.message : String(error);
			this.deps.notify("error", `research: ${this.statusNote}`, "research:error");
		}
		this.deps.requestRender();
	}

	private handleResearchInput(data: string): void {
		const key = localKey(data);
		if (this.stopArmed && key !== "x") {
			this.stopArmed = false;
			this.deps.requestRender();
		}
		if (matchesKey(data, "escape") || matchesKey(data, "ctrl+c")) {
			if (this.zoomed) {
				this.zoomed = false;
				this.deps.requestRender();
				return;
			}
			this.deps.onClose();
			return;
		}

		const rows = this.activeView ? researchTimelineRows(this.activeView) : [];

		if (matchesKey(data, "tab") || matchesKey(data, "left") || matchesKey(data, "right")) {
			this.focusPane = this.focusPane === "timeline" ? "detail" : "timeline";
			this.deps.requestRender();
			return;
		}
		if (matchesKey(data, "up") || key === "k") {
			if (this.focusPane === "timeline" && rows.length > 0) {
				this.selectedRow = (this.selectedRow - 1 + rows.length) % rows.length;
				this.detailScroll = 0;
			} else {
				this.detailScroll = Math.max(0, this.detailScroll - 1);
			}
			this.deps.requestRender();
			return;
		}
		if (matchesKey(data, "down") || key === "j") {
			if (this.focusPane === "timeline" && rows.length > 0) {
				this.selectedRow = (this.selectedRow + 1) % rows.length;
				this.detailScroll = 0;
			} else {
				this.detailScroll += 1;
			}
			this.deps.requestRender();
			return;
		}
		if (matchesKey(data, "pageUp")) {
			this.detailScroll = Math.max(0, this.detailScroll - Math.max(4, this.rows - 10));
			this.deps.requestRender();
			return;
		}
		if (matchesKey(data, "pageDown")) {
			this.detailScroll += Math.max(4, this.rows - 10);
			this.deps.requestRender();
			return;
		}
		if (key === "1") {
			this.detailTab = "summary";
			this.detailScroll = 0;
			this.deps.requestRender();
			return;
		}
		if (key === "2") {
			this.detailTab = "samples";
			this.detailScroll = 0;
			this.deps.requestRender();
			return;
		}
		if (key === "3") {
			this.detailTab = "agent";
			this.detailScroll = 0;
			this.deps.requestRender();
			return;
		}
		if (key === "g") {
			this.runRegrade();
			this.deps.requestRender();
			return;
		}
		if (key === "z") {
			this.zoomed = !this.zoomed;
			this.deps.requestRender();
			return;
		}
		if (key === "l") {
			this.refreshData(true);
			this.statusNote = null;
			this.screen = "list";
			this.deps.requestRender();
			return;
		}
		if (key === "n") {
			this.refreshChecks();
			this.syncMetricDefault();
			this.statusNote = null;
			this.screen = "new";
			this.deps.requestRender();
			return;
		}
		if (key === "r") {
			this.refreshData(true);
			this.syncPollTimer();
			this.deps.requestRender();
			return;
		}
		if (key === "R" && this.activeView && !this.isLive()) {
			try {
				this.deps.runner.resume(this.activeView.campaign.id);
				this.statusNote = null;
				this.syncPollTimer();
			} catch (error) {
				this.statusNote = error instanceof Error ? error.message : String(error);
			}
			this.deps.requestRender();
			return;
		}
		if (key === "x" && this.deps.runner.active()?.running) {
			if (!this.stopArmed) {
				this.stopArmed = true;
			} else {
				this.stopArmed = false;
				this.deps.runner.stop();
			}
			this.deps.requestRender();
		}
	}

	render(width: number): string[] {
		const safeW = Math.max(1, Math.floor(width));
		if (this.screen === "list") return this.renderList(safeW);
		if (this.screen === "new") return this.renderNew(safeW);
		return this.renderResearch(safeW);
	}

	private renderList(width: number): string[] {
		const theme = pancodeTheme();
		const lines: string[] = [];
		if (this.statusNote) {
			lines.push(truncateToWidth(theme.fg("warning", this.statusNote), width, GLYPH.ellipsis, true));
			lines.push("");
		}
		const rows = renderResearchListLines(this.campaigns, this.listSelected, width, this.tick);
		const budget = Math.max(1, this.rows - lines.length);
		const [start, end] = centeredWindow(rows.length, this.listSelected, budget);
		lines.push(...rows.slice(start, end));
		return fitRows(lines, width, this.rows);
	}

	private renderNew(width: number): string[] {
		const theme = pancodeTheme();
		const lines: string[] = [];
		if (this.statusNote) {
			lines.push(truncateToWidth(theme.fg("warning", this.statusNote), width, GLYPH.ellipsis, true));
		}
		const row = (field: NewField, label: string, body: string): string => {
			const active = this.activeField === field;
			return truncateToWidth(
				`${selectionMark(active)} ${selectionLabel(active, label.padEnd(13))} ${body}`,
				width,
				GLYPH.ellipsis,
				true,
			);
		};
		const currentCheck = this.availableChecks[this.checkIdx];
		const checkVal = currentCheck
			? `${currentCheck.id} ${theme.fg("annotation", `(${currentCheck.kind}, ${this.checkIdx + 1}/${this.availableChecks.length}, ${GLYPH.leftRight})`)}`
			: theme.fg("warning", this.checksError ?? "no checks in .pancode/verifiers.yaml");
		const candidates = this.gateCandidates();
		const gatesVal =
			candidates.length === 0
				? theme.fg("annotation", "(no other declared checks)")
				: `${candidates
						.map((id, idx) => {
							const on = this.selectedGates.has(id);
							const pill = `${on ? "[x]" : "[ ]"} ${id}`;
							if (this.activeField === "gates" && idx === this.gateCursor) {
								return theme.style("selectedOption", pill, { bold: true, bg: "selectionBackground" });
							}
							return on ? theme.fg("success", pill) : theme.fg("annotation", pill);
						})
						.join("  ")} ${theme.fg("annotation", `(${GLYPH.leftRight} pick, Space toggle)`)}`;
		const renderTextField = (field: "metric" | "scope" | "goal", input: Input, placeholder: string): string => {
			input.focused = this.activeField === field;
			if (this.activeField === field) {
				return input.render(Math.max(1, width - 18))[0] ?? "";
			}
			const val = input.getValue();
			return val.length > 0 ? val : theme.fg("annotation", placeholder);
		};

		lines.push(theme.style("accent", "Configure Hill-Climb Campaign", { bold: true }));
		lines.push(rule(theme, width));
		const fieldOrder: NewField[] = [
			"check",
			"metric",
			"direction",
			"iterations",
			"trials",
			"gates",
			"scope",
			"autonomy",
			"goal",
		];
		const fieldRows = [
			row("check", "Check", checkVal),
			row("metric", "Metric key", renderTextField("metric", this.metricInput, "(JSON key printed by check, e.g. score)")),
			row("direction", "Direction", `${this.direction} ${theme.fg("annotation", "(Space toggles min/max)")}`),
			row("iterations", "Iterations", `${this.maxIterations} ${theme.fg("annotation", "(- / +)")}`),
			row("trials", "Trials", `${this.trials} interleaved pairs ${theme.fg("annotation", "(- / +)")}`),
			row("gates", "Gates", gatesVal),
			row("scope", "Scope globs", renderTextField("scope", this.scopeInput, "(all unprotected; space/comma globs)")),
			row("autonomy", "Autonomy", `${this.autonomy} ${theme.fg("annotation", "(contained yolo)")}`),
			row("goal", "Goal", renderTextField("goal", this.goalInput, "(optional agent objective)")),
		];
		const remaining = Math.max(0, this.rows - lines.length);
		if (fieldRows.length + 2 <= remaining) {
			lines.push(...fieldRows);
			lines.push("");
			lines.push(
				truncateToWidth(
					theme.fg(
						"annotation",
						"Press Ctrl+S to launch via `pancode research start`; kept commits land on pancode/research/<id>.",
					),
					width,
					GLYPH.ellipsis,
					true,
				),
			);
		} else if (remaining > 0) {
			const activeIdx = Math.max(0, fieldOrder.indexOf(this.activeField));
			const [start, end] = centeredWindow(fieldRows.length, activeIdx, remaining);
			lines.push(...fieldRows.slice(start, end));
		}
		return fitRows(lines, width, this.rows);
	}

	private renderResearch(width: number): string[] {
		const theme = pancodeTheme();
		const proc = this.deps.runner.active();
		const view = this.activeView;
		if (!view) {
			const lines: string[] = [];
			if (proc) {
				const tone = proc.error ? "error" : "accent";
				lines.push(theme.style(tone, `Research (${proc.step})`, { bold: true }));
				if (proc.error) {
					lines.push(truncateToWidth(theme.fg("error", proc.error), width, GLYPH.ellipsis, true));
				}
				lines.push(rule(theme, width));
				for (const line of proc.tail.slice(-Math.max(1, this.rows - lines.length))) {
					lines.push(truncateToWidth(line, width, GLYPH.ellipsis, true));
				}
			} else {
				if (this.statusNote) {
					lines.push(truncateToWidth(theme.fg("warning", this.statusNote), width, GLYPH.ellipsis, true));
					lines.push("");
				}
				lines.push(theme.fg("annotation", "No research campaign loaded."));
				lines.push(theme.fg("annotation", "Press n to start a hill-climb campaign or l to list campaigns."));
			}
			return fitRows(lines, width, this.rows);
		}

		const liveStep = proc?.running ? proc.step : null;
		const lines: string[] = [...renderResearchHeader(view, width, liveStep, this.regrade, this.tick)];
		if (this.statusNote) {
			lines.push(truncateToWidth(theme.fg("warning", this.statusNote), width, GLYPH.ellipsis, true));
		}
		lines.push(rule(theme, width));

		const rows = researchTimelineRows(view);
		const currentRow = rows[this.selectedRow] ?? null;

		// Hill-climb trajectory plot header (sized against remaining rows so panes never starve)
		const remainingBeforeChart = Math.max(0, this.rows - lines.length);
		const chartRows = remainingBeforeChart >= 20 ? 6 : remainingBeforeChart >= 14 ? 4 : 0;
		if (chartRows > 0) {
			lines.push(
				...renderHillClimbChart({
					view,
					selectedStep: currentRow?.step ?? null,
					width,
					plotRows: chartRows,
				}),
			);
			lines.push(rule(theme, width));
		}

		const bodyH = Math.max(1, this.rows - lines.length);
		const samplesPath = currentRow?.kind === "aa" ? (view.aa?.samples ?? null) : (currentRow?.iteration?.samples ?? null);
		const samples = samplesPath ? readResearchSamples(this.deps.runner.dataDir, view.campaign.id, samplesPath) : null;
		const layout = researchSplitLayout(width, this.zoomed);

		if (layout.mode === "split") {
			const left = renderResearchTimelinePane({
				view,
				rows,
				selectedIndex: this.selectedRow,
				focused: this.focusPane === "timeline",
				width: layout.leftWidth,
				height: bodyH,
				tick: this.tick,
			});
			const right = renderResearchDetailPane({
				view,
				row: currentRow,
				samples,
				regrade: this.regrade,
				tab: this.detailTab,
				scrollOffset: this.detailScroll,
				focused: this.focusPane === "detail",
				width: layout.rightWidth,
				height: bodyH,
				...(proc ? { runnerStep: proc.step, runnerTail: proc.tail } : {}),
			});
			this.detailScroll = Math.min(this.detailScroll, right.maxScroll);
			lines.push(...zipResearchColumns(left, right.lines, layout.leftWidth, layout.rightWidth));
		} else {
			const showSwitcher = bodyH >= 4;
			const paneH = showSwitcher ? bodyH - 1 : bodyH;
			if (showSwitcher) {
				const tab = (active: boolean, label: string): string =>
					active
						? theme.style("selectedOption", `[${label}]`, { bold: true, bg: "selectionBackground" })
						: theme.fg("annotation", label);
				const modeTag = this.zoomed ? "zoomed, z unzooms" : "narrow, Tab switches";
				lines.push(
					truncateToWidth(
						`${tab(this.focusPane === "timeline", "Timeline")}  ${tab(this.focusPane === "detail", "Detail")}  ${theme.fg("annotation", `(${modeTag})`)}`,
						width,
						GLYPH.ellipsis,
						true,
					),
				);
			}
			if (this.focusPane === "timeline") {
				lines.push(
					...renderResearchTimelinePane({
						view,
						rows,
						selectedIndex: this.selectedRow,
						focused: true,
						width: layout.width,
						height: paneH,
						tick: this.tick,
					}),
				);
			} else {
				const detail = renderResearchDetailPane({
					view,
					row: currentRow,
					samples,
					regrade: this.regrade,
					tab: this.detailTab,
					scrollOffset: this.detailScroll,
					focused: true,
					width: layout.width,
					height: paneH,
					...(proc ? { runnerStep: proc.step, runnerTail: proc.tail } : {}),
				});
				this.detailScroll = Math.min(this.detailScroll, detail.maxScroll);
				lines.push(...detail.lines);
			}
		}

		return fitRows(lines, width, this.rows);
	}
}

export function openResearchOverlay(
	tui: TUI,
	deps: Omit<ResearchOverlayDeps, "requestRender"> & { width: number },
): OverlayHandle {
	const view = new ResearchOverlayView({
		...deps,
		requestRender: () => tui.requestRender(),
	});
	const handle = showPancodeOverlayFrame(tui, view, {
		markerId: "research",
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
