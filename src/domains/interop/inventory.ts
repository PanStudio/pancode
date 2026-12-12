// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { lstatSync, readdirSync, readFileSync, readlinkSync } from "node:fs";
import path from "node:path";
import { parse as parseToml } from "smol-toml";
import { parse as parseYaml } from "yaml";
import { interopAgentUserDir } from "../../core/interop-agents.js";
import { relativePathEscapes } from "../../core/path-containment.js";
import { isRecord } from "../../core/type-guards.js";
import type { InteropAgentKind, InteropInventory, InteropInventoryItem, InteropResourceKind } from "./types.js";

const MAX_FILES = 4096;
const MAX_BYTES = 2 * 1024 * 1024;
export function inventoryText(file: string): string {
	const stat = lstatSync(file);
	if (!stat.isFile() || stat.isSymbolicLink() || stat.size > MAX_BYTES) throw new Error("not a bounded regular file");
	return readFileSync(file, "utf8");
}

/** Inventory never follows a link, so the operator learns where it points and how to adopt what it holds. */
function linkNotFollowed(link: string): string {
	let target = "";
	try {
		target = ` -> ${readlinkSync(link)}`;
	} catch {
		/* link target may be unreadable; report the path alone */
	}
	return `${link}${target}: a symbolic link, which adoption never follows; replace it with a copy of its target to adopt it.`;
}

/** First symlink segment along `target` inside `base` (inclusive), or null when none exists. */
function symlinkInPath(base: string, target: string): string | null {
	const root = path.resolve(base);
	const resolved = path.resolve(target);
	const rel = path.relative(root, resolved);
	if (relativePathEscapes(rel)) return null;
	let cursor = root;
	try {
		if (lstatSync(cursor).isSymbolicLink()) return cursor;
	} catch {
		return null;
	}
	for (const part of rel.split(path.sep).filter(Boolean)) {
		cursor = path.join(cursor, part);
		try {
			if (lstatSync(cursor).isSymbolicLink()) return cursor;
		} catch {
			return null;
		}
	}
	return null;
}

function moduleConfigFiles(file: string): string[] {
	return file === "opencode.json" ? ["opencode.json", "opencode.jsonc"] : [file];
}

function fallbackResourceName(file: string, resourceKind: InteropResourceKind): string {
	if (resourceKind === "skill") return path.basename(path.dirname(file));
	const base = path.basename(file);
	const stripped = base.replace(/\.(?:agent|prompt|instructions)\.md$/iu, "");
	return stripped !== base ? stripped : path.basename(file, path.extname(file));
}

interface InventoryHelpers {
	unknown: (message: string) => void;
	checkNoSymlink: (base: string, target: string) => boolean;
	json: (file: string) => Record<string, unknown> | undefined;
	add: (
		file: string,
		resourceKind: InteropResourceKind,
		scope: "user" | "project",
		plugin?: string,
		metadata?: Partial<InteropInventoryItem>,
	) => void;
	plugin: (root: string, scope: "user" | "project", metadata?: Partial<InteropInventoryItem>) => void;
}

function scanCopilotUserRegistry(root: string, io: InventoryHelpers): void {
	const settings = io.json(path.join(root, "settings.json"));
	if (!isRecord(settings?.enabledPlugins)) return;
	for (const [id, enabled] of Object.entries(settings.enabledPlugins)) {
		const [name, market] = id.split("@");
		const markets = settings.extraKnownMarketplaces;
		const entry = isRecord(markets) && market ? markets[market] : undefined;
		const source = isRecord(entry) ? entry.source : undefined;
		if (
			!name ||
			!isRecord(source) ||
			source.source !== "directory" ||
			typeof source.path !== "string" ||
			!path.isAbsolute(source.path)
		) {
			io.unknown(`Plugin source path is unknown: ${id}`);
			io.add(path.join(root, "settings.json"), "plugin", "user", undefined, {
				name: id,
				installation: "installed",
				marketplace: market ?? "unknown",
				version: "unknown",
			});
			continue;
		}
		const marketRoot = path.resolve(source.path);
		if (!io.checkNoSymlink(marketRoot, marketRoot)) continue;
		const marketManifest =
			io.json(path.join(marketRoot, ".claude-plugin/marketplace.json")) ??
			io.json(path.join(marketRoot, "marketplace.json"));
		const declaration = Array.isArray(marketManifest?.plugins)
			? marketManifest.plugins.find((entry) => isRecord(entry) && entry.name === name)
			: undefined;
		if (!isRecord(declaration) || typeof declaration.source !== "string" || !declaration.source.startsWith(".")) {
			io.unknown(`Plugin local source is unknown: ${id}`);
			continue;
		}
		const resolved = path.resolve(marketRoot, declaration.source);
		if (relativePathEscapes(path.relative(marketRoot, resolved))) {
			io.unknown(`Plugin local source escapes marketplace root: ${id}`);
			continue;
		}
		if (!io.checkNoSymlink(marketRoot, resolved)) continue;
		io.plugin(resolved, "user", {
			name,
			marketplace: market ?? "unknown",
			installation: "installed",
			...(typeof enabled === "boolean" ? { enabled } : {}),
		});
	}
}

function scanInstalledRegistry(root: string, registryRel: string, cwdResolved: string, io: InventoryHelpers): void {
	const registryPath = path.join(root, registryRel);
	const data = io.checkNoSymlink(root, registryPath) ? io.json(registryPath) : undefined;
	if (!isRecord(data?.plugins)) return;
	const resolvedRoot = path.resolve(root);
	for (const [id, records] of Object.entries(data.plugins)) {
		if (!Array.isArray(records)) {
			io.unknown("Unsupported installed plugin registry record.");
			continue;
		}
		for (const record of records) {
			if (!isRecord(record) || typeof record.installPath !== "string") {
				io.unknown("Plugin install path is unknown.");
				continue;
			}
			if (record.scope !== "user" && record.scope !== "project" && record.scope !== "local") {
				io.unknown("Plugin scope is unknown.");
				continue;
			}
			if (
				record.scope !== "user" &&
				(typeof record.projectPath !== "string" || path.resolve(record.projectPath) !== cwdResolved)
			)
				continue;
			const installPath = path.resolve(record.installPath);
			const insideUser = !relativePathEscapes(path.relative(resolvedRoot, installPath));
			const insideCwd = record.scope !== "user" && !relativePathEscapes(path.relative(cwdResolved, installPath));
			const containmentBase = insideUser ? resolvedRoot : insideCwd ? cwdResolved : null;
			if (containmentBase === null) {
				io.unknown(`Plugin install path is outside host root: ${id}`);
				continue;
			}
			if (!io.checkNoSymlink(containmentBase, installPath)) continue;
			io.plugin(installPath, record.scope === "user" ? "user" : "project", {
				name: id.split("@")[0] ?? id,
				marketplace: id.split("@")[1] ?? "unknown",
				version: typeof record.version === "string" ? record.version : "unknown",
				installation: "installed",
			});
		}
	}
}

/** Only declared configuration/resource roots; never sessions, history or executable modules. */
export function discoverInteropInventory(
	kind: InteropAgentKind,
	home: string | null,
	cwd: string,
	env: NodeJS.ProcessEnv = {},
): InteropInventory {
	const layout = kind.inventory;
	const result: InteropInventory = { status: "known", items: [], diagnostics: [], listing: "unknown" };
	if (!layout) return { ...result, status: "unknown", diagnostics: ["Inventory is not extended for this host."] };
	const seen = new Set<string>();
	const jsonCache = new Map<string, Record<string, unknown> | undefined>();
	let visited = 0;
	const unknown = (message: string): void => {
		result.status = "unknown";
		result.diagnostics.push(message);
	};
	const checkNoSymlink = (base: string, target: string): boolean => {
		const link = symlinkInPath(base, target);
		if (link !== null) {
			unknown(linkNotFollowed(link));
			return false;
		}
		return true;
	};
	const entries = (dir: string): string[] => {
		try {
			const stat = lstatSync(dir);
			if (stat.isSymbolicLink()) {
				unknown(linkNotFollowed(dir));
				return [];
			}
			if (!stat.isDirectory()) return [];
			return readdirSync(dir).sort();
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code !== "ENOENT") unknown(`Cannot inspect ${dir}`);
			return [];
		}
	};
	const json = (file: string): Record<string, unknown> | undefined => {
		if (jsonCache.has(file)) return jsonCache.get(file);
		let parsed: Record<string, unknown> | undefined;
		try {
			const raw = inventoryText(file);
			if (raw.trim().length > 0) {
				const value: unknown = JSON.parse(raw);
				if (!isRecord(value)) throw new Error("not object");
				parsed = value;
			}
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code !== "ENOENT") unknown(`Cannot parse ${file}`);
		}
		jsonCache.set(file, parsed);
		return parsed;
	};
	const add = (
		file: string,
		resourceKind: InteropResourceKind,
		scope: "user" | "project",
		plugin?: string,
		metadata: Partial<InteropInventoryItem> = {},
	): void => {
		const key = `${scope}:${resourceKind}:${file}:${metadata.name ?? ""}`;
		if (seen.has(key)) return;
		seen.add(key);
		let declaredName: string | undefined;
		if (["skill", "agent", "prompt"].includes(resourceKind)) {
			try {
				const raw = inventoryText(file);
				const frontmatter = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/.exec(raw);
				const data: unknown = file.endsWith(".toml")
					? parseToml(raw)
					: frontmatter
						? parseYaml(frontmatter[1] ?? "")
						: undefined;
				if (isRecord(data) && typeof data.name === "string" && data.name.trim()) declaredName = data.name.trim();
			} catch {
				unknown(`Resource metadata is unknown: ${file}`);
			}
		}
		result.items.push({
			kind: resourceKind,
			name: declaredName ?? fallbackResourceName(file, resourceKind),
			path: file,
			scope,
			...(plugin ? { plugin } : {}),
			...metadata,
		});
	};
	const walk = (dir: string, visit: (file: string) => void, depth = 0, maxDepth = 12, warnDepth = true): void => {
		if (depth > maxDepth) {
			if (warnDepth) unknown(`Depth limit reached: ${dir}`);
			return;
		}
		for (const name of entries(dir)) {
			// Hidden dot-directories (e.g. Codex `.system`, `.git`) hold generated defaults or VCS metadata.
			if (name.startsWith(".")) continue;
			if (++visited > MAX_FILES) {
				unknown("Inventory file limit reached.");
				return;
			}
			const file = path.join(dir, name);
			try {
				const stat = lstatSync(file);
				if (stat.isSymbolicLink()) {
					unknown(linkNotFollowed(file));
					continue;
				}
				if (stat.isDirectory()) {
					if (depth < maxDepth || warnDepth) walk(file, visit, depth + 1, maxDepth, warnDepth);
				} else if (stat.isFile()) visit(file);
			} catch {
				unknown(`Cannot inspect ${file}`);
			}
		}
	};
	const scanModulePlugins = (root: string, file: string, scope: "user" | "project", label: string): void => {
		for (const candidate of moduleConfigFiles(file)) {
			const full = path.join(root, candidate);
			if (!checkNoSymlink(root, full)) continue;
			const data = json(full);
			if (!Array.isArray(data?.plugin)) continue;
			for (const value of data.plugin) {
				const name =
					typeof value === "string" ? value : Array.isArray(value) && typeof value[0] === "string" ? value[0] : undefined;
				if (name)
					add(full, "executable", scope, undefined, {
						name: name.startsWith("file:") || path.isAbsolute(name) ? path.basename(name) : name,
					});
				else unknown(`Unsupported ${label} executable plugin declaration.`);
			}
		}
	};
	const scan = (
		root: string,
		scope: "user" | "project",
		plugin?: string,
		declarations = layout.declarations,
		resourceRoots = layout.roots,
	): void => {
		if (!checkNoSymlink(root, root)) return;
		for (const entry of resourceRoots) {
			const target = path.join(root, entry.path);
			if (!checkNoSymlink(root, target)) continue;
			walk(target, (file) => {
				if (
					entry.kind === "skill" ? path.basename(file) === "SKILL.md" : entry.extensions.some((ext) => file.endsWith(ext))
				)
					add(file, entry.kind, scope, plugin);
			});
		}
		for (const entry of declarations) {
			const file = path.join(root, entry.path);
			if (!checkNoSymlink(root, file)) continue;
			if (entry.path.endsWith(".toml")) {
				try {
					const raw = inventoryText(file);
					if (raw.trim().length === 0) continue;
					const data = parseToml(raw);
					if (isRecord(data.mcp_servers))
						for (const name of Object.keys(data.mcp_servers)) add(file, "mcp", scope, plugin, { name });
				} catch (error) {
					if ((error as NodeJS.ErrnoException).code !== "ENOENT") unknown(`Cannot read ${file}`);
				}
			} else {
				const data = json(file);
				if (!data) continue;
				const value = entry.key ? data[entry.key] : data;
				if (value === undefined) continue;
				if (isRecord(value))
					for (const name of Object.keys(value)) {
						// Configuration values can carry credentials; inventory stores names only.
						const key = `${scope}:${entry.kind}:${file}:${name}`;
						if (!seen.has(key)) {
							seen.add(key);
							result.items.push({ kind: entry.kind, name, path: file, scope, ...(plugin ? { plugin } : {}) });
						}
					}
				else unknown(`Unsupported declaration shape in ${file}`);
			}
		}
	};

	// A null home means PANCODE_INTEROP_HOME=none (interopUserHome): only the workspace is inventoried.
	const cwdResolved = path.resolve(cwd);
	const cwdIsHome = home !== null && cwdResolved === path.resolve(home);
	if (home !== null) scan(home, "user", undefined, layout.userDeclarations ?? [], []);
	if (!cwdIsHome) {
		scan(cwd, "project", undefined, layout.projectDeclarations ?? [], []);
		if (layout.projectModuleConfig) scanModulePlugins(cwd, layout.projectModuleConfig, "project", "project");
		// Project rules and root instruction files are inventoried for visibility, never adopted as user handbook text.
		for (const ruleDir of kind.ruleDirs ?? []) {
			const dir = path.join(cwd, ruleDir.path);
			if (!checkNoSymlink(cwd, dir)) continue;
			walk(
				dir,
				(file) => {
					if (ruleDir.suffixes.some((suffix) => file.endsWith(suffix)))
						add(file, "instructions", "project", undefined, {
							name: path.relative(cwd, file).split(path.sep).join("/"),
						});
				},
				0,
				ruleDir.depth,
				false,
			);
		}
		for (const rel of kind.rootInstructionFiles ?? []) {
			const file = path.join(cwd, rel);
			if (!checkNoSymlink(cwd, file)) continue;
			try {
				if (lstatSync(file).isFile()) add(file, "instructions", "project", undefined, { name: rel });
			} catch (error) {
				if ((error as NodeJS.ErrnoException).code !== "ENOENT") unknown(`Cannot inspect ${file}`);
			}
		}
	}
	// The same root the skill and prompt loaders read (interopAgentUserDir).
	const userRoot = interopAgentUserDir(layout, home, env);
	const userRoots = [
		...(userRoot === undefined ? [] : [userRoot]),
		...(home === null ? [] : (layout.additionalUserRoots ?? []).map((root) => path.join(home, root))),
	];
	const userRootSet = new Set(userRoots.map((root) => path.resolve(root)));
	const roots: Array<{ root: string; scope: "user" | "project" }> = [
		...userRoots.map((root) => ({ root, scope: "user" as const })),
		...layout.projectRoots
			.map((root) => path.join(cwd, root))
			.filter((root) => !userRootSet.has(path.resolve(root)))
			.map((root) => ({ root, scope: "project" as const })),
	];
	const pluginRoots = new Set<string>();
	if (userRoot !== undefined && checkNoSymlink(userRoot, userRoot))
		for (const relative of layout.userInstructions ?? []) {
			const file = path.join(userRoot, relative);
			if (!checkNoSymlink(userRoot, file)) continue;
			try {
				const stat = lstatSync(file);
				if (stat.isFile()) add(file, "instructions", "user", undefined, { name: relative });
				else unknown(`Instruction file is not a regular file: ${file}`);
			} catch (error) {
				if ((error as NodeJS.ErrnoException).code !== "ENOENT") unknown(`Cannot inspect ${file}`);
			}
		}
	const plugin = (root: string, scope: "user" | "project", metadata: Partial<InteropInventoryItem> = {}): void => {
		if (pluginRoots.has(`${scope}:${root}`)) return;
		if (!checkNoSymlink(root, root)) return;
		pluginRoots.add(`${scope}:${root}`);
		let manifest: Record<string, unknown> | undefined;
		for (const manifestPath of layout.pluginManifests) {
			const candidate = path.join(root, manifestPath);
			if (!checkNoSymlink(root, candidate)) continue;
			manifest = json(candidate);
			if (manifest) break;
		}
		add(root, "plugin", scope, undefined, {
			name: typeof manifest?.name === "string" ? manifest.name : path.basename(root),
			version: typeof manifest?.version === "string" ? manifest.version : "unknown",
			marketplace: "unknown",
			installation: "unknown",
			...metadata,
		});
		scan(root, scope, root);
		for (const directory of ["scripts", "tools"]) {
			const dir = path.join(root, directory);
			if (checkNoSymlink(root, dir)) walk(dir, (file) => add(file, "executable", scope, root));
		}
	};
	const io: InventoryHelpers = { unknown, checkNoSymlink, json, add, plugin };
	for (const { root, scope } of roots) {
		if (!checkNoSymlink(root, root)) continue;
		scan(root, scope);
		if (layout.moduleConfig) scanModulePlugins(root, layout.moduleConfig, scope, "user");
		// Plugin registries only ever run on user roots; a project repo must never point inventory outside itself.
		if (scope === "user" && layout.settingsRegistry === "copilot") scanCopilotUserRegistry(root, io);
		if (scope === "user" && layout.installedRegistry)
			scanInstalledRegistry(root, layout.installedRegistry, cwdResolved, io);
		for (const directory of layout.pluginDirs) {
			const baseDir = path.join(root, directory);
			if (!checkNoSymlink(root, baseDir)) continue;
			// Disk caches establish available content, not activation or installation status.
			const search = (dir: string, depth: number): void => {
				if (depth > 4) {
					unknown(`Plugin search depth reached: ${dir}`);
					return;
				}
				const names = entries(dir);
				if (
					layout.pluginManifests.some((name) => {
						try {
							return checkNoSymlink(dir, path.join(dir, name)) && lstatSync(path.join(dir, name)).isFile();
						} catch {
							return false;
						}
					})
				) {
					const relative = path.relative(baseDir, dir).split(path.sep);
					plugin(dir, scope, layout.cacheMarketplace ? { marketplace: relative[0] ?? "unknown" } : {});
					return;
				}
				for (const name of names) {
					if (name.startsWith(".")) continue;
					if (++visited > MAX_FILES) {
						unknown("Inventory file limit reached.");
						return;
					}
					try {
						const child = path.join(dir, name);
						const stat = lstatSync(child);
						if (stat.isSymbolicLink()) {
							unknown(linkNotFollowed(child));
							continue;
						}
						if (stat.isDirectory()) search(child, depth + 1);
					} catch {
						unknown(`Cannot inspect ${dir}`);
					}
				}
			};
			search(baseDir, 0);
		}
	}
	if (kind.id === "claude-code" && home !== null) {
		// Read only the nonsecret aggregate skillUsage ledger from ~/.claude.json for loose user skills.
		const claudeFile = path.join(home, ".claude.json");
		const claudeData = checkNoSymlink(home, claudeFile) ? json(claudeFile) : undefined;
		if (isRecord(claudeData?.skillUsage)) {
			const ledger = claudeData.skillUsage;
			for (const item of result.items) {
				if (item.kind !== "skill" || item.scope !== "user" || item.plugin !== undefined) continue;
				const entry = ledger[item.name];
				const count = isRecord(entry) ? entry.usageCount : undefined;
				item.usageCount = typeof count === "number" && Number.isSafeInteger(count) && count > 0 ? count : 0;
			}
		}
	}
	if (userRoot !== undefined && layout.settingsRegistry === "codex") {
		const codexConfig = path.join(userRoot, "config.toml");
		if (checkNoSymlink(userRoot, codexConfig)) {
			try {
				const raw = inventoryText(codexConfig);
				const data = raw.trim().length > 0 ? parseToml(raw) : {};
				if (isRecord(data.plugins))
					for (const item of result.items.filter((item) => item.kind === "plugin" && item.scope === "user")) {
						const state = data.plugins[`${item.name}@${item.marketplace}`];
						if (isRecord(state) && typeof state.enabled === "boolean") {
							item.enabled = state.enabled;
							item.installation = "installed";
						}
					}
			} catch (error) {
				if ((error as NodeJS.ErrnoException).code !== "ENOENT") unknown("Cannot parse Codex plugin settings.");
			}
		}
	}
	if (userRoot !== undefined && layout.settingsRegistry === "antigravity") {
		const manifestFile = path.join(userRoot, "import_manifest.json");
		const manifest = checkNoSymlink(userRoot, manifestFile) ? json(manifestFile) : undefined;
		if (Array.isArray(manifest?.imports))
			for (const item of result.items.filter((item) => item.kind === "plugin")) {
				if (manifest.imports.some((entry) => isRecord(entry) && entry.name === item.name)) item.installation = "installed";
			}
	}

	return result;
}
