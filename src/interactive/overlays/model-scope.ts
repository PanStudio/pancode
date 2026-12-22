// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
/**
 * "Use <model> for": the one card a model pick ends on. It ticks the jobs the model is for, says where the choice
 * lands, and writes all of them on Enter. `/routes` opens it with the job it came from ticked, `/model` with Main chat.
 */

import type { ThinkingLevel } from "../../core/defaults.js";
import { JOB_LEVELS, type JobLevel, type JobRow, type ModelFit } from "../../core/route-jobs.js";
import type { Component, OverlayHandle, TUI } from "../../engine/tui.js";
import { getKeybindings, matchesKey, truncateToWidth, visibleWidth, wrapTextWithAnsi } from "../../engine/tui.js";
import { localKey } from "../keyboard-owner.js";
import { fitHintEntries, pancodeError, showPancodeOverlayFrame, windowRows } from "../overlay-frame.js";
import type { PancodeTheme } from "../theme/index.js";
import { GLYPH, padAnsi, pancodeTheme } from "../theme/index.js";

/** A model a pick settled on. `thinkingLevel` is set only when the operator named one. */
export interface ModelPick {
	connection: string;
	model: string;
	thinkingLevel?: ThinkingLevel;
}

/** The pick as the operator typed it. */
export function formatModelPick(ref: ModelPick): string {
	const thinking = ref.thinkingLevel ? ` with thinking ${ref.thinkingLevel}` : "";
	return `${ref.connection} ${GLYPH.sep} ${ref.model}${thinking}`;
}

/** "Applies to: This session | This folder | Everywhere", with the chosen level marked; Tab moves it. */
export function appliesToLine(theme: PancodeTheme, level: JobLevel, width: number): string {
	const levels = JOB_LEVELS.map(({ scope, label }) =>
		scope === level ? theme.style("selectedOption", `[${label}]`, { bold: true }) : theme.fg("annotation", label),
	).join(theme.fg("border", " | "));
	return truncateToWidth(`${theme.fg("body", "Applies to:")} ${levels}`, width, GLYPH.ellipsis);
}

export function nextJobLevel(level: JobLevel): JobLevel {
	const index = JOB_LEVELS.findIndex(({ scope }) => scope === level);
	return JOB_LEVELS[(index + 1) % JOB_LEVELS.length]?.scope ?? "session";
}

export interface OpenJobCardDeps {
	ref: ModelPick;
	/** Every job and group, and the opened member first when the pick was for one. */
	jobs: ReadonlyArray<JobRow>;
	ticked: string;
	level: JobLevel;
	onLevel: (level: JobLevel) => void;
	/** Whether the model can do each job, by job id. */
	fits: ReadonlyMap<string, ModelFit>;
	/** Facts true of these ticks at this level: pins replaced, the wait to load, what the switch costs. */
	facts: (jobs: ReadonlyArray<JobRow>, level: JobLevel) => string[];
	/** Writes all of them. A string is why nothing was written. */
	onApply: (jobs: ReadonlyArray<JobRow>, level: JobLevel) => string | null;
	onBack: () => void;
}

class JobCardView implements Component {
	private index: number;
	private level: JobLevel;
	private readonly ticks: Set<string>;
	private error: string | null = null;
	private bodyRows = 16;

	constructor(private readonly deps: OpenJobCardDeps) {
		this.level = deps.level;
		this.ticks = new Set([deps.ticked]);
		this.index = Math.max(
			0,
			deps.jobs.findIndex((job) => job.id === deps.ticked),
		);
	}

	setBodyRows(rows: number): void {
		this.bodyRows = Math.max(4, rows);
	}

	invalidate(): void {}

	private fit(job: JobRow): ModelFit | undefined {
		return this.deps.fits.get(job.id);
	}

	private chosen(): JobRow[] {
		return this.deps.jobs.filter((job) => this.ticks.has(job.id));
	}

	render(width: number): string[] {
		const theme = pancodeTheme();
		const room = Math.max(20, width);
		const focused = this.deps.jobs[this.index];
		const refusal = focused ? this.fit(focused)?.refusal : null;
		const notes = [
			...(refusal ? wrapTextWithAnsi(theme.fg("warning", `Not for ${focused?.label}: ${refusal}`), room) : []),
			...this.deps
				.facts(this.chosen(), this.level)
				.flatMap((fact) => wrapTextWithAnsi(theme.fg("annotation", fact), room)),
			...(this.error ? wrapTextWithAnsi(pancodeError(this.error), room) : []),
		];
		const visible = Math.max(3, this.bodyRows - 2 - notes.length);
		const win = windowRows(this.deps.jobs, this.index - Math.floor(visible / 2), visible);
		const labelWidth = Math.max(...this.deps.jobs.map((job) => visibleWidth(job.label))) + 7;
		return [
			appliesToLine(theme, this.level, room),
			...win.window.map((job, offset) => {
				const selected = win.start + offset === this.index;
				const fit = this.fit(job);
				const able = !fit?.refusal;
				const box = this.ticks.has(job.id) ? theme.fg("success", "[x]") : theme.fg("annotation", able ? "[ ]" : " - ");
				const name = selected
					? theme.style("accent", job.label, { bold: true })
					: theme.fg(able ? "body" : "annotation", job.label);
				const cursor = selected ? theme.fg("accent", `${GLYPH.cursor} `) : "  ";
				const now = theme.fg("annotation", able ? `now ${job.row.targetText}` : fit.reason);
				return truncateToWidth(`${padAnsi(`${cursor}${box} ${name}`, labelWidth)} ${now}`, room, GLYPH.ellipsis);
			}),
			...(notes.length > 0 ? ["", ...notes] : []),
		];
	}

	handleInput(raw: string): void {
		const data = localKey(raw);
		const kb = getKeybindings();
		const job = this.deps.jobs[this.index];
		if (matchesKey(data, "escape") || kb.matches(data, "tui.select.cancel")) {
			this.deps.onBack();
			return;
		}
		this.error = null;
		if (kb.matches(data, "tui.select.up") || data === "k") this.index = Math.max(0, this.index - 1);
		else if (kb.matches(data, "tui.select.down") || data === "j")
			this.index = Math.min(this.deps.jobs.length - 1, this.index + 1);
		else if (data === "\t") {
			this.level = nextJobLevel(this.level);
			this.deps.onLevel(this.level);
		} else if (data === " " && job) {
			if (this.ticks.has(job.id)) this.ticks.delete(job.id);
			else if (!this.fit(job)?.refusal) this.ticks.add(job.id);
		} else if (kb.matches(data, "tui.select.confirm") || matchesKey(data, "enter") || data === "\n") {
			const jobs = this.chosen();
			this.error = jobs.length === 0 ? "Tick at least one job with Space." : this.deps.onApply(jobs, this.level);
		}
	}
}

export function openJobCard(tui: TUI, deps: OpenJobCardDeps): OverlayHandle {
	const thinking = deps.ref.thinkingLevel ? ` with thinking ${deps.ref.thinkingLevel}` : "";
	return showPancodeOverlayFrame(tui, new JobCardView(deps), {
		markerId: "job-card",
		size: "half",
		// A narrow rail keeps the model being applied and gives up the connection's name first.
		title: (context?: { room: number }) => {
			const candidates = [
				`Use ${formatModelPick(deps.ref)} for`,
				`Use ${deps.ref.model}${thinking} for`,
				`Use ${deps.ref.model} for`,
			];
			const room = context === undefined ? Number.POSITIVE_INFINITY : context.room - 4;
			return candidates.find((candidate) => visibleWidth(candidate) <= room) ?? deps.ref.model;
		},
		footerHint: (innerWidth: number) =>
			fitHintEntries(
				[
					{ key: "Enter", verb: "use for these", short: "use", critical: true },
					{ key: "Space", verb: "tick" },
					{ key: "Tab", verb: "applies to" },
					{ key: "Esc", verb: "back to models", short: "back", critical: true },
				],
				innerWidth - 3,
			),
	});
}
