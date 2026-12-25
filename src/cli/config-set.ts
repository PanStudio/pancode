// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
/**
 * `config get|set|unset`: one setting by its dotted path (CLI lane L8).
 *
 * Writable paths are the editor controls in `src/core/settings-controls.ts`;
 * the user scope saves through `updateSettings` (settings lock, re-read,
 * re-validate) and the project scope through the trusted project-local writer,
 * which approves the bytes it writes. Routing paths are refused with a pointer
 * to `connections use` and `configure`, which own connection selection.
 */
import { lstatSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { parse as parseYaml } from "yaml";
import {
	type PancodeSettings,
	settingsPath,
	updateSavedSettingsDocument,
	updateSettings,
	validateSettingsFile,
} from "../core/config.js";
import { EXIT_CODES } from "../core/exit-codes.js";
import { pancodeProjectRoot } from "../core/project-root.js";
import { safeResourceWrite } from "../core/safe-resource-write.js";
import { redactedUpstreamProxy } from "../core/sandbox/egress/policy.js";
import { getAtPath, settingPathKeys } from "../core/session-routing.js";
import {
	applyControlValue,
	REDACTED_PROXY_PATH,
	type SettingControl,
	settingControl,
} from "../core/settings-controls.js";
import {
	formatSettingsFailure,
	formatSettingsIssues,
	SettingsChangeError,
	type SettingsIssue,
	SettingsValidationError,
	yamlErrorSummary,
} from "../core/settings-issues.js";
import {
	type readLayeredSettings,
	readStrictLayeredSettings,
	type SettingsOrigin,
	settingsSourceFor,
	settingsValueFor,
	updateProjectLocalSettings,
} from "../core/settings-layers.js";
import { validateSettings } from "../core/settings-validate.js";
import { StateFileLockTimeoutError, withStateFileLockSync } from "../core/state-file-lock.js";
import {
	assertOperatorTrustWriter,
	captureProjectSurface,
	recordProjectSurfaceTrust,
} from "../core/workspace-trust.js";
import { renderYamlPreservingLayout } from "../core/yaml-preserve.js";
import { settingsRuntimeFacts } from "../domains/providers/settings-facts.js";
import { parseCommandFlags } from "./lib/flags.js";
import { jsonDocument, writeCliFailure, writeJson } from "./lib/json-out.js";
import type { ErrorSlug } from "./lib/slugs.js";

type Verb = "get" | "set" | "unset";
// `thread` never reaches this CLI, which runs no session, but the type follows the layer list.
type Source = "default" | Exclude<SettingsOrigin, "built-in">;

const PROJECT_SETTINGS_FILES = ["settings.yaml", "settings.local.yaml"] as const;

/** A caller's mistake or a refused value: exit 2, nothing written. */
class SettingUsageError extends Error {}
/** The scope's file does not set the path: exit 1. */
class SettingNotFoundError extends Error {}

/** Connections and fleet hosts have their own commands; `routes.*` is validated like any other setting key. */
function routingPointer(path: string): string | null {
	if (path === "connections" || path.startsWith("connections."))
		return "connections are created and edited with pancode configure";
	if (path === "fleet.hosts" || path.startsWith("fleet.hosts."))
		return "hosts are added with pancode fleet hosts setup and removed with pancode fleet hosts remove";
	return null;
}

function controlFor(path: string): SettingControl {
	const control = settingControl(path);
	if (control === undefined)
		throw new SettingUsageError(`no setting named ${path}; pancode config inspect lists the settings in effect`);
	return control;
}

/** The value text applyControlValue accepts, after the spec's type rules (enum, boolean, number, text, null). */
function valueText(control: SettingControl, raw: string): string {
	if (control.readOnly) throw new SettingUsageError(`${control.path} is recorded by its own confirmation flow`);
	if (control.kind === "list" || control.kind === "json")
		throw new SettingUsageError(
			`${control.path} is a ${control.kind === "list" ? "list" : "structured"} setting; edit it with pancode configure --settings or in the settings file`,
		);
	if (raw === "null") {
		if (!control.optional) throw new SettingUsageError(`${control.path} cannot be null`);
		return "";
	}
	if (control.choices !== undefined && !control.choices.includes(raw))
		throw new SettingUsageError(`${control.path} takes one of: ${control.choices.join(", ")}`);
	if (control.kind === "boolean" && raw !== "true" && raw !== "false")
		throw new SettingUsageError(`${control.path} takes true or false`);
	if (control.kind === "number" && (raw.trim() === "" || !Number.isFinite(Number(raw))))
		throw new SettingUsageError(`${control.path} takes a number`);
	if (control.kind === "string" && raw.trim() === "" && !control.optional)
		throw new SettingUsageError(`${control.path} cannot be empty`);
	return raw;
}

/** applyControlValue's own refusals (cross-field rules, schema issues) are about the value, not the file. */
function applyValue(settings: Parameters<typeof applyControlValue>[0], path: string, text: string): void {
	try {
		applyControlValue(settings, path, text, settingsRuntimeFacts());
	} catch (error) {
		throw new SettingUsageError(formatSettingsFailure(error));
	}
}

function parseDocument(text: string | null, file: string): Record<string, unknown> {
	if (text === null) return {};
	let parsed: unknown;
	try {
		parsed = parseYaml(text);
	} catch (error) {
		// The parser's excerpt quotes the file, which can hold the proxy's credentials; the summary names the line.
		throw new Error(`${file} cannot be parsed: ${yamlErrorSummary(error)}`);
	}
	if (parsed === null || parsed === undefined) return {};
	if (typeof parsed !== "object" || Array.isArray(parsed)) throw new Error(`${file} does not hold a settings map`);
	return parsed as Record<string, unknown>;
}

function readUserDocument(): { file: string; document: Record<string, unknown> } {
	const file = settingsPath();
	let text: string | null = null;
	try {
		text = readFileSync(file, "utf8");
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
	}
	return { file, document: parseDocument(text, file) };
}

/** Delete one leaf: the exact route key when the document has it, else the nested field `config get` reads. */
function deleteLeaf(document: Record<string, unknown>, path: string): boolean {
	return deleteKeys(document, settingPathKeys(path)) || deleteKeys(document, path.split("."));
}

/** Delete the leaf `keys` names and any parent map it leaves empty. */
function deleteKeys(document: Record<string, unknown>, keys: readonly string[]): boolean {
	const parents: Array<Record<string, unknown>> = [document];
	for (const key of keys.slice(0, -1)) {
		const next = (parents.at(-1) as Record<string, unknown>)[key];
		if (next === null || typeof next !== "object" || Array.isArray(next)) return false;
		parents.push(next as Record<string, unknown>);
	}
	const leaf = keys.at(-1) as string;
	const owner = parents.at(-1) as Record<string, unknown>;
	if (!Object.hasOwn(owner, leaf)) return false;
	delete owner[leaf];
	for (let depth = parents.length - 1; depth > 0; depth -= 1) {
		if (Object.keys(parents[depth] as Record<string, unknown>).length > 0) break;
		delete (parents[depth - 1] as Record<string, unknown>)[keys[depth - 1] as string];
	}
	return true;
}

function sourceOf(origin: SettingsOrigin): Source {
	return origin === "built-in" ? "default" : origin;
}

interface Reading {
	path: string;
	scope: "effective" | "user" | "project";
	value: unknown;
	source: Source;
	file?: string;
	trusted?: boolean;
}

/**
 * A user settings.yaml that fails validation is refused whole, so a value read from it or from the defaults that
 * replace it would misstate what runs (FX-47). The refusal names the file and its issues.
 */
class UserSettingsInvalidError extends Error {}

function refuseInvalidUser(file: string, issues: ReadonlyArray<SettingsIssue>): never {
	const listed = issues.map((issue) => `${issue.path}: ${issue.message}`).join("; ");
	throw new UserSettingsInvalidError(
		`${file} failed validation, so PanCode reads none of it: ${listed}; run \`pancode doctor\``,
	);
}

function getEffective(path: string, cwd: string): Reading {
	let layered: ReturnType<typeof readLayeredSettings>;
	try {
		layered = readStrictLayeredSettings(cwd);
	} catch (error) {
		if (error instanceof SettingsValidationError) refuseInvalidUser(settingsPath(), error.issues);
		throw error;
	}
	const source = sourceOf(settingsSourceFor(layered.sources, path));
	const file = layered.layers.find((layer) => layer.origin === source)?.path;
	return {
		path,
		scope: "effective",
		value: getAtPath(layered.settings, path) ?? null,
		source,
		...(file !== undefined ? { file } : {}),
	};
}

function getUser(path: string): Reading {
	const { file, document } = readUserDocument();
	const issues = validateSettings(document).issues;
	if (issues.length > 0) refuseInvalidUser(file, issues);
	const value = settingsValueFor(document, path);
	if (value === undefined) throw new SettingNotFoundError(`${path} is not set in ${file}`);
	return { path, scope: "user", value, source: "user", file };
}

/** The project's own value, local file first as the layers apply it; untrusted bytes are reported, not applied. */
function getProject(path: string, cwd: string): Reading {
	const snapshot = captureProjectSurface(cwd, "settings");
	const trusted = snapshot.verdict === "trusted";
	const layers: Array<{ source: Source; index: number }> = [
		{ source: "project.local", index: 1 },
		{ source: "project", index: 0 },
	];
	for (const { source, index } of layers) {
		const captured = snapshot.files[index];
		if (captured === undefined || captured.text === null) continue;
		const value = settingsValueFor(parseDocument(captured.text, captured.path), path);
		if (value !== undefined) return { path, scope: "project", value, source, file: captured.path, trusted };
	}
	throw new SettingNotFoundError(`${path} is not set in this project's settings files`);
}

/** Saves the value at its scope and returns the file it went to and the settings that hold there now. */
function setAtScope(scope: string, path: string, text: string, cwd: string): { file: string; saved: PancodeSettings } {
	const apply = (current: PancodeSettings) => applyValue(current, path, text);
	if (scope !== "project") return { saved: updateSettings(apply, { pin: path }), file: settingsPath() };
	return {
		saved: updateProjectLocalSettings(cwd, apply, { pin: path }),
		file: join(pancodeProjectRoot(cwd, ...PROJECT_SETTINGS_FILES), ".pancode", "settings.local.yaml"),
	};
}

function unsetUser(path: string): string {
	updateSavedSettingsDocument(
		(saved) => {
			const document = saved !== null && typeof saved === "object" && !Array.isArray(saved) ? saved : {};
			const standing = new Set(validateSettings(document).issues.map((issue) => `${issue.path}: ${issue.message}`));
			if (!deleteLeaf(document as Record<string, unknown>, path))
				throw new SettingNotFoundError(`${path} is not set in ${settingsPath()}`);
			const added = validateSettings(document).issues.filter((issue) => !standing.has(`${issue.path}: ${issue.message}`));
			if (added.length > 0) throw new SettingsChangeError(added);
			return document;
		},
		{ pin: path },
	);
	return settingsPath();
}

/**
 * Remove a key from the project-local file under the project writer's lock and
 * guards: no symlinked path, an already trusted surface, the team file
 * unchanged across the write, and the exact bytes written approved after.
 */
function unsetProject(path: string, cwd: string): string {
	const configDir = join(pancodeProjectRoot(cwd, ...PROJECT_SETTINGS_FILES), ".pancode");
	const localFile = join(configDir, "settings.local.yaml");
	return withStateFileLockSync(localFile, () => {
		for (const candidate of [configDir, join(configDir, "settings.yaml"), localFile]) {
			try {
				if (lstatSync(candidate).isSymbolicLink()) throw new Error(`project settings path is a symlink: ${candidate}`);
			} catch (error) {
				if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
			}
		}
		const before = captureProjectSurface(cwd, "settings");
		const local = before.files[1];
		if (local?.error !== undefined) throw new Error(`${localFile} cannot be read: ${local.error}`);
		const localText = local?.text ?? null;
		const document = parseDocument(localText, localFile);
		if (localText === null || !deleteLeaf(document, path)) {
			const team = before.files[0]?.text ?? null;
			const inTeam = team !== null && settingsValueFor(parseDocument(team, configDir), path) !== undefined;
			throw new SettingNotFoundError(
				inTeam
					? `${path} is set by the shared .pancode/settings.yaml, not by ${localFile}; edit that file to change it`
					: `${path} is not set in ${localFile}`,
			);
		}
		if (before.verdict !== "trusted")
			throw new Error(`project settings are ${before.verdict}; review with pancode config trust settings before saving`);
		assertOperatorTrustWriter();
		const bytes = renderYamlPreservingLayout(localText, document);
		safeResourceWrite(localFile, bytes, { mode: 0o600 });
		const after = captureProjectSurface(cwd, "settings");
		if (after.files[0]?.hash !== before.files[0]?.hash || after.files[1]?.text !== bytes || !after.contentHash)
			throw new Error("project settings changed while saving; review with pancode config trust settings");
		recordProjectSurfaceTrust(cwd, "settings", after.contentHash);
		return localFile;
	});
}

/** The proxy's credentials are never printed; every other surface shows it through the same redaction. */
function redactSettingValue(path: string, value: unknown): unknown {
	if (path !== REDACTED_PROXY_PATH || value === null || value === undefined) return value;
	// An unvalidated project file can hold any shape here, so only a string is shown, and only redacted.
	return typeof value === "string" ? redactedUpstreamProxy(value) : "[hidden]";
}

function renderValue(value: unknown): string {
	return JSON.stringify(value);
}

function failureOf(error: unknown): { slug: ErrorSlug; code: number } {
	if (error instanceof SettingUsageError) return { slug: "usage", code: EXIT_CODES.notStarted };
	if (error instanceof SettingNotFoundError) return { slug: "not_found", code: EXIT_CODES.failed };
	if (error instanceof UserSettingsInvalidError) return { slug: "not_configured", code: EXIT_CODES.failed };
	if (error instanceof StateFileLockTimeoutError) return { slug: "busy", code: EXIT_CODES.notReady };
	return { slug: "io", code: EXIT_CODES.failed };
}

const SCOPES: Readonly<Record<Verb, readonly string[]>> = {
	get: ["effective", "user", "project"],
	set: ["user", "project"],
	unset: ["user", "project"],
};

const ARITY: Readonly<Record<Verb, number>> = { get: 1, set: 2, unset: 1 };

export async function runConfigSettingCommand(
	verb: Verb,
	args: ReadonlyArray<string>,
	cwd = process.cwd(),
): Promise<number> {
	// A verb named like an Object.prototype member (toString, constructor) is an unknown subcommand, refused as
	// `config bogus` is, not looked up through the prototype.
	if (!Object.hasOwn(SCOPES, verb)) {
		writeCliFailure({ path: ["config"], slug: "unknown_command", message: `unknown subcommand: ${verb}`, json: false });
		return EXIT_CODES.notStarted;
	}
	const commandPath = ["config", verb];
	const jsonAsked = args.includes("--json");
	const usage = (message: string, slug: ErrorSlug = "usage"): number => {
		writeCliFailure({ path: commandPath, slug, message, json: jsonAsked });
		return EXIT_CODES.notStarted;
	};
	const parsed = parseCommandFlags(args, { json: { kind: "boolean" }, scope: { kind: "value" } });
	if (!parsed.ok) return usage(parsed.message, parsed.slug);
	const scope = parsed.flags.scope ?? (verb === "get" ? "effective" : "user");
	if (!SCOPES[verb].includes(scope)) return usage(`--scope takes ${SCOPES[verb].join(" or ")}`);
	const arity = ARITY[verb];
	if (parsed.positional.length !== arity) return usage(verb === "set" ? "expects <path> <value>" : "expects one <path>");
	const path = parsed.positional[0] as string;
	const json = parsed.flags.json === true;
	try {
		const control = controlFor(path);
		if (verb === "get") {
			const reading =
				scope === "user" ? getUser(path) : scope === "project" ? getProject(path, cwd) : getEffective(path, cwd);
			const redacted: Reading = { ...reading, value: redactSettingValue(path, reading.value) };
			if (json) writeJson(process.stdout, jsonDocument(redacted));
			else {
				const where = redacted.file !== undefined ? `${redacted.source}: ${redacted.file}` : redacted.source;
				const untrusted = redacted.trusted === false ? ", untrusted and not applied" : "";
				process.stdout.write(`${path} = ${renderValue(redacted.value)}  [${where}${untrusted}]\n`);
			}
			return EXIT_CODES.success;
		}
		const pointer = routingPointer(path);
		if (pointer !== null) throw new SettingUsageError(`${path} is routing; ${pointer}`);
		const afterSave = async () => {
			if (scope !== "user") return null;
			const left = validateSettingsFile().issues.filter((issue) => !issue.notice);
			if (left.length > 0) return formatSettingsIssues(left);
			const { syncWindowSettings, windowSyncKey } = await import("../lib/panterm/window-launch.js");
			const key = windowSyncKey(path);
			return key !== null ? syncWindowSettings(key) : null;
		};
		const emit = (payload: Record<string, unknown>, line: string, notice: string | null) => {
			if (json) writeJson(process.stdout, jsonDocument({ ...payload, ...(notice ? { notice } : {}) }));
			else {
				process.stdout.write(`${line}\n`);
				if (notice !== null) process.stderr.write(`${notice}\n`);
			}
			return EXIT_CODES.success;
		};
		if (verb === "set") {
			const text = valueText(control, parsed.positional[1] as string);
			const { file, saved } = setAtScope(scope, path, text, cwd);
			const value = redactSettingValue(path, getAtPath(saved, path) ?? null);
			return emit({ path, scope, value, file }, `Saved ${path} = ${renderValue(value)} in ${file}.`, await afterSave());
		}
		const file = scope === "project" ? unsetProject(path, cwd) : unsetUser(path);
		return emit({ path, scope, removed: true, file }, `Removed ${path} from ${file}.`, await afterSave());
	} catch (error) {
		const failure = failureOf(error);
		writeCliFailure({ path: commandPath, slug: failure.slug, message: formatSettingsFailure(error), json });
		return failure.code;
	}
}
