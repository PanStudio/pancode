// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import type { DiagnosticLevel } from "./diagnostics.js";
import type { LayeredSettings, SettingsLayerIssue } from "./settings-layers.js";

export function formatSettingsLayerIssue(layered: Pick<LayeredSettings, "layers">, issue: SettingsLayerIssue): string {
	const file = layered.layers.find((layer) => layer.origin === issue.origin)?.path ?? issue.origin;
	const detail = issue.message.startsWith(`${file}: `) ? issue.message.slice(file.length + 2) : issue.message;
	// Y7: YAML excerpts span several lines and would overwrite a running TUI.
	const firstLine = detail.split(/\r?\n/, 1)[0] ?? detail;
	const location = / at line (\d+), column (\d+):?$/.exec(firstLine);
	const message = location ? firstLine.slice(0, location.index) : firstLine;
	const key = issue.path === "(root)" || issue.path === file ? "" : `${issue.path}: `;
	const suffix = location ? `:${location[1]}:${location[2]}` : issue.line !== undefined ? `:${issue.line}` : "";
	return `${file}${suffix}: ${key}${message}`;
}

/** What the approved project files hold that PanCode cannot use, and every entry a layer set that was skipped. */
export function skippedLayerIssues(layered: Pick<LayeredSettings, "issues">): SettingsLayerIssue[] {
	// Y7: trust notices already explain why unapproved project bytes stay inert.
	const ignoredOrigins = new Set(
		layered.issues
			.filter((issue) => issue.message.includes("project settings ignored. Review with pancode config trust settings."))
			.map((issue) => issue.origin),
	);
	return layered.issues.filter(
		(issue) =>
			!ignoredOrigins.has(issue.origin) &&
			(issue.origin === "project" || issue.origin === "project.local" || issue.notice === true),
	);
}

export function formatSettingsLayerWarning(layered: LayeredSettings): string | null {
	const issues = skippedLayerIssues(layered);
	return issues.length === 0
		? null
		: `[pancode:config] ${issues.map((issue) => formatSettingsLayerIssue(layered, issue)).join("; ")}; continuing with valid settings`;
}

export interface SettingsLayerLine {
	level: DiagnosticLevel;
	text: string;
}

/** The faults in one line and the notices in another, so a notice neither hides a fault nor passes for one. */
export function settingsLayerLines(layered: LayeredSettings): SettingsLayerLine[] {
	const skipped = skippedLayerIssues(layered);
	return (["warning", "info"] as const).flatMap((level) => {
		const issues = skipped.filter((issue) => (issue.notice === true) === (level === "info"));
		const text = formatSettingsLayerWarning({ ...layered, issues });
		return text === null ? [] : [{ level, text }];
	});
}
