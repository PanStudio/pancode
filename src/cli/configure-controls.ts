// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { readSettings, updateSavedSettingsDocument } from "../core/config.js";
import { DEFAULT_SETTINGS } from "../core/defaults.js";
import { getAtPath } from "../core/session-routing.js";
import {
	applyControlValue,
	controlInstructions,
	formatControlValue,
	hasRedactedControlCredentials,
	type SettingControl,
} from "../core/settings-controls.js";
import { SettingsValidationError } from "../core/settings-issues.js";
import { validateSettings } from "../core/settings-validate.js";
import { diffSettings } from "../domains/config/classify.js";
import { settingsRuntimeFacts } from "../domains/providers/settings-facts.js";
import type { ConfigurePrompts } from "./configure-prompts.js";
import { createInstallPresenter } from "./install-presenter.js";

function editText(control: SettingControl, value: unknown): string {
	if (value === null || value === undefined) return "";
	if (hasRedactedControlCredentials(control.path, value)) return "";
	return control.kind === "list"
		? (value as string[]).join(", ")
		: control.kind === "json"
			? JSON.stringify(value)
			: String(value);
}

/** Patch under the settings lock; route changes also clear their previous model override. */
export function saveControl(path: string, input: string): void {
	updateSavedSettingsDocument((saved) => {
		const before = validateSettings(saved).settings;
		const preview = structuredClone(before);
		applyControlValue(preview, path, input, settingsRuntimeFacts());
		const diff = diffSettings(before, preview);
		// Keep the explicit value even if it equals the resolved default, especially null inheritance.
		const paths = new Set([path, ...diff.hotReload, ...diff.nextTurn, ...diff.restartRequired]);
		// A whole-collection edit already contains its changed leaves.
		for (const changed of paths) {
			if (changed !== path && changed.startsWith(`${path}.`)) continue;
			let cursor = saved as Record<string, unknown>;
			const keys = changed.split(".");
			for (const key of keys.slice(0, -1)) {
				if (!cursor[key] || typeof cursor[key] !== "object") cursor[key] = {};
				cursor = cursor[key] as Record<string, unknown>;
			}
			const leaf = keys.at(-1) as string;
			const value = getAtPath(preview, changed);
			if (value === undefined) delete cursor[leaf];
			else cursor[leaf] = value;
		}
		const validation = validateSettings(saved);
		if (validation.issues.length) throw new SettingsValidationError(validation.issues);
		return saved;
	});
}

export { orderedAreaControls } from "../core/settings-controls.js";

const CLEAR_INSTRUCTION = "Clear the field to use the automatic/default behavior.";

/** Open one fully explained, validated global setting edit. Returns a warning string when a post-save notice applies. */
export async function editSettingControl(
	prompts: ConfigurePrompts,
	control: SettingControl,
): Promise<boolean | string> {
	prompts.clearScreen();
	const presenter = createInstallPresenter({ stream: prompts.output });
	presenter.header(control.label, "configure");
	const current = getAtPath(readSettings(), control.path);
	const redactedCredentials = hasRedactedControlCredentials(control.path, current);
	for (const line of controlInstructions(control).split("\n")) {
		// A credentialed value prefills empty so the secret is never shown, so empty keeps it and `none` clears it.
		if (redactedCredentials && line === CLEAR_INSTRUCTION) continue;
		presenter.note(line);
	}
	presenter.fields([
		["Setting", control.path],
		["Current", formatControlValue(current, control.path)],
		["Shipped default", formatControlValue(getAtPath(DEFAULT_SETTINGS, control.path), control.path)],
		["Save scope", "Global default; current sessions follow their reload rules"],
	]);
	if (control.readOnly) {
		await prompts.text("Press Enter to return");
		return false;
	}
	const values = control.choices ?? (control.kind === "boolean" ? ["true", "false"] : undefined);
	const promptLabel = redactedCredentials
		? "New value (leave empty to keep current value, or enter none to clear)"
		: "New value";
	const rawValue = values
		? await prompts.choose("New value", values, String(current))
		: await prompts.text(promptLabel, prompts.interactive ? editText(control, current) : "");
	if (redactedCredentials && rawValue.trim() === "") return false;
	const value = redactedCredentials && rawValue === "none" ? "" : rawValue;
	const proposed = readSettings();
	applyControlValue(proposed, control.path, value, settingsRuntimeFacts());
	if ((await prompts.choose(`Save ${control.label} globally?`, ["Save", "Cancel"], "Save")) !== "Save") return false;
	saveControl(control.path, value);
	const { syncWindowSettings, windowSyncKey } = await import("../lib/panterm/window-launch.js");
	const syncKey = windowSyncKey(control.path);
	if (syncKey !== null) {
		const notice = await syncWindowSettings(syncKey);
		if (notice !== null) return notice;
	}
	return true;
}
