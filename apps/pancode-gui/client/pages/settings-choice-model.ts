// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
// Choice-list and open-value wording for the settings page. Kept apart from settings-control-model.ts, which the
// session route's budget banner imports, so value-formatting tables stay in the Settings route bundle.

import { settingValueMeaning, settingValueWords } from "../../../../src/core/views/setting-value-words.js";
import type { SettingControl } from "../../contracts/settings-controls.js";
import { emptyMeaning, numberDraftIssue } from "./settings-control-model.js";

/** True when a control opens as a preset list with an escape to type a custom value. */
export function isOpenControl(control: SettingControl, structured: boolean): boolean {
	return control.access === "writable" && control.kind !== "boolean" && !control.choices && !structured;
}

function valueWords(control: SettingControl, value: string): string {
	const words = settingValueWords(control.path, value, control);
	return words || emptyMeaning(control);
}

function formatOptionLabel(control: SettingControl, value: string, isSaved: boolean, isCustom: boolean): string {
	const words = valueWords(control, value);
	const meaning = selectedValueMeaning(control, value);
	const head = isCustom ? `${words} (your value)` : words;
	const body = meaning ? `${head} · ${meaning}` : head;
	return isSaved ? `✓ ${body}` : body;
}

/** Label for an unsaved typed draft that is not among the preset options. */
export function customDraftOption(control: SettingControl, value: string): { value: string; label: string } {
	const words = valueWords(control, value);
	const meaning = value === "" ? undefined : selectedValueMeaning(control, value);
	const head = value === "" ? words : `${words} (your value)`;
	return { value, label: meaning ? `${head} · ${meaning}` : head };
}

/** Plain-English meaning for a valid selected or typed value, expanding any `"*"` template. */
export function selectedValueMeaning(control: SettingControl, value: string): string | undefined {
	if (numberDraftIssue(control, value) !== null) return undefined;
	return settingValueMeaning(control.path, value, control.valueHelp, control);
}

/** Plain-English display text for a read-only setting value. */
export function readOnlyValueText(control: SettingControl): string {
	return control.value ? valueWords(control, control.value) : emptyMeaning(control);
}

/**
 * The options of a select for closed choices, booleans, and open controls; null for structured JSON controls.
 * Presets and choices are deduplicated in order, optional or list controls lead with their empty choice,
 * the saved value is marked, and a saved value outside the known set stays selectable as the person's own.
 */
export function selectOptions(control: SettingControl): Array<{ value: string; label: string }> | null {
	if (control.kind === "boolean")
		return [
			{ value: "true", label: "On" },
			{ value: "false", label: "Off" },
		];
	if (control.kind === "json") return null;
	if (control.choices) {
		const ordered: string[] = [];
		const seen = new Set<string>();
		const push = (value: string) => {
			if (seen.has(value)) return;
			seen.add(value);
			ordered.push(value);
		};
		if (control.optional) push("");
		for (const value of control.choices) push(value);
		const options = ordered.map((value) => ({
			value,
			label: formatOptionLabel(control, value, value === control.value, false),
		}));
		// A saved value outside the known set stays selectable, so opening the page never rewrites it.
		if (control.value !== "" && !seen.has(control.value))
			options.push({ value: control.value, label: formatOptionLabel(control, control.value, true, true) });
		else if (control.value === "" && !seen.has(""))
			options.unshift({ value: "", label: formatOptionLabel(control, "", true, false) });
		return options;
	}
	const baseValues = control.suggestions ?? [];
	const ordered: string[] = [];
	const seen = new Set<string>();
	const push = (value: string) => {
		if (seen.has(value)) return;
		seen.add(value);
		ordered.push(value);
	};
	if (control.optional || control.kind === "list" || baseValues.includes("")) push("");
	for (const value of baseValues) {
		if (value !== "") push(value);
	}
	const options = ordered.map((value) => ({
		value,
		label: formatOptionLabel(control, value, value === control.value, false),
	}));
	if (!seen.has(control.value)) {
		const entry = {
			value: control.value,
			label: formatOptionLabel(control, control.value, true, control.value !== ""),
		};
		if (control.value === "") options.unshift(entry);
		else options.push(entry);
	}
	return options;
}

export interface OpenChoiceInputProps {
	readonly type: "number" | "text";
	readonly step?: number | "any";
	readonly min?: number;
	readonly max?: number;
	readonly inputMode: "numeric" | "decimal" | "text";
	readonly placeholder: string;
}

/** Input attributes for an open control when the operator chooses to enter their own value. */
export function openChoiceInputProps(control: SettingControl): OpenChoiceInputProps {
	if (control.kind === "number")
		return {
			type: "number",
			step: control.integer ? 1 : "any",
			...(control.minimum !== undefined ? { min: control.minimum } : {}),
			...(control.maximum !== undefined ? { max: control.maximum } : {}),
			inputMode: control.integer ? "numeric" : "decimal",
			placeholder: valueWords(control, ""),
		};
	return {
		type: "text",
		inputMode: control.path === "fleet.concurrency" ? "numeric" : "text",
		placeholder:
			control.path === "fleet.concurrency"
				? "4"
				: control.path === "fleet.worktrees.root"
					? "/absolute/path/to/worktrees"
					: valueWords(control, ""),
	};
}
