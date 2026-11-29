// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { existsSync, readdirSync, realpathSync, statSync } from "node:fs";
import path from "node:path";
import { sha256Hex } from "../../core/hash.js";
import { isSameOrDescendant } from "../../core/path-containment.js";
import { isPluginId } from "../../core/plugin-id.js";
import { isRecord } from "../../core/type-guards.js";
import { evaluatePancodeCompatibility, isSemanticVersion } from "../extensions/compatibility.js";
import {
	type HubRequirementRef,
	isHubComponentKind,
	isHubKind,
	isPackRequirementRef,
	parseSkillTriggerTarget,
	SKILL_TRIGGER_LIMITS,
	type SkillTriggerTarget,
} from "./hub-types.js";
import { isProjectFolderName, PLUGIN_EXTENSION_KEY, pluginContentDigestWithCapture } from "./integrity.js";
import type {
	PancodePluginConfiguration,
	PluginBoardView,
	PluginCandidate,
	PluginComponent,
	PluginComponentKind,
	PluginDiagnostic,
	PluginManifest,
	PluginResourceKind,
	PluginResources,
} from "./types.js";

export const PLUGIN_SCHEMA = "https://agent-plugins.org/schemas/1.0.0/plugin.schema.json";
export { PLUGIN_EXTENSION_KEY };
export const PLUGIN_RESOURCE_KINDS: readonly PluginResourceKind[] = ["skills", "prompts", "agents", "playbooks"];
const COMPONENT_KINDS = new Set(["prompt", "agent", "skill", "playbook", "script", "resource", "tool"]);
const ROOT_KEYS = new Set([
	"$schema",
	"name",
	"version",
	"description",
	"author",
	"homepage",
	"repository",
	"license",
	"keywords",
	"extensions",
]);

/** Resolve a declared file or directory against the canonical installed root. */
export function pluginResourcePath(root: string, value: string, allowRoot = false): string {
	if (!value || value.includes("\\") || path.isAbsolute(value))
		throw new Error(`plugin path must be relative: ${value}`);
	const lexicalRoot = path.resolve(root);
	const lexical = path.resolve(lexicalRoot, value);
	if ((!allowRoot && lexical === lexicalRoot) || !isSameOrDescendant(lexical, lexicalRoot))
		throw new Error(`plugin path escapes root: ${value}`);
	const canonicalRoot = realpathSync(lexicalRoot);
	const canonical = realpathSync(lexical);
	if (!isSameOrDescendant(canonical, canonicalRoot) || (!allowRoot && canonical === canonicalRoot))
		throw new Error(`plugin path escapes through a symbolic link: ${value}`);
	return canonical;
}

function requireKeys(value: Record<string, unknown>, allowed: ReadonlySet<string>, label: string): void {
	for (const key of Object.keys(value)) if (!allowed.has(key)) throw new Error(`unknown ${label} key '${key}'`);
}

function components(value: unknown, root: string): PluginComponent[] {
	if (value === undefined) return [];
	if (!Array.isArray(value) || value.length > 1024)
		throw new Error("components must be an array of at most 1024 entries");
	const refs = new Map<string, PluginComponent>();
	for (const raw of value) {
		if (!isRecord(raw)) throw new Error("component must be an object");
		requireKeys(raw, new Set(["kind", "id", "path", "requires"]), "component");
		if (typeof raw.kind !== "string" || !COMPONENT_KINDS.has(raw.kind)) throw new Error("unsupported component kind");
		if (typeof raw.id !== "string" || raw.id.length > 80 || !/^[a-z0-9][a-z0-9._-]*$/u.test(raw.id))
			throw new Error("component id must be a stable lowercase identifier");
		if (typeof raw.path !== "string") throw new Error(`component ${raw.id} must have a relative path`);
		const file = pluginResourcePath(root, raw.path);
		if (!statSync(file).isFile()) throw new Error(`component ${raw.id} path must be a file`);
		if (raw.kind === "skill" && path.basename(file) !== "SKILL.md")
			throw new Error(`skill component ${raw.id} must point to SKILL.md`);
		if (
			raw.requires !== undefined &&
			(!Array.isArray(raw.requires) || raw.requires.some((ref) => typeof ref !== "string"))
		)
			throw new Error(`component ${raw.id} requires must be an array of component references`);
		const item: PluginComponent = {
			kind: raw.kind as PluginComponentKind,
			id: raw.id,
			path: raw.path,
			...(raw.requires !== undefined ? { requires: raw.requires as string[] } : {}),
		};
		const ref = `${item.kind}:${item.id}`;
		if (refs.has(ref)) throw new Error(`duplicate component reference: ${ref}`);
		refs.set(ref, item);
	}
	const visiting = new Set<string>();
	const visited = new Set<string>();
	const visit = (ref: string): void => {
		if (visiting.has(ref)) throw new Error(`component dependency cycle at ${ref}`);
		if (visited.has(ref)) return;
		const item = refs.get(ref);
		if (!item) throw new Error(`missing component reference: ${ref}`);
		visiting.add(ref);
		for (const dependency of item.requires ?? []) visit(dependency);
		visiting.delete(ref);
		visited.add(ref);
	};
	for (const ref of refs.keys()) visit(ref);
	return [...refs.values()];
}

/** Board views a plugin declares; at most this many per plugin. */
const BOARD_VIEWS_MAX = 8;
// biome-ignore lint/suspicious/noControlCharactersInRegex: A command word or title is plain text.
const CONTROL = /[\x00-\x1f\x7f-\x9f\u2028\u2029]/u;

function boardViews(value: unknown): { views: PluginBoardView[] } {
	if (!isRecord(value)) throw new Error("board must be an object");
	requireKeys(value, new Set(["views"]), "board");
	if (!Array.isArray(value.views) || value.views.length === 0 || value.views.length > BOARD_VIEWS_MAX)
		throw new Error(`board.views must be an array of 1 to ${BOARD_VIEWS_MAX} views`);
	const ids = new Set<string>();
	const views = value.views.map((raw, index): PluginBoardView => {
		const at = `board.views[${index}]`;
		if (!isRecord(raw)) throw new Error(`${at} must be an object`);
		requireKeys(raw, new Set(["id", "title", "command", "refresh"]), at);
		if (typeof raw.id !== "string" || raw.id.length > 40 || !/^[a-z0-9][a-z0-9-]*$/u.test(raw.id))
			throw new Error(`${at}.id must be a lowercase identifier of at most 40 characters`);
		if (ids.has(raw.id)) throw new Error(`duplicate board view id: ${raw.id}`);
		ids.add(raw.id);
		if (
			typeof raw.title !== "string" ||
			raw.title.trim().length === 0 ||
			raw.title.length > 60 ||
			CONTROL.test(raw.title)
		)
			throw new Error(`${at}.title must be plain text of 1 to 60 characters`);
		const command = raw.command;
		if (
			!Array.isArray(command) ||
			command.length === 0 ||
			command.length > 32 ||
			command.some((word) => typeof word !== "string" || word.length === 0 || word.length > 400 || CONTROL.test(word))
		)
			throw new Error(`${at}.command must be an argv of 1 to 32 plain strings`);
		const program = command[0] as string;
		if (path.isAbsolute(program) || program.includes("\\") || program.split("/").some((part) => part === ".."))
			throw new Error(`${at}.command[0] must be a program name or a workspace-relative path`);
		if (raw.refresh !== undefined && raw.refresh !== "turn" && raw.refresh !== "manual")
			throw new Error(`${at}.refresh must be turn or manual`);
		return { id: raw.id, title: raw.title, command: command as string[], refresh: raw.refresh ?? "turn" };
	});
	return { views };
}

/** The packs a package needs installed beside it, each refusal naming the entry and why. */
function packRequirements(value: unknown, name: string): void {
	const at = `extensions["${PLUGIN_EXTENSION_KEY}"].requires`;
	if (!Array.isArray(value)) throw new Error(`${at} must be a list of plugin:<name> or skill:<name> references`);
	value.forEach((ref: unknown, index) => {
		if (!isPackRequirementRef(ref))
			throw new Error(`${at}[${index}]: ${JSON.stringify(ref)} is not a plugin:<name> or skill:<name> reference`);
		// Plugins and skills share one install directory per scope, so either kind under this name is this pack.
		if (ref.slice(ref.indexOf(":") + 1) === name) throw new Error(`${at}[${index}]: ${ref} names this pack itself`);
		if (value.indexOf(ref) !== index) throw new Error(`${at}[${index}]: ${ref} is listed twice`);
	});
}

/** Trigger phrases this pack adds to skills of the packs it requires, each refusal naming the key and why. */
function addedSkillTriggers(value: unknown, requires: ReadonlyArray<string>): Record<SkillTriggerTarget, string[]> {
	const at = `extensions["${PLUGIN_EXTENSION_KEY}"].skillTriggers`;
	if (!isRecord(value)) throw new Error(`${at} must map <kind>:<pack>/<skill> to a list of phrases`);
	const entries = Object.entries(value);
	if (entries.length > SKILL_TRIGGER_LIMITS.targets)
		throw new Error(`${at} names ${entries.length} skills; at most ${SKILL_TRIGGER_LIMITS.targets}`);
	const out: Record<SkillTriggerTarget, string[]> = {};
	for (const [key, phrases] of entries) {
		const where = `${at}[${JSON.stringify(key)}]`;
		const target = parseSkillTriggerTarget(key);
		if (!target) throw new Error(`${where}: the key is not <plugin|skill>:<pack>/<skill>`);
		if (!requires.includes(target.pack)) throw new Error(`${where}: ${target.pack} is not in requires`);
		if (!Array.isArray(phrases) || phrases.length === 0 || phrases.length > SKILL_TRIGGER_LIMITS.phrases)
			throw new Error(`${where}: must list 1 to ${SKILL_TRIGGER_LIMITS.phrases} phrases`);
		const trimmed = phrases.map((phrase: unknown, index) => {
			const text = typeof phrase === "string" ? phrase.trim() : "";
			if (text.length === 0 || text.length > SKILL_TRIGGER_LIMITS.phraseLength)
				throw new Error(`${where}[${index}]: a phrase is 1 to ${SKILL_TRIGGER_LIMITS.phraseLength} characters of text`);
			return text;
		});
		const repeated = trimmed.find((phrase, index) => trimmed.indexOf(phrase) !== index);
		if (repeated !== undefined) throw new Error(`${where}: ${JSON.stringify(repeated)} is listed twice`);
		out[key as SkillTriggerTarget] = trimmed;
	}
	return out;
}

function pancodeConfiguration(value: unknown, root: string, name: string): PancodePluginConfiguration {
	if (value !== undefined && !isRecord(value)) throw new Error(`${PLUGIN_EXTENSION_KEY} must be an object`);
	const raw: Record<string, unknown> = value ?? {};
	requireKeys(
		raw,
		new Set([
			"manifestVersion",
			"kind",
			"requires",
			"skillTriggers",
			"compatibility",
			"project",
			"board",
			"resources",
			"components",
		]),
		PLUGIN_EXTENSION_KEY,
	);
	if (value !== undefined && raw.manifestVersion !== 1) throw new Error("PanCode plugin manifestVersion must be 1");
	const kind = raw.kind ?? "plugin";
	if (!isHubKind(kind) || kind === "extension") throw new Error("package kind must be plugin or skill");
	if (raw.requires !== undefined) packRequirements(raw.requires, name);
	const skillTriggers =
		raw.skillTriggers === undefined
			? undefined
			: addedSkillTriggers(raw.skillTriggers, (raw.requires as string[] | undefined) ?? []);
	let compatibility: PancodePluginConfiguration["compatibility"];
	if (raw.compatibility !== undefined) {
		if (!isRecord(raw.compatibility)) throw new Error("compatibility must be an object");
		requireKeys(raw.compatibility, new Set(["pancode"]), "compatibility");
		if (
			raw.compatibility.pancode !== undefined &&
			(typeof raw.compatibility.pancode !== "string" ||
				!evaluatePancodeCompatibility(raw.compatibility.pancode).rangeValid)
		)
			throw new Error("compatibility.pancode must be a valid SemVer range");
		compatibility = raw.compatibility as { pancode?: string };
	}
	const resources: PluginResources = {};
	if (existsSync(path.join(root, "skills"))) resources.skills = "skills";
	if (raw.resources !== undefined) {
		if (!isRecord(raw.resources)) throw new Error("resources must be an object");
		requireKeys(raw.resources, new Set(PLUGIN_RESOURCE_KINDS), "resources");
		for (const kind of PLUGIN_RESOURCE_KINDS) {
			const resource = raw.resources[kind];
			if (resource === undefined) continue;
			if (typeof resource !== "string") throw new Error(`resources.${kind} must be a relative directory`);
			resources[kind] = resource;
		}
	}
	for (const [resourceKind, relative] of Object.entries(resources)) {
		const full = pluginResourcePath(root, relative, kind === "skill" && relative === ".");
		if (!statSync(full).isDirectory()) throw new Error(`resources.${resourceKind} must be a directory`);
		if (
			resourceKind === "skills" &&
			relative !== "." &&
			path.resolve(root, relative) !== path.join(path.resolve(root), "skills")
		)
			throw new Error("portable skills must use the root skills directory");
	}
	let project: PancodePluginConfiguration["project"];
	if (raw.project !== undefined) {
		if (kind !== "plugin") throw new Error("only a plugin package may declare a project folder");
		if (!isRecord(raw.project)) throw new Error("project must be an object");
		requireKeys(raw.project, new Set(["path", "sha256", "pancode"]), "project");
		const { path: folder, sha256, pancode } = raw.project;
		if (typeof folder !== "string" || !isProjectFolderName(folder))
			throw new Error("project.path must name one top-level folder of the package");
		if (typeof sha256 !== "string" || !/^[0-9a-f]{64}$/.test(sha256))
			throw new Error("project.sha256 must be a lowercase SHA-256 hex digest");
		if (Object.values(resources).some((resource) => resource.split(/[\\/]/u)[0] === folder))
			throw new Error("project.path must not hold a resource directory");
		if (
			pancode !== undefined &&
			(typeof pancode !== "string" ||
				path.isAbsolute(pancode) ||
				pancode.split(/[\\/]/u).some((part) => part === ".." || part === "" || part === "."))
		)
			throw new Error("project.pancode must name a folder inside the project folder");
		project = { path: folder, sha256, ...(pancode !== undefined ? { pancode } : {}) };
	}
	let board: PancodePluginConfiguration["board"];
	if (raw.board !== undefined) {
		if (kind !== "plugin") throw new Error("only a plugin package may declare board views");
		board = boardViews(raw.board);
	}
	const inventory = components(raw.components, root);
	const componentRoots: Partial<Record<PluginComponentKind, PluginResourceKind>> = {
		prompt: "prompts",
		agent: "agents",
		skill: "skills",
		playbook: "playbooks",
	};
	for (const item of inventory) {
		const resourceKind = componentRoots[item.kind];
		if (!resourceKind) continue;
		const resource = resources[resourceKind];
		const resourceRoot = resource ? pluginResourcePath(root, resource, kind === "skill" && resource === ".") : undefined;
		if (resourceRoot === undefined || !isSameOrDescendant(pluginResourcePath(root, item.path), resourceRoot))
			throw new Error(`component ${item.kind}:${item.id} is outside its declared resource root`);
	}
	if (kind !== "plugin") {
		const publicItems = inventory.filter((item) => isHubComponentKind(item.kind));
		if (publicItems.length !== 1 || publicItems[0]?.kind !== kind)
			throw new Error(`a ${kind} package must declare exactly one public ${kind} component`);
		if (Object.keys(resources).some((resource) => resource !== `${kind}s`))
			throw new Error(`a ${kind} package may only declare its ${kind}s resource root`);
		const resource = resources[`${kind}s` as PluginResourceKind];
		if (!resource) throw new Error(`a ${kind} package must declare its resource root`);
		const discovered: string[] = [];
		const scan = (directory: string, ancestors: Set<string>): void => {
			const canonical = realpathSync(directory);
			if (ancestors.has(canonical)) throw new Error("cyclic package resource directory");
			const visited = new Set([...ancestors, canonical]);
			for (const item of readdirSync(directory)) {
				const file = path.join(directory, item);
				if (statSync(file).isDirectory()) scan(file, visited);
				else if (kind === "skill" ? item === "SKILL.md" : item.endsWith(".md")) discovered.push(file);
			}
		};
		scan(pluginResourcePath(root, resource, kind === "skill" && resource === "."), new Set());
		const declared = publicItems[0];
		if (
			discovered.length !== 1 ||
			!declared ||
			path.resolve(discovered[0] as string) !== pluginResourcePath(root, declared.path)
		)
			throw new Error(`a ${kind} package must expose only its declared ${kind} file`);
	}
	return {
		manifestVersion: 1,
		kind,
		resources,
		components: inventory,
		...(raw.requires ? { requires: raw.requires as HubRequirementRef[] } : {}),
		...(compatibility ? { compatibility } : {}),
		...(project ? { project } : {}),
		...(board ? { board } : {}),
		...(skillTriggers ? { skillTriggers } : {}),
	};
}

export function parsePluginManifest(raw: string, root: string): PluginManifest {
	const value: unknown = JSON.parse(raw);
	if (!isRecord(value)) throw new Error("plugin manifest must be an object");
	requireKeys(value, ROOT_KEYS, "plugin manifest");
	if (value.$schema !== PLUGIN_SCHEMA) throw new Error(`plugin $schema must be ${PLUGIN_SCHEMA}`);
	if (typeof value.name !== "string" || !isPluginId(value.name))
		throw new Error("plugin name must be a portable identifier of 1 to 64 characters and may not be state.json");
	for (const field of ["version", "description", "homepage", "repository", "license"]) {
		if (value[field] !== undefined && typeof value[field] !== "string") throw new Error(`${field} must be a string`);
	}
	if (!isSemanticVersion(value.version))
		throw new Error("package version must be an explicit Semantic Version (for example 1.0.0)");
	if (value.author !== undefined) {
		if (!isRecord(value.author)) throw new Error("author must be an object");
		requireKeys(value.author, new Set(["name", "email", "url"]), "author");
		if (Object.values(value.author).some((field) => typeof field !== "string"))
			throw new Error("author fields must be strings");
	}
	if (
		value.keywords !== undefined &&
		(!Array.isArray(value.keywords) || value.keywords.some((field) => typeof field !== "string"))
	)
		throw new Error("keywords must be an array of strings");
	if (
		value.extensions !== undefined &&
		(!isRecord(value.extensions) || Object.values(value.extensions).some((field) => !isRecord(field)))
	)
		throw new Error("extensions must contain namespaced objects");
	const extensions = value.extensions as Record<string, Record<string, unknown>> | undefined;
	const pancode = pancodeConfiguration(extensions?.[PLUGIN_EXTENSION_KEY], root, value.name);
	return { ...(value as unknown as Omit<PluginManifest, "pancode">), pancode };
}

/** Hash once, then parse the exact manifest bytes covered by that digest. */
export function readPluginManifest(root: string): PluginCandidate {
	const resolved = path.resolve(root);
	const manifestPath = path.join(resolved, "plugin.json");
	const diagnostics: PluginDiagnostic[] = [];
	try {
		if (existsSync(path.join(resolved, "state.json")))
			throw new Error("root state.json is reserved for plugin installation state");
		const digest = pluginContentDigestWithCapture(resolved, { capture: ["plugin.json"] });
		const bytes = digest.captured.get("plugin.json");
		if (!bytes) throw new Error("plugin.json must be a regular file at the plugin root");
		const manifest = parsePluginManifest(bytes.toString("utf8"), resolved);
		if (existsSync(path.join(resolved, "mcp.json")))
			diagnostics.push({
				type: "warning",
				message:
					"MCP servers in mcp.json become plugin-scope declarations once the plugin is installed and enabled; none runs until the operator trusts it with pancode mcp trust <id>",
				path: path.join(resolved, "mcp.json"),
			});
		return {
			path: resolved,
			manifestPath,
			manifest,
			valid: true,
			diagnostics,
			contentDigest: digest.digest,
			manifestDigest: sha256Hex(bytes),
		};
	} catch (error) {
		diagnostics.push({
			type: "error",
			message: error instanceof Error ? error.message : String(error),
			path: manifestPath,
		});
		return { path: resolved, manifestPath, valid: false, diagnostics };
	}
}
