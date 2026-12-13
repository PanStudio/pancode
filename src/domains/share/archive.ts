// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas

import { existsSync, lstatSync, mkdtempSync, readdirSync, readFileSync, rmSync, type Stats, statSync } from "node:fs";
import path from "node:path";
import { parse as parseYaml, stringify as stringifyYaml } from "yaml";
import { canonicalJson } from "../../core/canonical-json.js";
import {
	type PancodeSettings,
	readSettings,
	type SettingsMutator,
	settingsPath,
	updateSettings,
} from "../../core/config.js";
import { DEFAULT_SETTINGS } from "../../core/defaults.js";
import { sha256Hex } from "../../core/hash.js";
import { recordLifecycleReceipt } from "../../core/hub-receipts.js";
import { makeDirectorySync } from "../../core/make-directory.js";
import { readPancodeVersion } from "../../core/package-root.js";
import { isSameOrDescendant, relativePathEscapes } from "../../core/path-containment.js";
import { pancodeProjectRoot, pancodeWorkspaceRoot } from "../../core/project-root.js";
import {
	type SafeResourceWriteResult,
	safeResourceBackupPath,
	safeResourceWrite,
} from "../../core/safe-resource-write.js";
import { validateSettings } from "../../core/settings-validate.js";
import { isRecord } from "../../core/type-guards.js";
import { pancodeCacheDir, pancodeConfigDir, resolvePancodeDirs } from "../../core/xdg.js";
import { parseFrontmatter } from "../agents/frontmatter.js";
import { assertAgentSpecPolicy, normalizeAgentSpec, parseAgentRecipeSchema, parsePlaybook } from "../agents/index.js";
import { loadManifestFromRoot } from "../extensions/discovery.js";
import { envelopeReviewLines, reviewExtensionEnvelope } from "../extensions/envelope-review.js";
import { extensionContentDigest } from "../extensions/integrity.js";
import { extensionBaseDir, listExtensionEntries } from "../extensions/listing.js";
import { installExtension } from "../extensions/state.js";
import type { ExtensionScope } from "../extensions/types.js";

export type ShareScope = "project" | "user";
type ShareEntryType = "project-context" | "prompt" | "skill" | "agent" | "playbook" | "settings" | "extension";

interface ShareArchiveFile {
	type: ShareEntryType;
	scope: ShareScope;
	archivePath: string;
	relativePath: string;
	sha256: string;
	size: number;
	encoding: "base64";
	data: string;
}

export interface ShareArchiveManifestFile {
	type: ShareEntryType;
	scope: ShareScope;
	archivePath: string;
	relativePath: string;
	sha256: string;
	size: number;
}

interface ShareArchiveManifest {
	format: "pancode.share.v1";
	pancodeVersion: string;
	createdAt: string;
	files: ShareArchiveManifestFile[];
}

export interface PancodeShareArchive {
	kind: "pancode-share-archive";
	formatVersion: 1;
	manifest: ShareArchiveManifest;
	files: ShareArchiveFile[];
}

export interface ShareDiagnostic {
	type: "warning" | "error" | "conflict";
	message: string;
	path?: string;
}

export interface ShareExportOptions {
	cwd?: string;
	scope?: ShareScope | "both";
	includeContext?: boolean;
	includePrompts?: boolean;
	includeSkills?: boolean;
	includeAgents?: boolean;
	includePlaybooks?: boolean;
	includeSettings?: boolean;
	includeExtensions?: boolean;
}

export interface ShareImportOptions {
	cwd?: string;
	scope?: ShareScope;
	dryRun?: boolean;
	force?: boolean;
	/** Persist settings fragment mutations through the session's config domain when running in-session. */
	writeSettings?: (mutate: SettingsMutator) => void;
}

interface ShareImportAction {
	action: "write" | "overwrite" | "skip" | "settings";
	type: ShareEntryType;
	scope: ShareScope;
	path: string;
}

export interface ShareImportPlan {
	archive: PancodeShareArchive | null;
	actions: ShareImportAction[];
	diagnostics: ShareDiagnostic[];
	recovery?: ShareImportRecovery;
}

interface ShareImportRecovery {
	written: string[];
	backups: string[];
	failed?: string;
}

const PROJECT_CONTEXT_FILES = ["PANCODE.md", "AGENTS.md", "CODEX.md", "GEMINI.md", "CLAUDE.md"] as const;
const IMPORTABLE_CONTEXT_FILE = "PANCODE.md";
const SETTINGS_FRAGMENT_PATH = "settings.fragment.yaml";

function isErrorWithCode(value: unknown): value is NodeJS.ErrnoException {
	return value instanceof Error && "code" in value;
}

function readDirRecursive(root: string): Array<{ fullPath: string; relativePath: string }> {
	if (!existsSync(root)) return [];
	const out: Array<{ fullPath: string; relativePath: string }> = [];
	const walk = (dir: string): void => {
		for (const entry of readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
			if (entry.name === ".DS_Store") continue;
			const fullPath = path.join(dir, entry.name);
			const relativePath = path.relative(root, fullPath).split(path.sep).join("/");
			if (entry.isDirectory()) {
				walk(fullPath);
				continue;
			}
			if (entry.isFile()) out.push({ fullPath, relativePath });
		}
	};
	try {
		if (statSync(root).isDirectory()) walk(root);
	} catch {
		return [];
	}
	return out;
}

function addBufferFile(
	files: ShareArchiveFile[],
	input: {
		type: ShareEntryType;
		scope: ShareScope;
		archivePath: string;
		relativePath: string;
		buffer: Buffer;
	},
): void {
	files.push({
		type: input.type,
		scope: input.scope,
		archivePath: input.archivePath.split(path.sep).join("/"),
		relativePath: input.relativePath.split(path.sep).join("/"),
		sha256: sha256Hex(input.buffer),
		size: input.buffer.byteLength,
		encoding: "base64",
		data: input.buffer.toString("base64"),
	});
}

/** A dotenv file holds an extension's local credentials; a template (`.env.example`) is shareable. */
function isEnvFile(name: string): boolean {
	return name === ".env" || (name.startsWith(".env.") && !/\.(?:example|sample|template)$/u.test(name));
}

function addTree(
	files: ShareArchiveFile[],
	type: ShareEntryType,
	scope: ShareScope,
	root: string,
	archivePrefix: string,
	filter?: (relativePath: string) => boolean,
): void {
	for (const entry of readDirRecursive(root)) {
		if (filter && !filter(entry.relativePath)) continue;
		const buffer = readFileSync(entry.fullPath);
		addBufferFile(files, {
			type,
			scope,
			archivePath: `${archivePrefix}/${entry.relativePath}`,
			relativePath: entry.relativePath,
			buffer,
		});
	}
}

function settingsFragment(settings: Readonly<PancodeSettings>): Record<string, unknown> {
	return {
		version: 2,
		chat: {
			modelPicker: { cycleSet: [...settings.chat.modelPicker.cycleSet] },
			retry: structuredClone(settings.chat.retry),
		},
		fleet: { concurrency: settings.fleet.concurrency },
		context: { compaction: structuredClone(settings.context.compaction) },
		safety: {
			autonomy: settings.safety.autonomy,
			limits: { sessionCostUsd: settings.safety.limits.sessionCostUsd },
		},
		interface: structuredClone(settings.interface),
	};
}

const SETTINGS_FRAGMENT_ROOTS = ["chat", "fleet", "context", "safety", "interface"] as const;
const SETTINGS_FRAGMENT_TOP_LEVEL_KEYS = new Set<string>(["version", ...SETTINGS_FRAGMENT_ROOTS]);
const FORBIDDEN_FRAGMENT_KEYS = new Set<string>(["__proto__", "constructor", "prototype"]);

type SettingsFragmentNode = "leaf" | "record" | { readonly [key: string]: SettingsFragmentNode };

const SETTINGS_FRAGMENT_SCHEMA: Record<(typeof SETTINGS_FRAGMENT_ROOTS)[number], SettingsFragmentNode> = {
	chat: {
		modelPicker: { cycleSet: "leaf" },
		retry: "record",
	},
	fleet: {
		concurrency: "leaf",
	},
	context: {
		compaction: "record",
	},
	safety: {
		autonomy: "leaf",
		limits: { sessionCostUsd: "leaf" },
	},
	interface: "record",
};

function isPlainObject(value: unknown): value is Record<string, unknown> {
	if (!isRecord(value)) return false;
	const proto = Object.getPrototypeOf(value);
	return proto === Object.prototype || proto === null;
}

function assertSafeFragmentKey(key: string, keyPath: string): void {
	if (FORBIDDEN_FRAGMENT_KEYS.has(key)) {
		throw new Error(`settings fragment key is not allowed: ${keyPath}`);
	}
}

function cloneSafeFragmentValue(value: unknown, keyPath: string): unknown {
	if (Array.isArray(value)) {
		return value.map((item, index) => cloneSafeFragmentValue(item, `${keyPath}[${index}]`));
	}
	if (isPlainObject(value)) {
		const out: Record<string, unknown> = {};
		for (const key of Object.getOwnPropertyNames(value)) {
			const childPath = `${keyPath}.${key}`;
			assertSafeFragmentKey(key, childPath);
			out[key] = cloneSafeFragmentValue(value[key], childPath);
		}
		return out;
	}
	if (isRecord(value)) {
		throw new Error(`settings fragment value is not supported: ${keyPath}`);
	}
	return value;
}

function rebuildSettingsFragmentNode(value: unknown, node: SettingsFragmentNode, keyPath: string): unknown {
	if (node === "leaf") {
		return cloneSafeFragmentValue(value, keyPath);
	}
	if (!isPlainObject(value)) {
		throw new Error(`settings fragment ${keyPath} must be a YAML object`);
	}
	if (node === "record") {
		return cloneSafeFragmentValue(value, keyPath);
	}
	const out: Record<string, unknown> = {};
	for (const key of Object.getOwnPropertyNames(value)) {
		const childPath = `${keyPath}.${key}`;
		assertSafeFragmentKey(key, childPath);
		if (!Object.hasOwn(node, key)) {
			throw new Error(`settings fragment key is not allowed: ${childPath}`);
		}
		const childNode = node[key];
		if (childNode === undefined) {
			throw new Error(`settings fragment key is not allowed: ${childPath}`);
		}
		out[key] = rebuildSettingsFragmentNode(value[key], childNode, childPath);
	}
	return out;
}

function projectNormalizedFragmentValue(supplied: unknown, validated: unknown, keyPath: string): unknown {
	if (isPlainObject(supplied)) {
		const validatedRecord = isPlainObject(validated) ? validated : undefined;
		const out: Record<string, unknown> = {};
		const trimKeys = keyPath === "interface.keybindings";
		for (const key of Object.getOwnPropertyNames(supplied)) {
			const normalizedKey = trimKeys ? key.trim() : key;
			const childPath = `${keyPath}.${normalizedKey}`;
			assertSafeFragmentKey(normalizedKey, childPath);
			const nextValidated =
				validatedRecord !== undefined && Object.hasOwn(validatedRecord, normalizedKey)
					? validatedRecord[normalizedKey]
					: undefined;
			out[normalizedKey] = projectNormalizedFragmentValue(supplied[key], nextValidated, childPath);
		}
		return out;
	}
	return validated !== undefined ? validated : supplied;
}

function normalizedSettingsFragment(parsed: unknown): Record<string, unknown> {
	if (!isPlainObject(parsed)) throw new Error("settings fragment must be a YAML object");
	if (!Object.hasOwn(parsed, "version") || parsed.version !== 2) {
		throw new Error(`settings fragment version must be 2, got ${String(parsed.version)}`);
	}
	for (const key of Object.getOwnPropertyNames(parsed)) {
		assertSafeFragmentKey(key, key);
		if (!SETTINGS_FRAGMENT_TOP_LEVEL_KEYS.has(key)) {
			throw new Error(`settings fragment key is not allowed: ${key}`);
		}
	}
	const rebuilt: Record<string, unknown> = { version: 2 };
	for (const root of SETTINGS_FRAGMENT_ROOTS) {
		if (!Object.hasOwn(parsed, root)) continue;
		rebuilt[root] = rebuildSettingsFragmentNode(parsed[root], SETTINGS_FRAGMENT_SCHEMA[root], root);
	}
	const validation = validateSettings(rebuilt);
	if (validation.issues.length > 0) {
		throw new Error(
			`invalid settings fragment: ${validation.issues.map((issue) => `${issue.path}: ${issue.message}`).join("; ")}`,
		);
	}
	const validatedFragment = settingsFragment(validation.settings);
	const normalized: Record<string, unknown> = { version: 2 };
	for (const root of SETTINGS_FRAGMENT_ROOTS) {
		if (!Object.hasOwn(rebuilt, root)) continue;
		normalized[root] = projectNormalizedFragmentValue(rebuilt[root], validatedFragment[root], root);
	}
	return normalized;
}

function fragmentValuesEqual(current: unknown, fragment: unknown): boolean {
	if (current === undefined || fragment === undefined) return current === fragment;
	return canonicalJson(current) === canonicalJson(fragment);
}

function collectChangedSettingsLeaves(current: unknown, fragment: unknown, keyPath: string, out: string[]): void {
	if (isPlainObject(fragment)) {
		const currentRecord = isPlainObject(current) ? current : undefined;
		for (const [key, value] of Object.entries(fragment)) {
			const currentValue =
				currentRecord !== undefined && Object.hasOwn(currentRecord, key) ? currentRecord[key] : undefined;
			collectChangedSettingsLeaves(currentValue, value, `${keyPath}.${key}`, out);
		}
		return;
	}
	if (!fragmentValuesEqual(current, fragment)) {
		out.push(keyPath);
	}
}

function mergeFragmentValue(current: unknown, fragment: unknown): unknown {
	if (!isPlainObject(current) || !isPlainObject(fragment)) return structuredClone(fragment);
	const merged: Record<string, unknown> = { ...current };
	for (const [key, value] of Object.entries(fragment)) {
		// An archive can come from someone else, and YAML keeps `__proto__` as an own key; merging it would swap the
		// merged object's prototype.
		if (key === "__proto__" || key === "constructor" || key === "prototype") continue;
		const existing = Object.hasOwn(merged, key) ? merged[key] : undefined;
		merged[key] = mergeFragmentValue(existing, value);
	}
	return merged;
}

function requestedScopes(scope: ShareExportOptions["scope"]): ShareScope[] {
	if (scope === "both") return ["project", "user"];
	return [scope ?? "project"];
}

function defaultedIncludes(
	options: ShareExportOptions,
): Required<
	Pick<
		ShareExportOptions,
		| "includeContext"
		| "includePrompts"
		| "includeSkills"
		| "includeAgents"
		| "includePlaybooks"
		| "includeSettings"
		| "includeExtensions"
	>
> {
	// True when the caller named at least one include flag explicitly. In that
	// mode each section is opt-in (an unset flag means exclude); with no flags
	// named at all we default to including everything.
	const hasExplicitInclude =
		options.includeContext !== undefined ||
		options.includePrompts !== undefined ||
		options.includeSkills !== undefined ||
		options.includeAgents !== undefined ||
		options.includePlaybooks !== undefined ||
		options.includeSettings !== undefined ||
		options.includeExtensions !== undefined;
	return {
		includeContext: hasExplicitInclude ? options.includeContext === true : true,
		includePrompts: hasExplicitInclude ? options.includePrompts === true : true,
		includeSkills: hasExplicitInclude ? options.includeSkills === true : true,
		includeAgents: hasExplicitInclude ? options.includeAgents === true : true,
		includePlaybooks: hasExplicitInclude ? options.includePlaybooks === true : true,
		includeSettings: hasExplicitInclude ? options.includeSettings === true : true,
		includeExtensions: hasExplicitInclude ? options.includeExtensions === true : true,
	};
}

export function createShareArchive(options: ShareExportOptions = {}): PancodeShareArchive {
	const cwd = path.resolve(options.cwd ?? process.cwd());
	const files: ShareArchiveFile[] = [];
	const includes = defaultedIncludes(options);
	const scopes = requestedScopes(options.scope);

	if (includes.includeContext && scopes.includes("project")) {
		const workspaceRoot = pancodeWorkspaceRoot(cwd);
		for (const name of PROJECT_CONTEXT_FILES) {
			const full = path.join(workspaceRoot, name);
			try {
				if (!statSync(full).isFile()) continue;
				addBufferFile(files, {
					type: "project-context",
					scope: "project",
					archivePath: `project/${name}`,
					relativePath: name,
					buffer: readFileSync(full),
				});
			} catch {
				// absent
			}
		}
	}

	const treeEntries: ReadonlyArray<readonly [boolean, ShareEntryType, string, ((relativePath: string) => boolean)?]> = [
		[includes.includePrompts, "prompt", "prompts"],
		[includes.includeSkills, "skill", "skills"],
		[includes.includeAgents, "agent", "agents"],
		[
			includes.includePlaybooks,
			"playbook",
			"playbooks",
			// `playbook.ts` only loads top-level `.md` files; `.pancode/playbooks/commands.yaml` is the command registry, not a playbook.
			(relativePath) => !relativePath.includes("/") && relativePath.endsWith(".md"),
		],
	];
	for (const [enabled, type, dir, filter] of treeEntries) {
		if (!enabled) continue;
		for (const scope of scopes) {
			const root =
				scope === "user" ? path.join(pancodeConfigDir(), dir) : path.join(pancodeProjectRoot(cwd, dir), ".pancode", dir);
			addTree(files, type, scope, root, `${scope}/${dir}`, filter);
		}
	}
	if (includes.includeExtensions) {
		for (const scope of scopes) {
			const root = extensionBaseDir(scope, cwd);
			addTree(
				files,
				"extension",
				scope,
				root,
				`${scope}/extensions`,
				(relativePath) =>
					!relativePath.split("/")[0]?.startsWith(".") &&
					path.basename(relativePath) !== "state.json" &&
					!isEnvFile(path.basename(relativePath)),
			);
		}
	}
	if (includes.includeSettings) {
		const buffer = Buffer.from(stringifyYaml(settingsFragment(readSettings())), "utf8");
		addBufferFile(files, {
			type: "settings",
			scope: "user",
			archivePath: SETTINGS_FRAGMENT_PATH,
			relativePath: SETTINGS_FRAGMENT_PATH,
			buffer,
		});
	}

	const manifestFiles = files.map(({ data: _data, encoding: _encoding, ...entry }) => entry);
	return {
		kind: "pancode-share-archive",
		formatVersion: 1,
		manifest: {
			format: "pancode.share.v1",
			pancodeVersion: readPancodeVersion(),
			createdAt: new Date().toISOString(),
			files: manifestFiles,
		},
		files: files.sort((a, b) => a.archivePath.localeCompare(b.archivePath)),
	};
}

export function writeShareArchive(outPath: string, options: ShareExportOptions = {}): PancodeShareArchive {
	const archive = createShareArchive(options);
	// Owner-only: an archive carries settings and extension files a reader on the host should not see.
	safeResourceWrite(path.resolve(outPath), `${canonicalJson(archive)}\n`, { encoding: "utf8", mode: 0o600 });
	return archive;
}

function decodeArchiveFile(entry: ShareArchiveFile): Buffer {
	return Buffer.from(entry.data, entry.encoding);
}

function parseArchive(raw: unknown): PancodeShareArchive {
	if (!isRecord(raw) || raw.kind !== "pancode-share-archive" || raw.formatVersion !== 1 || !isRecord(raw.manifest)) {
		throw new Error("not a PanCode share archive v1");
	}
	if (raw.manifest.format !== "pancode.share.v1" || !Array.isArray(raw.files)) {
		throw new Error("share archive manifest is malformed");
	}
	const pancodeVersion = raw.manifest.pancodeVersion;
	if (typeof pancodeVersion !== "string") throw new Error("share archive manifest is malformed");
	const archive: PancodeShareArchive = {
		kind: "pancode-share-archive",
		formatVersion: 1,
		manifest: {
			format: "pancode.share.v1",
			pancodeVersion,
			createdAt: raw.manifest.createdAt as string,
			files: raw.manifest.files as ShareArchiveManifestFile[],
		},
		files: raw.files as ShareArchiveFile[],
	};
	const allowedTypes = new Set<ShareEntryType>([
		"project-context",
		"prompt",
		"skill",
		"agent",
		"playbook",
		"settings",
		"extension",
	]);
	for (const file of archive.files) {
		if (
			!isRecord(file) ||
			!allowedTypes.has(file.type as ShareEntryType) ||
			(file.scope !== "project" && file.scope !== "user") ||
			typeof file.archivePath !== "string" ||
			typeof file.relativePath !== "string" ||
			typeof file.sha256 !== "string" ||
			file.encoding !== "base64" ||
			typeof file.data !== "string"
		) {
			throw new Error("share archive file entry is malformed");
		}
		const actual = sha256Hex(decodeArchiveFile(file));
		if (actual !== file.sha256) throw new Error(`share archive checksum mismatch for ${file.archivePath}`);
	}
	return archive;
}

function readShareArchive(filePath: string): PancodeShareArchive {
	let parsed: unknown;
	try {
		parsed = JSON.parse(readFileSync(filePath, "utf8"));
	} catch (err) {
		const reason = err instanceof Error ? err.message : String(err);
		throw new Error(`share archive could not be read: ${reason}`);
	}
	return parseArchive(parsed);
}

interface ShareImportTargetRoot {
	root: string;
	containmentRoot: string;
	scope: ShareScope;
}

interface ShareImportPreparedTarget {
	entry: ShareArchiveFile;
	target: string;
	/** Directory whose descendants may not be symbolic links on the way to `target`. */
	containmentRoot: string;
	scope: ShareScope;
	buffer: Buffer;
}

interface ShareImportPreparedPlan {
	archive: PancodeShareArchive | null;
	actions: ShareImportAction[];
	diagnostics: ShareDiagnostic[];
	targets: ShareImportPreparedTarget[];
	extensionPackages: ShareImportPreparedExtensionPackage[];
}

interface ShareImportPreparedExtensionPackage {
	id: string;
	scope: ExtensionScope;
	files: Array<{ relativePath: string; buffer: Buffer }>;
	contentDigest: string;
	/** Digest of the capability envelope shown in the plan, or null for a package that declares none. */
	envelopeDigest: string | null;
	install: boolean;
}

function configDirPath(): string {
	return path.resolve(resolvePancodeDirs().config);
}

function settingsFilePath(): string {
	return path.join(configDirPath(), "settings.yaml");
}

function relativePathSegments(relativePath: string): string[] | null {
	if (relativePath.length === 0 || relativePath.includes("\0")) return null;
	if (path.isAbsolute(relativePath) || path.win32.isAbsolute(relativePath)) return null;
	const segments = relativePath.replace(/\\/g, "/").split("/");
	if (segments.some((segment) => segment.length === 0 || segment === "." || segment === "..")) return null;
	return segments;
}

function targetRootForFile(entry: ShareArchiveFile, options: ShareImportOptions): ShareImportTargetRoot {
	const cwd = path.resolve(options.cwd ?? process.cwd());
	const config = configDirPath();
	const scope = options.scope ?? entry.scope;
	const projectTarget = (dir: string): ShareImportTargetRoot => {
		const projectRoot = pancodeProjectRoot(cwd, dir);
		return { root: path.join(projectRoot, ".pancode", dir), containmentRoot: projectRoot, scope };
	};
	switch (entry.type) {
		case "project-context": {
			const workspaceRoot = pancodeWorkspaceRoot(cwd);
			return { root: workspaceRoot, containmentRoot: workspaceRoot, scope: "project" };
		}
		case "prompt":
			return scope === "user"
				? { root: path.join(config, "prompts"), containmentRoot: config, scope }
				: projectTarget("prompts");
		case "skill":
			return scope === "user"
				? { root: path.join(config, "skills"), containmentRoot: config, scope }
				: projectTarget("skills");
		case "agent":
			return scope === "user"
				? { root: path.join(config, "agents"), containmentRoot: config, scope }
				: projectTarget("agents");
		case "playbook":
			return scope === "user"
				? { root: path.join(config, "playbooks"), containmentRoot: config, scope }
				: projectTarget("playbooks");
		case "extension": {
			const root = path.resolve(extensionBaseDir(scope, cwd));
			return {
				root,
				containmentRoot: scope === "user" ? path.dirname(root) : path.dirname(path.dirname(root)),
				scope,
			};
		}
		case "settings":
			return { root: config, containmentRoot: config, scope };
	}
}

function pathDiagnostic(entry: ShareArchiveFile): string {
	return `${entry.archivePath} -> ${entry.relativePath}`;
}

/**
 * Physical containment for one entry. Every component between the containment
 * root and the target must be a real directory or file, so an entry cannot be
 * redirected into another resource kind or into operator state by a link that
 * already sits inside the config directory or the workspace. The containment
 * root itself may be a link (a dotfile-managed config directory).
 */
function validateRealPathContainment(
	entry: ShareArchiveFile,
	target: string,
	containmentRoot: string,
): ShareDiagnostic | null {
	const unresolved: ShareDiagnostic = {
		type: "error",
		message: `share archive target could not be resolved safely: ${pathDiagnostic(entry)}`,
		path: entry.relativePath,
	};
	const relative = path.relative(containmentRoot, target);
	if (relative.length === 0 || relativePathEscapes(relative)) {
		return {
			type: "error",
			message: `share archive target escapes import root: ${pathDiagnostic(entry)}`,
			path: entry.relativePath,
		};
	}
	let current = containmentRoot;
	for (const segment of relative.split(path.sep)) {
		current = path.join(current, segment);
		let stat: Stats;
		try {
			stat = lstatSync(current);
		} catch (err) {
			if (isErrorWithCode(err) && (err.code === "ENOENT" || err.code === "ENOTDIR")) return null;
			return unresolved;
		}
		if (stat.isSymbolicLink()) {
			return {
				type: "error",
				message: `share archive target passes through a symbolic link: ${pathDiagnostic(entry)}`,
				path: entry.relativePath,
			};
		}
		if (current !== target && !stat.isDirectory()) return unresolved;
	}
	return null;
}

/** Names that one portable file system would store as a single file. */
function portableTargetKey(target: string): string {
	return target.normalize("NFC").toLowerCase();
}

function resolveImportTarget(
	entry: ShareArchiveFile,
	options: ShareImportOptions,
): ShareImportPreparedTarget | ShareDiagnostic {
	const segments = relativePathSegments(entry.relativePath);
	if (!segments) {
		return {
			type: "error",
			message: `share archive relativePath is not safe: ${pathDiagnostic(entry)}`,
			path: entry.relativePath,
		};
	}
	// A context entry names one of the instruction files the exporter writes; the
	// workspace root would otherwise accept `.git/config` or `.pancode/` state.
	if (
		entry.type === "project-context" &&
		(segments.length !== 1 || !(PROJECT_CONTEXT_FILES as ReadonlyArray<string>).includes(segments[0] ?? ""))
	) {
		return {
			type: "error",
			message: `share archive context entry is not an instruction file: ${pathDiagnostic(entry)}`,
			path: entry.relativePath,
		};
	}
	const targetRoot = targetRootForFile(entry, options);
	const target = entry.type === "settings" ? settingsFilePath() : path.resolve(targetRoot.root, ...segments);
	if (!isSameOrDescendant(target, targetRoot.root)) {
		return {
			type: "error",
			message: `share archive target escapes import root: ${pathDiagnostic(entry)}`,
			path: entry.relativePath,
		};
	}
	// Foreign instruction files (AGENTS.md, CLAUDE.md, CODEX.md, GEMINI.md) are never written on import,
	// so skip filesystem containment checks that would otherwise fail on common symlinks such as AGENTS.md -> PANCODE.md.
	const isForeignContextFile = entry.type === "project-context" && segments[0] !== IMPORTABLE_CONTEXT_FILE;
	if (!isForeignContextFile) {
		const realPathDiagnostic = validateRealPathContainment(entry, target, targetRoot.containmentRoot);
		if (realPathDiagnostic) return realPathDiagnostic;
	}
	return {
		entry,
		target,
		containmentRoot: targetRoot.containmentRoot,
		scope: targetRoot.scope,
		buffer: decodeArchiveFile(entry),
	};
}

function preflightImportTargets(
	archive: PancodeShareArchive,
	options: ShareImportOptions,
): { targets: ShareImportPreparedTarget[]; diagnostics: ShareDiagnostic[] } {
	const targets: ShareImportPreparedTarget[] = [];
	const diagnostics: ShareDiagnostic[] = [];
	const claimed = new Map<string, ShareArchiveFile>();
	for (const entry of archive.files) {
		const resolved = resolveImportTarget(entry, options);
		if ("type" in resolved) {
			diagnostics.push(resolved);
			continue;
		}
		// Two entries that land on one file, or on names a case-folding or
		// normalizing file system would merge, make the result depend on write order.
		const key = portableTargetKey(resolved.target);
		const earlier = claimed.get(key);
		if (earlier !== undefined) {
			diagnostics.push({
				type: "error",
				message: `share archive entries share one target: ${pathDiagnostic(earlier)} and ${pathDiagnostic(entry)}`,
				path: entry.relativePath,
			});
			continue;
		}
		claimed.set(key, entry);
		targets.push(resolved);
	}
	if (diagnostics.length > 0) return { targets: [], diagnostics };
	return { targets, diagnostics };
}

function withStagedExtensionPackage<T>(
	input: { id: string; files: ReadonlyArray<{ relativePath: string; buffer: Buffer }> },
	fn: (root: string) => T,
): T {
	const cacheDir = pancodeCacheDir();
	makeDirectorySync(cacheDir, 0o700);
	const stagingParent = mkdtempSync(path.join(cacheDir, "share-extension-"));
	const root = path.join(stagingParent, input.id);
	try {
		makeDirectorySync(root);
		for (const file of input.files) safeResourceWrite(path.join(root, file.relativePath), file.buffer);
		return fn(root);
	} finally {
		rmSync(stagingParent, { recursive: true, force: true });
	}
}

function prepareExtensionPackages(
	targets: ReadonlyArray<ShareImportPreparedTarget>,
	options: ShareImportOptions,
): { packages: ShareImportPreparedExtensionPackage[]; diagnostics: ShareDiagnostic[] } {
	const diagnostics: ShareDiagnostic[] = [];
	const grouped = new Map<
		string,
		Omit<ShareImportPreparedExtensionPackage, "contentDigest" | "envelopeDigest" | "install">
	>();
	for (const target of targets) {
		if (target.entry.type !== "extension") continue;
		const segments = relativePathSegments(target.entry.relativePath);
		const id = segments?.[0];
		const packagePath = segments?.slice(1).join("/");
		if (!id || !packagePath) {
			diagnostics.push({
				type: "error",
				message: `extension archive path must be <id>/<package-path>: ${pathDiagnostic(target.entry)}`,
				path: target.entry.relativePath,
			});
			continue;
		}
		const scope = target.scope as ExtensionScope;
		const key = `${scope}\0${id}`;
		const group = grouped.get(key) ?? { id, scope, files: [] };
		if (group.files.some((file) => file.relativePath === packagePath)) {
			diagnostics.push({ type: "error", message: `duplicate extension archive path ${target.entry.relativePath}` });
			continue;
		}
		group.files.push({ relativePath: packagePath, buffer: target.buffer });
		grouped.set(key, group);
	}

	const packages: ShareImportPreparedExtensionPackage[] = [];
	for (const group of [...grouped.values()].sort((a, b) => `${a.scope}/${a.id}`.localeCompare(`${b.scope}/${b.id}`))) {
		try {
			const reviewed = withStagedExtensionPackage(group, (root) => {
				const candidate = loadManifestFromRoot(root);
				if (!candidate.valid || !candidate.manifest) {
					throw new Error(candidate.diagnostics.map((diagnostic) => diagnostic.message).join("; ") || "manifest is invalid");
				}
				if (candidate.manifest.id !== group.id) {
					throw new Error(`manifest id ${candidate.manifest.id} does not match archive package ${group.id}`);
				}
				return { contentDigest: extensionContentDigest(root), review: reviewExtensionEnvelope(root) };
			});
			const { contentDigest } = reviewed;
			const cwd = path.resolve(options.cwd ?? process.cwd());
			const targetRoot = path.join(extensionBaseDir(group.scope, cwd), group.id);
			const existing = listExtensionEntries(cwd, { scope: group.scope, all: true }).find(
				(extension) => extension.id === group.id && extension.rootPath === targetRoot,
			);
			const alreadyVerified =
				existing?.valid === true &&
				existing.provenance?.contentDigest === contentDigest &&
				existing.observedContentDigest === contentDigest;
			if (existsSync(targetRoot) && !alreadyVerified && !options.force) {
				diagnostics.push({
					type: "conflict",
					message: `extension ${group.id} is not already installed with the archive's verified digest; re-run with --force to use the canonical installer`,
					path: targetRoot,
				});
			}
			// What the package may do is part of what this import installs, so the plan says it
			// and the install applies only that envelope.
			if (!alreadyVerified && reviewed.review)
				for (const line of envelopeReviewLines(reviewed.review))
					diagnostics.push({ type: "warning", message: `extension ${group.id} would be allowed to: ${line}` });
			packages.push({
				...group,
				contentDigest,
				envelopeDigest: reviewed.review?.digest ?? null,
				install: !alreadyVerified,
			});
		} catch (error) {
			diagnostics.push({
				type: "error",
				message: `extension ${group.id} in share archive is invalid: ${error instanceof Error ? error.message : String(error)}`,
			});
		}
	}
	return { packages, diagnostics };
}

function versionDiagnostics(archive: PancodeShareArchive): ShareDiagnostic[] {
	const current = readPancodeVersion();
	const [curMajor, curMinor] = current.split(".");
	const [arcMajor, arcMinor] = archive.manifest.pancodeVersion.split(".");
	if (curMajor !== arcMajor || curMinor !== arcMinor) {
		return [
			{
				type: "warning",
				message: `archive was created by PanCode ${archive.manifest.pancodeVersion}; current PanCode is ${current}`,
			},
		];
	}
	return [];
}

function settingsPlan(buffer: Buffer, options: ShareImportOptions): ShareDiagnostic[] {
	let parsed: Record<string, unknown>;
	try {
		parsed = normalizedSettingsFragment(parseYaml(buffer.toString("utf8")) as unknown);
	} catch (error) {
		return [{ type: "error", message: error instanceof Error ? error.message : String(error) }];
	}
	const settingsTarget = settingsFilePath();
	const current = settingsFragment(existsSync(settingsTarget) ? readSettings() : DEFAULT_SETTINGS);
	const changedLeaves: string[] = [];
	for (const root of SETTINGS_FRAGMENT_ROOTS) {
		if (!Object.hasOwn(parsed, root)) continue;
		collectChangedSettingsLeaves(current[root], parsed[root], root, changedLeaves);
	}
	const type: ShareDiagnostic["type"] = options.force ? "warning" : "conflict";
	return changedLeaves.map((leafPath) => ({
		type,
		message: `settings fragment changes ${leafPath}`,
		path: settingsTarget,
	}));
}

function prepareShareImport(filePath: string, options: ShareImportOptions = {}): ShareImportPreparedPlan {
	let archive: PancodeShareArchive;
	try {
		archive = readShareArchive(filePath);
	} catch (err) {
		return {
			archive: null,
			actions: [],
			diagnostics: [{ type: "error", message: err instanceof Error ? err.message : String(err), path: filePath }],
			targets: [],
			extensionPackages: [],
		};
	}
	const diagnostics: ShareDiagnostic[] = [...versionDiagnostics(archive)];
	const actions: ShareImportAction[] = [];
	const preflight = preflightImportTargets(archive, options);
	if (preflight.diagnostics.length > 0) {
		return {
			archive,
			actions: [],
			diagnostics: [...diagnostics, ...preflight.diagnostics],
			targets: [],
			extensionPackages: [],
		};
	}
	for (const targetInfo of preflight.targets) {
		const { entry, target, scope, buffer } = targetInfo;
		if (entry.type === "project-context" && entry.relativePath !== IMPORTABLE_CONTEXT_FILE) {
			diagnostics.push({
				type: "warning",
				message: `${entry.relativePath} is not written by archive import; copy it by hand if needed`,
				path: target,
			});
			actions.push({ action: "skip", type: entry.type, scope, path: target });
			continue;
		}
		if (entry.type === "playbook") {
			try {
				parsePlaybook(buffer.toString("utf8"), target);
			} catch (error) {
				diagnostics.push({ type: "error", message: error instanceof Error ? error.message : String(error), path: target });
				continue;
			}
		}
		if (entry.type === "agent") {
			try {
				const parsed = parseFrontmatter(buffer.toString("utf8"), target);
				const id = path.basename(target, ".md");
				assertAgentSpecPolicy(
					normalizeAgentSpec(
						parseAgentRecipeSchema({
							id,
							source: scope === "project" ? "project" : "user",
							filepath: target,
							...parsed,
						}),
					),
				);
			} catch (error) {
				diagnostics.push({ type: "error", message: error instanceof Error ? error.message : String(error), path: target });
				continue;
			}
		}
		if (entry.type === "settings") {
			diagnostics.push(...settingsPlan(buffer, options));
			actions.push({ action: "settings", type: entry.type, scope, path: target });
			continue;
		}
		if (existsSync(target)) {
			const same = sha256Hex(readFileSync(target)) === entry.sha256;
			if (same) {
				actions.push({ action: "skip", type: entry.type, scope, path: target });
			} else if (options.force) {
				actions.push({ action: "overwrite", type: entry.type, scope, path: target });
			} else {
				diagnostics.push({ type: "conflict", message: `destination already exists with different content`, path: target });
				actions.push({ action: "skip", type: entry.type, scope, path: target });
			}
			continue;
		}
		actions.push({ action: "write", type: entry.type, scope, path: target });
	}
	const extensions = prepareExtensionPackages(preflight.targets, options);
	diagnostics.push(...extensions.diagnostics);
	return { archive, actions, diagnostics, targets: preflight.targets, extensionPackages: extensions.packages };
}

function publicImportPlan(prepared: ShareImportPreparedPlan, recovery?: ShareImportRecovery): ShareImportPlan {
	return {
		archive: prepared.archive,
		actions: prepared.actions,
		diagnostics: prepared.diagnostics,
		...(recovery ? { recovery } : {}),
	};
}

export function planShareImport(filePath: string, options: ShareImportOptions = {}): ShareImportPlan {
	return publicImportPlan(prepareShareImport(filePath, options));
}

function mergeSettingsFragment(buffer: Buffer, write: (mutate: SettingsMutator) => void = updateSettings): string {
	const parsed = normalizedSettingsFragment(parseYaml(buffer.toString("utf8")) as unknown);
	// Single-writer rule: the merge goes through config.update (or updateSettings in CLI)
	// with lock + strict re-validation, so an invalid fragment throws here instead of landing on
	// disk. No backup sidecar: settings.yaml is machine-owned and versioned by
	// the importer's own plan/diagnostics flow.
	write((settings) => {
		const next = settings as unknown as Record<string, unknown>;
		for (const key of SETTINGS_FRAGMENT_ROOTS) {
			if (Object.hasOwn(parsed, key)) next[key] = mergeFragmentValue(next[key], parsed[key]);
		}
	});
	return settingsPath();
}

export function importShareArchive(filePath: string, options: ShareImportOptions = {}): ShareImportPlan {
	const prepared = prepareShareImport(filePath, options);
	const plan = publicImportPlan(prepared);
	if (!prepared.archive || options.dryRun) return plan;
	if (prepared.diagnostics.some((diag) => diag.type === "error" || diag.type === "conflict")) return plan;
	const written: string[] = [];
	const backups: string[] = [];
	const rememberWrite = (result: SafeResourceWriteResult): void => {
		if (!written.includes(result.path)) written.push(result.path);
		if (result.backupPath && !backups.includes(result.backupPath)) backups.push(result.backupPath);
	};
	let failed: string | undefined;
	try {
		for (const extensionPackage of prepared.extensionPackages) {
			if (!extensionPackage.install) continue;
			const cwd = path.resolve(options.cwd ?? process.cwd());
			failed = path.join(extensionBaseDir(extensionPackage.scope, cwd), extensionPackage.id);
			const result = withStagedExtensionPackage(extensionPackage, (root) =>
				installExtension(root, {
					lifecycle: { operation: "share-import", source: path.resolve(filePath) },
					cwd,
					scope: extensionPackage.scope,
					expectedEnvelopeDigest: extensionPackage.envelopeDigest,
					// The staging directory is removed on return; the record keeps the archive it came from.
					source: path.resolve(filePath),
					...(options.force !== undefined ? { force: options.force } : {}),
				}),
			);
			for (const backup of [result.recovery?.stateBackup, result.recovery?.packageBackup]) {
				if (backup && !backups.includes(backup)) backups.push(backup);
			}
			const errors = result.diagnostics.filter((diagnostic) => diagnostic.type === "error");
			if (!result.extension || errors.length > 0) {
				throw new Error(errors.map((diagnostic) => diagnostic.message).join("; ") || "canonical install failed");
			}
			if (result.extension.provenance?.contentDigest !== extensionPackage.contentDigest) {
				throw new Error(`canonical install digest mismatch for extension ${extensionPackage.id}`);
			}
			for (const diagnostic of result.diagnostics) {
				prepared.diagnostics.push({
					type: "warning",
					message: diagnostic.message,
					...(diagnostic.path ? { path: diagnostic.path } : {}),
				});
			}
			if (!written.includes(result.extension.rootPath)) written.push(result.extension.rootPath);
			failed = undefined;
		}
		for (let index = 0; index < prepared.targets.length; index += 1) {
			const targetInfo = prepared.targets[index];
			const action = prepared.actions[index];
			if (
				!targetInfo ||
				!action ||
				action.action === "skip" ||
				targetInfo.entry.type === "extension" ||
				(targetInfo.entry.type === "project-context" && targetInfo.entry.relativePath !== IMPORTABLE_CONTEXT_FILE)
			)
				continue;
			failed = targetInfo.target;
			// The plan was built before any write; a link planted since then must not redirect this one.
			const moved = validateRealPathContainment(targetInfo.entry, targetInfo.target, targetInfo.containmentRoot);
			if (moved) throw new Error(moved.message);
			if (targetInfo.entry.type === "settings") {
				const path = mergeSettingsFragment(targetInfo.buffer, options.writeSettings);
				if (!written.includes(path)) written.push(path);
				recordLifecycleReceipt({
					operation: "share-import",
					kind: "settings",
					id: targetInfo.entry.relativePath,
					version: null,
					contentDigest: sha256Hex(targetInfo.buffer),
					envelopeDigest: null,
					scope: targetInfo.scope,
					source: filePath,
				});
				failed = undefined;
				continue;
			}
			rememberWrite(
				safeResourceWrite(targetInfo.target, targetInfo.buffer, {
					backup: action.action === "overwrite",
				}),
			);
			recordLifecycleReceipt({
				operation: "share-import",
				kind: targetInfo.entry.type,
				id: targetInfo.entry.relativePath,
				version: null,
				contentDigest: sha256Hex(targetInfo.buffer),
				envelopeDigest: null,
				scope: targetInfo.scope,
				source: path.resolve(filePath),
			});
			failed = undefined;
		}
		return publicImportPlan(prepared, backups.length > 0 ? { written, backups } : undefined);
	} catch (err) {
		if (failed) {
			const expectedBackup = safeResourceBackupPath(failed);
			if (existsSync(expectedBackup) && !backups.includes(expectedBackup)) backups.push(expectedBackup);
		}
		const reason = err instanceof Error ? err.message : String(err);
		const recovery: ShareImportRecovery = {
			written,
			backups,
			...(failed ? { failed } : {}),
		};
		return publicImportPlan(
			{
				...prepared,
				diagnostics: [
					...prepared.diagnostics,
					{
						type: "error",
						message: `archive import failed${failed ? ` while importing ${failed}` : ""}: ${reason}`,
						...(failed ? { path: failed } : {}),
					},
				],
			},
			recovery,
		);
	}
}
