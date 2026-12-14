// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { existsSync, readFileSync } from "node:fs";
import { parse } from "yaml";
import { settingsPath, withSettingsLock } from "../core/config.js";
import { SETTINGS_FILE_MODE, SETTINGS_SCAFFOLD_YAML } from "../core/defaults.js";
import { editTextExternally, resolveExternalEditor } from "../core/external-editor.js";
import { plainHttpWarning } from "../core/plaintext-transport-warning.js";
import { safeResourceWrite } from "../core/safe-resource-write.js";
import { SettingsValidationError } from "../core/settings-issues.js";
import { validateSettings } from "../core/settings-validate.js";
import type { ConfigurePrompts } from "./configure-prompts.js";
import { releaseRawMode } from "./select.js";

/** Edit a draft, validate it, then replace the file only if it has not changed meanwhile. */
export async function editSettings(prompts: ConfigurePrompts): Promise<boolean> {
	const file = settingsPath();
	const original = existsSync(file) ? readFileSync(file, "utf8") : null;
	let draft = original ?? SETTINGS_SCAFFOLD_YAML;
	const editor = resolveExternalEditor();
	for (;;) {
		// The editor reads this terminal in its own mode, not the raw mode a Windows prompt held (#53).
		releaseRawMode();
		const result = editTextExternally(draft, editor, ".yaml");
		if (!result.ok || result.text === undefined) throw new Error(result.error ?? "Editor did not return a draft");
		draft = `${result.text}\n`;
		if (draft === original) {
			prompts.output.write("Settings unchanged.\n");
			return false;
		}
		let validated: ReturnType<typeof validateSettings>;
		try {
			validated = validateSettings(parse(draft));
			if (validated.issues.length) throw new SettingsValidationError(validated.issues);
		} catch (error) {
			prompts.output.write(`${error instanceof Error ? error.message : String(error)}\n`);
			if (
				(await prompts.choose("Invalid draft", ["Return to editor", "Discard draft"], "Return to editor")) ===
				"Return to editor"
			)
				continue;
			return false;
		}
		const previousUrls = new Map<string, string | undefined>();
		if (original !== null) {
			try {
				for (const connection of validateSettings(parse(original)).settings.connections) {
					previousUrls.set(connection.id, connection.url);
				}
			} catch {
				// An unreadable original file has no baseline URLs; warn on every plaintext connection in the draft.
			}
		}
		for (const connection of validated.settings.connections) {
			if (previousUrls.has(connection.id) && previousUrls.get(connection.id) === connection.url) continue;
			const warning = plainHttpWarning(connection.url, connection.id);
			if (warning) prompts.output.write(`warning: ${warning}\n`);
		}
		const choice = await prompts.choose(
			"Save validated settings?",
			["Save", "Return to editor", "Discard draft"],
			"Save",
		);
		if (choice === "Return to editor") continue;
		if (choice !== "Save") return false;
		withSettingsLock(() => {
			const current = existsSync(file) ? readFileSync(file, "utf8") : null;
			if (current !== original)
				throw new Error("Settings changed while the editor was open. Reopen the editor to keep those changes.");
			safeResourceWrite(file, draft, { encoding: "utf8", mode: SETTINGS_FILE_MODE, backup: original !== null });
		});
		prompts.output.write(`Settings saved to ${file}${original === null ? "" : `; previous file: ${file}.bak`}\n`);
		return true;
	}
}
