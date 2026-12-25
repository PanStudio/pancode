// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { existsSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { parse } from "yaml";
import { readSettings, settingsPath, withSettingsLock } from "../core/config.js";
import { DEFAULT_SETTINGS, SETTINGS_FILE_MODE, SETTINGS_SCAFFOLD_YAML } from "../core/defaults.js";
import { editTextExternally, resolveExternalEditor } from "../core/external-editor.js";
import { makeDirectorySync } from "../core/make-directory.js";
import { plainHttpWarning } from "../core/plaintext-transport-warning.js";
import { pancodeProjectRoot } from "../core/project-root.js";
import { safeResourceWrite } from "../core/safe-resource-write.js";
import { writeUserSettings } from "../core/settings-file-write.js";
import { assertProjectSettingsLimits } from "../core/settings-layers.js";
import { validateSettings } from "../core/settings-validate.js";
import { isRecord } from "../core/type-guards.js";
import type { NotificationLevel } from "../core/views/notice-words.js";
import { captureProjectSurface, recordProjectSurfaceTrust } from "../core/workspace-trust.js";
import { diffSettings } from "../domains/config/classify.js";

type SettingsFileScope = "user" | "project";

interface SettingsFileEditDeps {
	cwd: string;
	/** Hands the terminal to the editor and takes it back. */
	suspendTerminal: <T>(run: () => T) => T;
	notice: (level: NotificationLevel, text: string) => void;
	resolveEditor?: () => string | null;
	editExternally?: typeof editTextExternally;
}

function settingsFileFor(scope: SettingsFileScope, cwd: string): string {
	if (scope === "user") return settingsPath();
	return join(pancodeProjectRoot(cwd, "settings.yaml", "settings.local.yaml"), ".pancode", "settings.yaml");
}

/** Records merge and everything else replaces, the way a project layer sits over the defaults. */
function overlay(base: unknown, top: unknown): unknown {
	if (!isRecord(base) || !isRecord(top)) return top === undefined ? base : top;
	const out: Record<string, unknown> = { ...base };
	for (const [key, value] of Object.entries(top)) out[key] = overlay(base[key], value);
	return out;
}

type Checked =
	| { ok: true; raw: Record<string, unknown>; settings: ReturnType<typeof validateSettings>["settings"] }
	| { ok: false; problem: string };

function check(scope: SettingsFileScope, text: string | null): Checked {
	let raw: unknown;
	try {
		raw = text === null ? undefined : parse(text);
	} catch (error) {
		return { ok: false, problem: error instanceof Error ? (error.message.split("\n")[0] ?? "") : String(error) };
	}
	if (raw == null) raw = scope === "user" ? structuredClone(DEFAULT_SETTINGS) : {};
	if (!isRecord(raw)) return { ok: false, problem: "the file must be a YAML mapping of settings" };
	const candidate = scope === "user" ? raw : overlay(structuredClone(DEFAULT_SETTINGS), raw);
	const validated = validateSettings(candidate);
	const first = validated.issues[0];
	if (first) return { ok: false, problem: `${first.path ? `${first.path}: ` : ""}${first.message}` };
	return { ok: true, raw, settings: validated.settings };
}

/**
 * Open a settings file in the operator's editor, check the draft on return,
 * and write it only when it validates. The config watcher applies what can
 * apply live; the notice says which changes wait for a restart.
 */
export function editSettingsFile(scope: SettingsFileScope, deps: SettingsFileEditDeps): void {
	const file = settingsFileFor(scope, deps.cwd);
	const editor = (deps.resolveEditor ?? resolveExternalEditor)();
	if (!editor) {
		deps.notice("info", `No editor is set (VISUAL or EDITOR). The settings file is ${file}`);
		return;
	}
	// Project settings load only while their trust digest matches. An edit to an
	// untrusted file would never apply, and an edit to a trusted one must carry
	// the trust forward or the whole project layer drops out on the next read.
	const trustBefore = scope === "project" ? captureProjectSurface(deps.cwd, "settings") : null;
	// A project with neither settings file has nothing to review; the re-pin after the save trusts what the operator wrote.
	const bothAbsent = trustBefore?.files.every((file) => file.text === null && file.error === undefined) === true;
	if (trustBefore && trustBefore.verdict !== "trusted" && !bothAbsent) {
		deps.notice(
			"warning",
			`Project settings are ${trustBefore.verdict} here, so an edit would not apply. Review them with pancode config trust settings first.`,
		);
		return;
	}
	const original = existsSync(file) ? readFileSync(file, "utf8") : null;
	const draft = original ?? (scope === "user" ? SETTINGS_SCAFFOLD_YAML : "");
	const result = deps.suspendTerminal(() => (deps.editExternally ?? editTextExternally)(draft, editor, ".yaml"));
	if (!result.ok || result.text === undefined) {
		deps.notice("error", `Settings file not changed: ${result.error ?? "the editor returned nothing"}`);
		return;
	}
	const next = `${result.text}\n`;
	if (next === original || (original === null && result.text === draft.replace(/\n$/, ""))) {
		deps.notice("info", `Settings file unchanged: ${file}`);
		return;
	}
	const checked = check(scope, next);
	if (!checked.ok) {
		deps.notice("error", `Settings file not saved, settings stay as they were: ${checked.problem}`);
		return;
	}
	const before = check(scope, original);
	let unpinned = false;
	try {
		withSettingsLock(() => {
			const current = existsSync(file) ? readFileSync(file, "utf8") : null;
			if (current !== original) throw new Error("the file changed while the editor was open; edit it again");
			if (trustBefore && captureProjectSurface(deps.cwd, "settings").contentHash !== trustBefore.contentHash) {
				throw new Error("project settings changed while the editor was open; edit it again");
			}
			if (scope === "project")
				assertProjectSettingsLimits(checked.raw, "project", { ...readSettings() } as Record<string, unknown>);
			makeDirectorySync(dirname(file));
			if (scope === "user") writeUserSettings(file, next, { backup: original !== null });
			else safeResourceWrite(file, next, { encoding: "utf8", mode: SETTINGS_FILE_MODE, backup: original !== null });
			if (trustBefore) {
				const after = captureProjectSurface(deps.cwd, "settings");
				if (!after.contentHash) throw new Error("project settings could not be read back after saving");
				// Re-pin only the bytes this edit wrote, beside an untouched other file.
				const written = after.files.findIndex((entry) => resolve(entry.path) === resolve(file));
				const matches =
					written !== -1 &&
					after.files[written]?.text === next &&
					after.files.every((entry, index) => index === written || entry.hash === trustBefore.files[index]?.hash);
				if (matches) recordProjectSurfaceTrust(deps.cwd, "settings", after.contentHash);
				else unpinned = true;
			}
		});
	} catch (error) {
		deps.notice("error", `Settings file not saved: ${error instanceof Error ? error.message : String(error)}`);
		return;
	}
	const previousUrls = new Map<string, string | undefined>();
	if (before.ok) {
		for (const connection of before.settings.connections) previousUrls.set(connection.id, connection.url);
	}
	const httpWarnings: string[] = [];
	for (const connection of checked.settings.connections) {
		if (previousUrls.has(connection.id) && previousUrls.get(connection.id) === connection.url) continue;
		const warning = plainHttpWarning(connection.url, connection.id);
		if (warning) httpWarnings.push(warning);
	}
	if (unpinned) {
		const trustNotice = `Saved ${file}, but the project settings on disk no longer match what was written, so trust was not carried forward. Review them before they apply.`;
		deps.notice("warning", httpWarnings.length > 0 ? `${httpWarnings.join(" ")}. ${trustNotice}` : trustNotice);
		return;
	}
	const diff = before.ok ? diffSettings(before.settings, checked.settings) : null;
	const live = diff ? diff.hotReload.length + diff.nextTurn.length : 0;
	const restart = diff?.restartRequired ?? [];
	const parts = [`Saved ${file}`];
	if (diff) parts.push(`${live === 1 ? "1 change applies" : `${live} changes apply`} now`);
	if (restart.length > 0) parts.push(`restart to apply: ${restart.join(", ")}`);
	const summary = parts.join(". ");
	if (httpWarnings.length > 0) {
		deps.notice("warning", `${httpWarnings.join(" ")}. ${summary}`);
		return;
	}
	deps.notice("success", summary);
}
