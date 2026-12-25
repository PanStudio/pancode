// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { YAMLParseError } from "yaml";
import { INTEROP_REVIEW, interopAgentKind } from "../../core/interop-agents.js";
import { makeDirectorySync } from "../../core/make-directory.js";
import { resolvePackageRoot } from "../../core/package-root.js";
import { pancodeProjectRoot } from "../../core/project-root.js";
import { shellJoin } from "../../core/shell-quote.js";
import { ToolNames } from "../../core/tool-names.js";
import { pancodeConfigPath } from "../../core/xdg.js";
import { sanitizeMultilineDisplayText } from "../../lib/call-target/call-target.js";
import { isSecretArgKey, redactSecretString, redactUrlCredentials } from "../../lib/secrets/redaction.js";
import { withFrontmatterCache } from "../agents/index.js";
import { validateHubPack } from "../hub/hub-validation.js";
import { loadPromptTemplates } from "../hub/prompts/loader.js";
import { bareSkillIdentity, bareSkillManifest } from "../hub/skills/bare-skill.js";
import { normalizedSkillHash } from "../hub/skills/content-hash.js";
import { loadSkills } from "../hub/skills/loader.js";
import { mcpOriginOf } from "../mcp/index.js";
import {
	installHubPack,
	listInstalledPlugins,
	observePluginCopy,
	PLUGIN_EXTENSION_KEY,
	PLUGIN_SCHEMA,
	passDerived,
	pluginBaseDir,
	readPluginManifest,
} from "../plugins/index.js";
import type { ForeignPackFormat, InstalledPlugin, PluginExpectedCopy, PluginOrigin } from "../plugins/types.js";
import {
	convertedResource,
	detectForeignPlugin,
	type ForeignPluginDetection,
	type ForeignResourceOutcome,
	projectForeignPlugin,
} from "./foreign.js";
import {
	applyHookAdoption,
	hookDestinationConflict,
	mapForeignHooks,
	type PortedHookDeclaration,
} from "./hooks-adopt.js";
import { applyInstructionsAdoption, planInstructionsAdoption } from "./instructions-adopt.js";
import { inventoryText } from "./inventory.js";
import { type AdoptedMcpServer, applyMcpAdoption, mapForeignMcpServer, mcpDestinationConflict } from "./mcp-adopt.js";
import {
	digest,
	parsePromptSource,
	projectAgent,
	projectPrompt,
	projectSkill,
	prose,
	reviewFingerprint,
	safeName,
	tree,
} from "./projection.js";
import type { InteropAgentId, InteropInventory, InteropInventoryItem } from "./types.js";

export const ADOPTION_KINDS = ["skill", "agent", "prompt", "plugin", "mcp", "hook", "instructions"] as const;
export type AdoptionKind = (typeof ADOPTION_KINDS)[number];
/** Whether an inventory kind has an adoption path; the rest are listed with the reason they are not migrated. */
export function isAdoptableKind(kind: string): kind is AdoptionKind {
	return (ADOPTION_KINDS as ReadonlyArray<string>).includes(kind);
}
export interface InteropAdoptionEntry extends Partial<Omit<PreparedAdoption, "note" | "version" | "files">> {
	item: InteropInventoryItem;
	action: "install" | "skip";
	reason: string;
	recommendation?: string;
	/** Effective cross-host usage count for a recommended entry; ephemeral review metadata. */
	recommendedUses?: number;
	contextLimited?: true;
	sourceChanged?: true;
	replacement?: { copy: PluginExpectedCopy; files: Readonly<Record<string, string>> };
	alsoFrom?: InteropAgentId[];
	alternatives?: Array<{ host: InteropAgentId; entry: InteropAdoptionEntry }>;
	/** A skip because PanCode already holds this content, so the item is adopted rather than awaiting review. */
	installed?: true;
	destination?: string;
	digest?: string;
	/** Wording in an instruction file that costs tokens on current models; shown for review and never acted on. */
	wording?: string[];
	/** Raw source-tree or file fingerprint captured at plan time so apply refuses any source drift. */
	reviewFingerprint?: string;
	/** Immutable bytes reviewed by the operator. Never serialized by the CLI. */
	files?: Readonly<Record<string, string>>;
	/** The reviewed MCP server; its env values are never serialized or printed, only its keys. */
	server?: AdoptedMcpServer;
	/** One command per approval, even for several commands on the same event. */
	hooks?: [PortedHookDeclaration];
}
export interface InteropAdoptionPlan {
	host: InteropAgentId;
	cwd: string;
	scope: "user" | "project";
	entries: InteropAdoptionEntry[];
}
export interface PreparedAdoption {
	id: string;
	version: string;
	files: Record<string, string>;
	note: string;
	omitted: string[];
	requirements: string[];
	format?: ForeignPackFormat;
	outcomes?: ForeignResourceOutcome[];
	unsupported?: string[];
}
/** Portable data-only projection shared by local adoption and explicit import. */
function preparePortablePackage(root: string): PreparedAdoption {
	const candidate = readPluginManifest(root);
	if (!candidate.valid || !candidate.manifest)
		throw new Error(
			`Not adoptable: invalid portable root plugin.json (${candidate.diagnostics.map((d) => d.message).join("; ")}).`,
		);
	const manifest = candidate.manifest;
	const omitted: string[] = [];
	// Do not silently change the meaning of portable packages by removing dependencies.
	const files = tree(root, true, omitted);
	const raw = JSON.parse(files["plugin.json"] ?? "{}") as Record<string, unknown>;
	const resources = Object.fromEntries(
		Object.entries(manifest.pancode.resources).filter(([key]) => ["skills", "agents", "prompts"].includes(key)),
	);
	const components = manifest.pancode.components.filter(
		(component) =>
			["skill", "agent", "prompt", "resource"].includes(component.kind) && files[component.path] !== undefined,
	);
	const retained = new Set(components.map((component) => `${component.kind}:${component.id}`));
	if (components.some((component) => component.requires?.some((ref) => !retained.has(ref))))
		throw new Error("Not adoptable: retained resources require omitted executable components.");
	// Preserve the declared package kind; a kind whose only public component is dropped is not a useful plugin.
	const kind = manifest.pancode.kind ?? "plugin";
	if (kind !== "plugin" && kind !== "skill")
		throw new Error(
			`Not adoptable: ${kind} packages have no data-only projection; install them through the hub instead.`,
		);
	if (kind !== "plugin" && !components.some((component) => component.kind === kind))
		throw new Error(`Not adoptable: the ${kind} package's public ${kind} component is not projectable.`);
	// The portable skills/ convention needs no PanCode component graph. Enumerate
	// through the shared readers so implicit components and actual runtime names
	// get the same checks as explicitly declared components.
	const validation = withFrontmatterCache(() => validateHubPack(root), true);
	if (!validation.valid)
		throw new Error(
			`Not adoptable: invalid component content (${validation.validation.diagnostics
				.filter((item) => item.severity === "error")
				.map((item) => item.message)
				.join("; ")}).`,
		);
	const adoptable = validation.validation.resources.filter(
		(resource) => ["skill", "agent", "prompt"].includes(resource.kind) && files[resource.path] !== undefined,
	);
	if (adoptable.length === 0)
		throw new Error("Not adoptable: the portable package has no supported data-only components.");
	// Retained component text that names an omitted companion cannot be claimed working.
	const outcomes: ForeignResourceOutcome[] = [];
	for (const resource of adoptable) {
		const component = components.find((item) => item.kind === resource.kind && item.path === resource.path);
		// A root SKILL.md owns the whole package as its companion scope.
		const skillDir = resource.kind === "skill" ? path.posix.dirname(resource.path) : undefined;
		const dir = skillDir === undefined ? undefined : skillDir === "." ? "" : `${skillDir}/`;
		const texts = Object.entries(files)
			.filter(([file]) => file !== "plugin.json" && (dir === undefined ? file === resource.path : file.startsWith(dir)))
			.map(([, text]) => text);
		// Own companions match by package path or basename; shared assets elsewhere only by explicit package path.
		const needed = omitted.filter((file) => {
			const own = dir !== undefined && file.startsWith(dir);
			const base = path.posix.basename(file);
			return texts.some((text) => text.includes(file) || (own && base.includes(".") && text.includes(base)));
		});
		if (needed.length)
			throw new Error(
				`Not adoptable: ${resource.kind} ${resource.name} references omitted companions (${needed.join(", ")}); the data-only import cannot claim it works. Use hub install for script-bearing packages.`,
			);
		outcomes.push({
			kind: resource.kind as ForeignResourceOutcome["kind"],
			name: resource.name,
			source: resource.path,
			status: "converted",
			...(component ? { id: component.id } : {}),
			destination: resource.path,
		});
	}
	raw.extensions = {
		[PLUGIN_EXTENSION_KEY]: {
			manifestVersion: 1,
			...(kind !== "plugin" ? { kind } : {}),
			...(manifest.pancode.requires ? { requires: manifest.pancode.requires } : {}),
			...(manifest.pancode.starters ? { starters: manifest.pancode.starters } : {}),
			resources,
			components,
			...(manifest.pancode.compatibility ? { compatibility: manifest.pancode.compatibility } : {}),
		},
	};
	files["plugin.json"] = JSON.stringify(raw, null, 2);
	return {
		id: manifest.name,
		version: manifest.version ?? "0.0.0",
		files,
		note:
			"Data-only portable projection; hooks, MCP, scripts, tools, playbooks and host settings are skipped. References to omitted files are unavailable.",
		omitted,
		requirements: [...(manifest.pancode.requires ?? [])],
		format: "portable",
		outcomes,
	};
}
/**
 * A bare skill directory projected into a one-skill package at the import
 * boundary. Import stays text only, so a skill whose instructions lean on a
 * script it would lose is refused here rather than landing hollow, and the
 * refusal names the route that keeps the script.
 */
function prepareBareSkillPackage(root: string): PreparedAdoption & { format: "agent-skill" } {
	const raw = inventoryText(path.join(root, "SKILL.md"));
	const identity = bareSkillIdentity(root, raw);
	const resource = projectSkill({ skillDir: root, fallbackName: identity.id, lenient: true });
	if (resource.requiredOmissions.length > 0)
		throw new Error(
			`Not adoptable as text: the instructions use ${resource.requiredOmissions.join(", ")}, which import never copies. To keep them, run \`pancode hub package <path>\` on a copy you have reviewed, then \`pancode hub install <path>\`.`,
		);
	return {
		id: resource.id,
		version: identity.version,
		files: {
			...resource.files,
			"plugin.json": bareSkillManifest({ ...identity, id: resource.id }, "skills", resource.componentPath),
		},
		note: [
			"Bare skill directory packaged as one text-only skill; tool lists, scripts and host settings are not imported.",
			...identity.notes,
		].join(" "),
		omitted: resource.omittedFiles,
		requirements: [],
		format: "agent-skill",
		outcomes: [convertedResource("skill", "SKILL.md", resource)],
		unsupported: [],
	};
}

export function preparePackage(root: string, detection: ForeignPluginDetection): PreparedAdoption {
	if (detection.format === "portable") return preparePortablePackage(root);
	if (detection.format === "agent-skill") return prepareBareSkillPackage(root);
	if (detection.format === "none") throw new Error(`Not adoptable: ${detection.diagnostics.join(" ")}`);
	const plugin = projectForeignPlugin({
		root,
		format: detection.format,
		...(detection.manifestPath ? { manifestPath: detection.manifestPath } : {}),
	});
	const { notes, manifestPath, description: _description, ...projection } = plugin;
	if (!projection.outcomes.some((outcome) => outcome.status === "converted"))
		throw new Error(
			`Not adoptable: no supported component converted from ${manifestPath}${
				projection.outcomes.length
					? ` (${projection.outcomes.map((o) => `${o.kind} ${o.name}: ${o.reason ?? "unsupported"}`).join("; ")})`
					: ""
			}.`,
		);
	return {
		...projection,
		note: `${detection.format === "claude-code" ? "Claude Code" : "Codex"} plugin normalized to a portable PanCode package; hooks, MCP, LSP, scripts and host settings are never activated.${
			notes.length ? ` ${notes.join(" ")}` : ""
		}`,
	};
}

function packageSourcePath(item: InteropInventoryItem): string {
	return item.kind === "skill" ? path.dirname(item.path) : item.path;
}

function prepared(item: InteropInventoryItem, host: InteropAgentId): PreparedAdoption {
	let value: PreparedAdoption;
	let manifest: { extensions?: Record<string, unknown>; [key: string]: unknown };
	if (item.kind === "plugin") {
		value = preparePackage(item.path, detectForeignPlugin(item.path));
		manifest = JSON.parse(value.files["plugin.json"] ?? "{}");
	} else {
		const id = safeName(`${host}-${item.kind}-${item.name}`);
		const plural = `${item.kind}s`;
		if (item.kind !== "skill" && item.kind !== "agent" && item.kind !== "prompt")
			throw new Error(`Cannot package ${item.kind} as text.`);
		const resource =
			item.kind === "skill"
				? projectSkill({ skillDir: path.dirname(item.path), fallbackName: item.name })
				: item.kind === "agent"
					? projectAgent({ file: item.path, name: item.name })
					: projectPrompt({ file: item.path, name: item.name });
		const component = { kind: item.kind, id: resource.id, path: resource.componentPath };
		const extension = {
			manifestVersion: 1,
			...(item.kind === "skill" ? { kind: "skill" } : {}),
			resources: { [plural]: plural },
			components: [component],
		};
		manifest = {
			$schema: PLUGIN_SCHEMA,
			name: id,
			version: "0.0.0",
			description: `Adopted ${item.kind} from ${host}`,
			extensions: { [PLUGIN_EXTENSION_KEY]: extension },
		};
		value = {
			id,
			version: "0.0.0",
			files: resource.files,
			note:
				item.kind === "agent"
					? "Persona copied into a read-only PanCode agent; host tools, permissions, model, hooks and skill bindings are omitted."
					: "Text only; foreign execution settings are not imported.",
			omitted: [],
			requirements: [],
		};
		if (resource.omittedFields.length) value.outcomes = [convertedResource(item.kind, item.path, resource)];
	}
	manifest.extensions = {
		...manifest.extensions,
		"dev.pancode.interop": {
			host,
			source: item.path,
			sourceScope: item.scope,
			untrusted: adoptedPackageTrust(item) === "foreign",
			...(value.format ? { format: value.format } : {}),
		},
	};
	value.files["plugin.json"] = `${JSON.stringify(manifest, null, 2)}\n`;
	return value;
}
/** Requirements must already be usable; adoption never expands the reviewed import set. */
export function vendorOf(format: PreparedAdoption["format"]): "claude-code" | "codex" | undefined {
	return format === "claude-code" || format === "codex" ? format : undefined;
}
export function unmetRequirements(
	requirements: ReadonlyArray<string>,
	cwd: string,
	scope: "user" | "project",
	/** When set, direct requirements came from vendor dependencies and need matching import provenance. */
	vendor?: "claude-code" | "codex",
): string[] {
	if (requirements.length === 0) return [];
	const available = new Map(
		listInstalledPlugins(cwd, { all: true, ...(scope === "user" ? { scope } : {}) })
			.filter((pkg) => pkg.loadable)
			.map((pkg) => [`${pkg.kind ?? "plugin"}:${pkg.id}`, pkg]),
	);
	const problems = new Set<string>();
	if (vendor)
		for (const ref of requirements) {
			const pkg = available.get(ref);
			if (!pkg) continue;
			const origin = pkg.origin;
			const provenance =
				typeof origin === "object" && (origin.kind === "import" || origin.kind === "interop") ? origin.format : undefined;
			if (provenance !== vendor)
				problems.add(
					`${ref} (installed package is not an imported ${vendor} plugin; a same-named native package does not satisfy a vendor dependency)`,
				);
		}
	const visiting = new Set<string>();
	const checked = new Set<string>();
	const visit = (ref: string): void => {
		if (visiting.has(ref)) {
			problems.add(`${ref} (dependency cycle)`);
			return;
		}
		if (checked.has(ref)) return;
		const dependency = available.get(ref);
		if (!dependency) {
			problems.add(`${ref} (missing, inactive, or unavailable in ${scope} scope)`);
			return;
		}
		visiting.add(ref);
		for (const nested of dependency.manifest?.pancode.requires ?? []) visit(nested);
		visiting.delete(ref);
		checked.add(ref);
	};
	for (const ref of requirements) visit(ref);
	return [...problems];
}

/** Only the source determines trust. Copying a repository file to user scope must never promote it. */
function adoptedPackageTrust(item: InteropInventoryItem): "trusted" | "foreign" {
	return item.scope === "user" ? "trusted" : "foreign";
}

function hookWhen(hook: PortedHookDeclaration): string {
	if (hook.on === "turn_start") return hook.once ? "at the first turn of a session" : "when you submit a prompt";
	if (hook.on === "turn_end") return "at the end of a turn";
	const what = Array.isArray(hook.tools)
		? hook.tools.length === 1 && hook.tools[0] === ToolNames.Bash
			? "commands"
			: `use of ${hook.tools.join(", ")}`
		: "each tool use";
	return `${hook.on === "before_tool" ? "before" : "after"} ${what}`;
}

export function adoptionSuccess(host: InteropAgentId, entry: InteropAdoptionEntry): string {
	const label = interopAgentKind(host)?.label ?? host;
	if (entry.hooks?.[0]) return `Added the ${label} hook that runs ${hookWhen(entry.hooks[0])}.`;
	const kind = entry.item.kind === "mcp" ? "server" : entry.item.kind;
	return `${entry.sourceChanged ? "Replaced" : "Added"} ${label} ${kind} ${safeDisplayLine(entry.item.name)}.`;
}

function digestWithoutManifest(files: Readonly<Record<string, string>>): string {
	const { "plugin.json": _manifest, ...resources } = files;
	return digest(resources);
}

function installedResources(cwd: string) {
	const installed = listInstalledPlugins(cwd, { all: true });
	const roots = (key: "skills" | "prompts" | "agents") => [
		{ path: path.join(pancodeConfigPath(), key), scope: "user" as const },
		{ path: path.join(pancodeProjectRoot(cwd, key), ".pancode", key), scope: "project" as const },
		...installed.flatMap((pkg) => {
			const dir = pkg.resources[key];
			return dir ? [{ path: path.join(pkg.rootPath, dir), rootPath: pkg.rootPath, scope: "package" as const }] : [];
		}),
	];
	const packs = path.join(resolvePackageRoot(), "hub", "packs");
	const [skills, bundled] = withFrontmatterCache(
		() =>
			[
				loadSkills({ cwd, roots: roots("skills") }).items,
				loadSkills({ cwd, roots: [{ path: packs, scope: "package" }] }).items,
			] as const,
		true,
	);
	const prompts = loadPromptTemplates({ cwd, roots: roots("prompts") }).items;
	const skillHashes = new Set(skills.map((skill) => skill.normalizedHash));
	const skillBodies = new Set(skills.map((skill) => textKey(skill.content)));
	const promptBodies = new Set(prompts.map((prompt) => textKey(prompt.content)));
	const agentDirs = [
		path.join(resolvePackageRoot(), "src", "domains", "agents", "builtins"),
		...roots("agents").map((root) => root.path),
	];
	const installedContent = new Set<string>();
	const bySource = new Map<string, { pkg: InstalledPlugin; hash: string }>();
	for (const pkg of installed) {
		try {
			const hash = digestWithoutManifest(tree(pkg.rootPath));
			installedContent.add(hash);
			if (pkg.origin?.kind === "interop") bySource.set(pkg.origin.source, { pkg, hash });
		} catch {
			// A native pack may contain executables and have no comparable text tree.
		}
	}
	return {
		installed,
		skillHashes,
		skillBodies,
		bundledSkills: new Set(bundled.flatMap((skill) => [`name:${skill.name}`, `body:${textKey(skill.content)}`])),
		promptBodies,
		installedContent,
		bySource,
		agentDirs,
		skillNames: new Set(skills.map((skill) => skill.name)),
		promptNames: new Set(prompts.map((prompt) => prompt.name)),
	};
}

export function textKey(body: string): string {
	return body.replaceAll("\r\n", "\n").trim();
}

export function planInteropAdoption(input: {
	host: InteropAgentId;
	inventory: InteropInventory;
	cwd?: string;
	scope?: "user" | "project";
	kind?: AdoptionKind;
	reviewUpdates?: boolean;
}): InteropAdoptionPlan {
	const cwd = path.resolve(input.cwd ?? process.cwd());
	const scope = input.scope ?? "user";
	const local = passDerived(`interop-installed\0${cwd}`, () => installedResources(cwd));
	const planned = new Set<string>();
	/** Source plugins PanCode already holds, so the resources they provide read as adopted too. */
	const adoptedPlugins = new Set<string>();
	const plan: InteropAdoptionPlan = { host: input.host, cwd, scope, entries: [] };
	for (const item of input.inventory.items) {
		const skip = (reason: string, installed = false): void => {
			plan.entries.push({ item, action: "skip", reason, ...(installed ? { installed: true as const } : {}) });
		};
		if (!isAdoptableKind(item.kind)) {
			skip(`Not adoptable: ${item.kind} is executable configuration or unsupported presentation data.`);
			continue;
		}
		if (input.kind && item.kind !== input.kind) {
			skip(`Excluded by --kind ${input.kind}.`);
			continue;
		}
		if (item.kind === "hook") {
			if (item.plugin) {
				skip("Declared by a plugin; plugin hooks are never activated by adoption.");
				continue;
			}
			const mapping = mapForeignHooks(item, input.host, cwd);
			if (!mapping.ok) {
				skip(mapping.reason);
				continue;
			}
			for (const ported of mapping.entries) {
				const key = `hook:${mapping.destination}:${ported.hook.id}`;
				const conflict = planned.has(key)
					? `Hook id ${ported.hook.id} is already planned from another source.`
					: hookDestinationConflict(ported.hook, mapping.destination);
				if (conflict !== null) {
					skip(conflict);
					continue;
				}
				planned.add(key);
				plan.entries.push({
					item,
					action: "install",
					id: ported.hook.id,
					destination: mapping.destination,
					digest: ported.digest,
					hooks: [ported.hook],
					reason: [
						`PanCode will run this command ${hookWhen(ported.hook)}.`,
						...(ported.hook.on === "before_tool" ? ["If it exits with 2, the tool use is blocked."] : []),
						...ported.notes,
						...(item.scope === "project"
							? ["It runs only after you approve the project file with pancode config trust hooks."]
							: []),
					].join(" "),
				});
			}
			if (mapping.notes.length > 0) skip(`Skipped hooks in ${item.name}: ${mapping.notes.join("; ")}.`);
			continue;
		}
		if (item.kind === "instructions") {
			const adoption = planInstructionsAdoption(item, input.host);
			if (!adoption.ok) {
				skip(adoption.reason);
				continue;
			}
			plan.entries.push({
				item,
				action: "install",
				id: `instructions:${item.name}`,
				destination: adoption.destination,
				digest: adoption.digest,
				files: { [item.name]: adoption.section },
				reason: adoption.replaces
					? "Replaces the section adopted earlier from this file in your user handbook."
					: "PanCode will add this section to your user handbook and load it every session.",
				...(adoption.notes.length ? { unsupported: adoption.notes } : {}),
				...(adoption.wording.length ? { wording: adoption.wording } : {}),
			});
			continue;
		}
		if (item.kind === "mcp") {
			if (item.plugin) {
				skip("Declared by a plugin; it arrives with that plugin's package, under plugin MCP trust.");
				continue;
			}
			if (item.scope === "user" && !existsSync(pancodeConfigPath())) {
				skip(`Run pancode configure first, then review ${item.name} with pancode interop adopt ${input.host} --kind mcp.`);
				continue;
			}
			const mapping = mapForeignMcpServer(item, cwd);
			if (!mapping.ok) {
				skip(mapping.reason);
				continue;
			}
			const { server, destination, digest, omittedFields } = mapping;
			const key = `mcp:${destination}:${server.id}`;
			const conflict = planned.has(key)
				? `Server id collision: ${server.id} is already planned from another source.`
				: mcpDestinationConflict(server, destination);
			if (conflict !== null) {
				skip(conflict);
				continue;
			}
			planned.add(key);
			const target = server.url === undefined ? "run the command" : "call the address";
			const notes = [`Adding this server lets PanCode ${target} above.`];
			if (server.url !== undefined && Object.keys(server.headerValues).length)
				notes.push("Secret header values stay in PanCode's private credential store.");
			notes.push(
				item.scope === "project"
					? `First approve it with pancode mcp trust ${server.id}.`
					: "Network access needs a separate grant.",
			);
			plan.entries.push({
				item,
				action: "install",
				id: server.id,
				destination,
				digest,
				server,
				reason: notes.join(" "),
				...(omittedFields.length ? { unsupported: omittedFields.map((f) => `field ${f}`) } : {}),
			});
			continue;
		}
		if (item.plugin && !input.kind && planned.has(item.plugin)) {
			skip("Provided by an installed or planned portable plugin.", adoptedPlugins.has(item.plugin));
			continue;
		}
		try {
			const previous = local.bySource.get(path.resolve(item.path));
			if (!previous && (item.kind === "skill" || item.kind === "prompt")) {
				const raw = inventoryText(item.path);
				const body = textKey((item.kind === "prompt" ? parsePromptSource(item.path, raw) : prose(raw)).body);
				if (!body) {
					skip("Empty resource body.");
					continue;
				}
				const present =
					item.kind === "skill"
						? local.skillHashes.has(normalizedSkillHash(raw)) || local.skillBodies.has(body)
						: local.promptBodies.has(body);
				if (present) {
					skip(`Already installed: same ${item.kind} content.`, true);
					continue;
				}
				if (
					item.kind === "skill" &&
					(local.bundledSkills.has(`name:${item.name}`) || local.bundledSkills.has(`body:${body}`))
				) {
					skip("PanCode already ships this skill in the hub.");
					continue;
				}
			}
			const value = prepared(item, input.host);
			const missing = unmetRequirements(value.requirements, cwd, scope, vendorOf(value.format));
			if (missing.length) {
				skip(
					`Unsatisfied package requirements: ${missing.join(", ")}. Install dependencies through the hub and review a new plan; no extra resources are imported.`,
				);
				continue;
			}
			const content = digestWithoutManifest(value.files);
			let replacement: InteropAdoptionEntry["replacement"];
			if (previous && previous.hash !== content) {
				const { pkg } = previous;
				if (
					!pkg.valid ||
					pkg.id !== value.id ||
					pkg.trust !== adoptedPackageTrust(item) ||
					pkg.origin?.kind !== "interop" ||
					pkg.origin.host !== input.host
				) {
					skip("The installed copy or its identity changed. Review it in the hub before removing it.");
					continue;
				}
				const copy = observePluginCopy(pkg.scope, pkg.id, cwd);
				if (copy.tree !== copy.recordedDigest || copy.tree !== pkg.provenance?.contentDigest) {
					skip("Your installed copy has changed. PanCode will not replace local edits.");
					continue;
				}
				if (!input.reviewUpdates || scope !== pkg.scope) {
					plan.entries.push({
						item,
						action: "skip",
						sourceChanged: true,
						reason: `The original changed after you imported it. Your copy is unchanged. Open ${INTEROP_REVIEW} in ${pkg.scope} scope to see both and replace it.`,
					});
					continue;
				}
				const files = tree(pkg.rootPath);
				if (digestWithoutManifest(files) !== previous.hash) {
					skip("Your copy changed during review. Open the review again.");
					continue;
				}
				replacement = { copy, files };
			} else if (
				item.kind === "plugin" &&
				local.installed.some((pkg) => pkg.id === value.id && pkg.version === value.version)
			) {
				planned.add(item.path);
				adoptedPlugins.add(item.path);
				skip("Already installed: same package id and version.", true);
				continue;
			} else if (local.installedContent.has(content)) {
				skip("Already installed: same content digest.", true);
				continue;
			} else if (
				(item.kind === "agent" && local.agentDirs.some((dir) => existsSync(path.join(dir, `${safeName(item.name)}.md`)))) ||
				(item.kind === "skill" && local.skillNames.has(item.name)) ||
				(item.kind === "prompt" && local.promptNames.has(safeName(item.name)))
			) {
				skip(`PanCode already has a ${item.kind} named ${item.name}; it will not be replaced.`);
				continue;
			}

			if (
				planned.has(value.id) ||
				(!replacement && local.installed.some((pkg) => pkg.id === value.id && pkg.scope === scope))
			) {
				skip("Package identifier collision; existing content will not be replaced.");
				continue;
			}
			const fingerprint = reviewFingerprint(packageSourcePath(item));
			planned.add(value.id);
			if (item.kind === "plugin") planned.add(item.path);
			const { note, version: _version, ...projected } = value;
			plan.entries.push({
				...projected,
				item,
				action: "install",
				destination: path.join(pluginBaseDir(scope, cwd), value.id),
				digest: digest(value.files),
				reviewFingerprint: fingerprint,
				reason: replacement ? "The original changed. Compare it with your installed copy before replacing it." : note,
				...(replacement ? { sourceChanged: true, replacement } : {}),
			});
		} catch (error) {
			const line = error instanceof YAMLParseError ? error.linePos?.[0]?.line : undefined;
			if (error instanceof YAMLParseError)
				skip(`This ${item.kind} file is damaged${line ? ` (line ${line + 1})` : ""}, so it was left out.`);
			else if (item.kind === "skill" && error instanceof Error && /executable|non-text/iu.test(error.message))
				skip("This skill contains a script or another non-text file. PanCode only imports text.");
			else skip(error instanceof Error ? error.message : String(error));
		}
	}
	return plan;
}
export function renderOutcomes(outcomes: ReadonlyArray<ForeignResourceOutcome> | undefined): string[] {
	return (outcomes ?? []).map((outcome) => {
		const detail = [
			...(outcome.omittedFields?.length ? [`omitted frontmatter: ${outcome.omittedFields.join(", ")}`] : []),
			...(outcome.omittedFiles?.length ? [`omitted files: ${outcome.omittedFiles.join(", ")}`] : []),
			...(outcome.reason ? [outcome.reason] : []),
		];
		return outcome.status === "converted"
			? `  CONVERT ${outcome.kind} ${outcome.name} -> ${outcome.destination}${detail.length ? ` (${detail.join("; ")})` : ""}`
			: `  UNSUPPORTED ${outcome.kind} ${outcome.name} (${outcome.source}): ${detail.join("; ")}`;
	});
}
function omittedSummary(files: ReadonlyArray<string>): string[] {
	if (files.length === 0) return [];
	const named = files.slice(0, 4).join(", ");
	const more = files.length > 4 ? `, and ${files.length - 4} more` : "";
	return [`  Leaves out ${plural(files.length, "file")} (executable, host-specific, or non-text): ${named}${more}`];
}

function skippedSummary(
	entries: ReadonlyArray<InteropAdoptionEntry>,
	plan: ReadonlyArray<InteropAdoptionEntry>,
): string[] {
	if (entries.length === 0) return [];
	const names = new Map(plan.filter((e) => e.item.kind === "plugin").map((e) => [e.item.path, e.item.name]));
	const groups = new Map<string, Map<string, number>>();
	for (const { item, reason } of entries) {
		const owner = item.plugin
			? (names.get(item.plugin) ?? path.basename(item.plugin))
			: item.kind === "plugin"
				? item.name
				: "";
		const key = owner ? `${owner}: ${reason}` : reason;
		const counts = groups.get(key) ?? new Map<string, number>();
		counts.set(item.kind, (counts.get(item.kind) ?? 0) + 1);
		groups.set(key, counts);
	}
	const lines = [`Not adopted: ${plural(entries.length, "resource")} (--verbose lists each one):`];
	for (const [reason, counts] of groups)
		lines.push(`  ${[...counts].map(([kind, n]) => plural(n, kind)).join(", ")}. ${reason}`);
	return lines;
}

function plural(count: number, noun: string): string {
	return `${count} ${noun}${count === 1 ? "" : "s"}`;
}

function safeDisplayLine(value: string): string {
	return sanitizeMultilineDisplayText(value, true).text.replace(/\n/g, "\\n");
}

/** Redact literal argument values, never a shell program or part of a command. */
export function publicMcpServer(server: AdoptedMcpServer) {
	const { id } = server;
	if (server.url !== undefined) {
		const url = redactUrlCredentials(server.url);
		return { id, url, masked: url !== server.url, headerNames: Object.keys(server.headerValues).sort() };
	}
	const args = server.args.map((word, i, argv) => {
		if (!/^[\w./:@=+?,-]+$/u.test(word)) return word;
		const flag = argv[i - 1] ?? "";
		return /^--?[\w-]+$/u.test(flag) && isSecretArgKey(flag) ? "[redacted]" : redactSecretString(word);
	});
	return {
		id,
		command: server.command,
		args,
		masked: args.some((word, i) => word !== server.args[i]),
		envKeys: Object.keys(server.env).sort(),
		cwd: server.cwd,
	};
}

export function adoptionTarget({ server, hooks }: InteropAdoptionEntry): string {
	if (!server) return hooks?.[0] ? safeDisplayLine(shellJoin(hooks[0].argv)) : "";
	const shown = publicMcpServer(server);
	const target = shown.url !== undefined ? shown.url : shellJoin([shown.command, ...shown.args]);
	return safeDisplayLine(target) + (shown.masked ? " (a value is masked)" : "");
}

export function requiresSeparateReview({ item: { kind }, replacement }: InteropAdoptionEntry): boolean {
	return !!replacement || kind === "hook" || kind === "mcp" || kind === "instructions";
}

/**
 * The plan an operator approves. Every install is shown in full, since approval covers exactly that text. Skips
 * install nothing, so by default they fold into one line per owning plugin and reason; `verbose` lists each.
 */
export function renderInteropAdoptionPlan(plan: InteropAdoptionPlan, options: { verbose?: boolean } = {}): string {
	const lines = [`Import from ${interopAgentKind(plan.host)?.label ?? plan.host} into PanCode (${plan.scope})?`];
	const skipped: InteropAdoptionEntry[] = [];
	for (const entry of plan.entries) {
		if (entry.action === "skip" && !options.verbose) {
			skipped.push(entry);
			continue;
		}
		const { item, server, files, omitted = [] } = entry;
		lines.push(`${entry.action.toUpperCase()} ${item.kind} ${safeDisplayLine(item.name)} (${item.scope})`);
		if (entry.hooks) lines.push(`  Hook command: ${adoptionTarget(entry)}`);
		if (server) {
			const shown = publicMcpServer(server);
			lines.push(`  Server ${shown.id}: ${adoptionTarget(entry)}`);
			if (shown.url !== undefined) {
				if (shown.headerNames.length)
					lines.push(`  Headers for ${mcpOriginOf(shown.url)} (values hidden): ${shown.headerNames.join(", ")}`);
			} else {
				if (shown.cwd) lines.push(`  Cwd: ${safeDisplayLine(shown.cwd)}`);
				if (shown.envKeys.length)
					lines.push(`  Environment keys can change which code runs (values hidden): ${shown.envKeys.join(", ")}`);
			}
		}
		lines.push(`  ${entry.reason}`);
		if (item.kind === "instructions" && files)
			for (const text of Object.values(files))
				lines.push(
					...redactSecretString(text)
						.split("\n")
						.map((line) => `  | ${line}`),
				);
		lines.push(`  Source: ${safeDisplayLine(item.path)}`);
		for (const finding of entry.wording ?? []) lines.push(`  Wording in ${safeDisplayLine(item.name)} ${finding}`);
		if (entry.destination)
			lines.push(`  Destination: ${safeDisplayLine(entry.destination)}`, `  SHA-256: ${entry.digest}`);
		if (entry.format && entry.format !== "portable")
			lines.push(`  Format: ${entry.format} (converted to a PanCode package)`);
		if (entry.requirements?.length) lines.push(`  Requires installed packages: ${entry.requirements.join(", ")}`);
		lines.push(...renderOutcomes(entry.outcomes));
		for (const feature of entry.unsupported ?? []) lines.push(`  UNSUPPORTED ${feature}`);
		if (options.verbose)
			for (const file of omitted) lines.push(`  SKIP ${file}: executable, host-specific, or non-text data.`);
		else lines.push(...omittedSummary(omitted));
		if (item.scope === "project" && entry.files && entry.action === "install")
			lines.push("Project packages stay inactive until integrations.hub.trustProjectImports is on.");
	}
	lines.push(...skippedSummary(skipped, plan.entries), "Source files stay unchanged.");
	return sanitizeMultilineDisplayText(lines.join("\n"), true).text;
}
function interopOrigin(host: InteropAgentId, entry: InteropAdoptionEntry): PluginOrigin {
	const marketplace =
		entry.item.marketplace && entry.item.marketplace !== "unknown" ? entry.item.marketplace : undefined;
	return {
		kind: "interop",
		host,
		source: path.resolve(entry.item.path),
		...(entry.format ? { format: entry.format } : {}),
		...(marketplace ? { marketplace } : {}),
	};
}
export function recheckAndPublishPackage(
	reviewed: Pick<InteropAdoptionEntry, "id" | "files" | "digest" | "reviewFingerprint" | "replacement">,
	sourcePath: string,
	reprepare: () => PreparedAdoption,
	input: {
		cwd: string;
		scope: "user" | "project";
		trust: "trusted" | "foreign";
		origin: PluginOrigin;
		lifecycle?: { operation: "import"; source: string };
	},
): ReturnType<typeof installHubPack> {
	if (!reviewed.files || !reviewed.id || !reviewed.digest) throw new Error("Missing reviewed package.");
	if (reviewFingerprint(sourcePath) !== reviewed.reviewFingerprint)
		throw new Error("Source changed after review; inspect a new plan.");
	const current = reprepare();
	if (digest(reviewed.files) !== reviewed.digest || digest(current.files) !== reviewed.digest)
		throw new Error("Source or plan changed after review; inspect a new plan.");
	const missing = unmetRequirements(current.requirements, input.cwd, input.scope, vendorOf(current.format));
	if (missing.length)
		throw new Error(
			`Unsatisfied package requirements after review: ${missing.join(", ")}. No extra resources are imported.`,
		);
	const staging = mkdtempSync(path.join(tmpdir(), "pancode-hub-import-"));
	try {
		for (const [file, text] of Object.entries(current.files)) {
			const target = path.join(staging, file);
			makeDirectorySync(path.dirname(target));
			writeFileSync(target, text, { mode: 0o644 });
		}
		const candidate = readPluginManifest(staging);
		if (!candidate.valid || !candidate.contentDigest)
			throw new Error(candidate.diagnostics.map((d) => d.message).join("; "));
		return installHubPack({
			...input,
			...(reviewed.replacement ? { force: true, expect: { copies: [reviewed.replacement.copy] } } : {}),
			sourcePath: staging,
			kind: candidate.manifest?.pancode.kind ?? "plugin",
			expectedId: reviewed.id,
			expectedDigest: candidate.contentDigest,
		});
	} finally {
		rmSync(staging, { recursive: true, force: true });
	}
}

export function applyInteropAdoption(
	plan: InteropAdoptionPlan,
	approved: boolean,
): { installed: string[]; diagnostics: string[] } {
	const result = { installed: [] as string[], diagnostics: [] as string[] };
	if (!approved) {
		result.diagnostics.push("Approval required; nothing installed.");
		return result;
	}
	const entries = plan.entries.filter((entry) => entry.action === "install");
	for (const entry of entries) {
		try {
			const { item, id, digest } = entry;
			if (!id || !digest) throw new Error("Missing review digest or identifier.");
			if (requiresSeparateReview(entry) && entries.length !== 1)
				throw new Error("This item requires individual approval.");
			if (item.kind === "hook" || item.kind === "mcp" || item.kind === "instructions") {
				const written =
					item.kind === "hook"
						? applyHookAdoption(item, plan.host, plan.cwd, id, digest)
						: item.kind === "mcp"
							? applyMcpAdoption(item, plan.cwd, digest)
							: applyInstructionsAdoption(item, plan.host, digest);
				if (!written.ok) throw new Error(written.reason);
				result.installed.push(item.kind === "mcp" ? `mcp:${id}` : id);
				continue;
			}
			const installed = recheckAndPublishPackage(entry, packageSourcePath(item), () => prepared(item, plan.host), {
				cwd: plan.cwd,
				scope: plan.scope,
				trust: adoptedPackageTrust(entry.item),
				origin: interopOrigin(plan.host, entry),
			});
			if (installed.plugin) result.installed.push(installed.plugin.id);
			result.diagnostics.push(...installed.diagnostics.map((d) => d.message));
		} catch (error) {
			result.diagnostics.push(`${entry.item.name}: ${error instanceof Error ? error.message : String(error)}`);
		}
	}
	return result;
}
