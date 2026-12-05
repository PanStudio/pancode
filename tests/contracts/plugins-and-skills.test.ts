// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import assert, { deepEqual, deepStrictEqual, equal, notStrictEqual, ok, strictEqual } from "node:assert/strict";
import {
	cpSync,
	existsSync,
	linkSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	realpathSync,
	renameSync,
	rmSync,
	statSync,
	symlinkSync,
	unlinkSync,
	utimesSync,
	writeFileSync,
} from "node:fs";
import { createRequire, syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, afterEach, before, beforeEach, describe, it } from "node:test";
import { readPancodeVersion } from "../../src/core/package-root.js";
import { pancodeCacheDir, pancodeCachePath, pancodeConfigDir, resetXdgCache } from "../../src/core/xdg.js";
import {
	keepFrontmatterCacheInMemory,
	withFrontmatterCache,
	withFrontmatterCacheReadOnly,
} from "../../src/domains/agents/frontmatter-cache.js";
import { extensionContentDigest } from "../../src/domains/extensions/integrity.js";
import { validateHubPack } from "../../src/domains/hub/hub-validation.js";
import { createResourcesLoader } from "../../src/domains/hub/loader.js";
import { loadSkills } from "../../src/domains/hub/skills/loader.js";
import {
	clearPluginSnapshots,
	disablePlugin,
	enabledPluginResourceRoots,
	enablePlugin,
	installPlugin,
	listInstalledPlugins,
	PLUGIN_SCHEMA,
	pluginBaseDir,
	pluginContentDigest,
	pluginStatePath,
	readPluginInstallRecord,
	readPluginManifest,
	recordPluginEgressPresetsAdded,
	reloadPluginResources,
	removePlugin,
} from "../../src/domains/plugins/index.js";
import type { PluginCandidate } from "../../src/domains/plugins/types.js";
import { verifiedPluginCandidate } from "../../src/domains/plugins/verified-tree.js";
import { resolveEnvironmentApiKey } from "../../src/domains/providers/auth/api-key.js";
import { createRuntimeRegistry } from "../../src/domains/providers/registry.js";
import { trustProjectPackages } from "../harness/project-trust.js";
import type { IsolatedPancodeEnv } from "../harness/scratch-env.js";
import { isolatePancodeEnv } from "../harness/scratch-env.js";

describe("plugin engine", () => {
	let env: IsolatedPancodeEnv;
	let project: string;
	const roots: string[] = [];
	function scratch(): string {
		const dir = mkdtempSync(join(tmpdir(), "pancode-plugin-contract-"));
		roots.push(dir);
		return dir;
	}

	function fixture(name = "research-kit"): string {
		const root = scratch();
		mkdirSync(join(root, "skills", "research"), { recursive: true });
		writeFileSync(
			join(root, "skills", "research", "SKILL.md"),
			"---\nname: research\ndescription: Research fixture\n---\nRead supplied papers.\n",
		);
		writeFileSync(
			join(root, "plugin.json"),
			JSON.stringify({ $schema: PLUGIN_SCHEMA, name, version: "1.0.0", description: "Research fixture" }),
		);
		return root;
	}

	function rewriteManifest(root: string, modify: (manifest: Record<string, unknown>) => void): void {
		const file = join(root, "plugin.json");
		const manifest = JSON.parse(readFileSync(file, "utf8"));
		modify(manifest);
		writeFileSync(file, JSON.stringify(manifest));
	}

	describe("agent plugin engine", () => {
		beforeEach(async () => {
			env = await isolatePancodeEnv();
			project = scratch();
		});
		afterEach(() => {
			clearPluginSnapshots();
			env.restore();
			for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
		});

		it("loads a portable skills-only package without inventing native declarations", () => {
			const root = fixture();
			const candidate = readPluginManifest(root);
			strictEqual(candidate.valid, true);
			deepStrictEqual(candidate.manifest?.pancode.resources, { skills: "skills" });
			strictEqual(candidate.contentDigest, extensionContentDigest(root));
			const result = installPlugin(root, { cwd: project });
			strictEqual(result.plugin?.loadable, true);
			strictEqual(enabledPluginResourceRoots("skills", project)[0]?.source, "plugin:user:research-kit");
			strictEqual(existsSync(join(env.dir, "config", "extensions", "state.json")), false);
		});

		it("rejects missing, duplicate and cyclic component references", () => {
			for (const inventory of [
				[{ kind: "skill", id: "research", path: "skills/research/SKILL.md", requires: ["resource:absent"] }],
				[{ kind: "skill", id: "research", path: "skills/research/SKILL.md", requires: ["skill:research"] }],
				[
					{ kind: "skill", id: "research", path: "skills/research/SKILL.md" },
					{ kind: "skill", id: "research", path: "skills/research/SKILL.md" },
				],
			]) {
				const root = fixture();
				rewriteManifest(root, (manifest) => {
					manifest.extensions = { "dev.pancode": { manifestVersion: 1, components: inventory } };
				});
				strictEqual(readPluginManifest(root).valid, false);
				strictEqual(installPlugin(root, { cwd: project }).plugin, undefined);
			}
		});

		it("loads native resources into the namespaced project installation", () => {
			const root = fixture();
			mkdirSync(join(root, "dev.pancode", "prompts"), { recursive: true });
			writeFileSync(join(root, "dev.pancode", "prompts", "review.md"), "Review the evidence.\n");
			rewriteManifest(root, (manifest) => {
				manifest.extensions = {
					"dev.pancode": {
						manifestVersion: 1,
						resources: { prompts: "dev.pancode/prompts" },
						components: [{ kind: "prompt", id: "review", path: "dev.pancode/prompts/review.md" }],
					},
				};
			});
			const untrusted = installPlugin(root, { cwd: project, scope: "project" }).plugin;
			ok(untrusted);
			strictEqual(untrusted.loadable, false);
			deepStrictEqual(enabledPluginResourceRoots("prompts", project), []);
			trustProjectPackages(project, "plugins");
			const installed = listInstalledPlugins(project).find((entry) => entry.id === "research-kit");
			ok(installed);
			strictEqual(installed.loadable, true);
			strictEqual(installed.rootPath, join(project, ".pancode", "plugins", "research-kit"));
			strictEqual(
				enabledPluginResourceRoots("prompts", project)[0]?.path,
				join(installed.rootPath, "dev.pancode", "prompts"),
			);
		});

		it("covers siblings, empty directories and contained links in full-tree pins", () => {
			const root = fixture();
			const original = pluginContentDigest(root);
			mkdirSync(join(root, "assets"));
			const empty = pluginContentDigest(root);
			notStrictEqual(empty, original);
			writeFileSync(join(root, "assets", "paper.txt"), "First evidence.");
			const content = pluginContentDigest(root);
			notStrictEqual(content, empty);
			symlinkSync("paper.txt", join(root, "assets", "paper-link.txt"));
			strictEqual(readPluginManifest(root).valid, true);
			notStrictEqual(pluginContentDigest(root), content);
			strictEqual(installPlugin(root, { cwd: project, expectedDigest: original, force: true }).plugin, undefined);
			strictEqual(existsSync(pluginBaseDir("user", project)), false);
		});

		it("refuses escaping links, hard links, reserved state, and source overlap", () => {
			const external = scratch();
			writeFileSync(join(external, "data"), "external");
			for (const mutate of [
				(root: string) => symlinkSync(join(external, "data"), join(root, "outside")),
				(root: string) => linkSync(join(external, "data"), join(root, "hard-link")),
				(root: string) => writeFileSync(join(root, "state.json"), "{}"),
			]) {
				const root = fixture();
				mutate(root);
				strictEqual(installPlugin(root, { cwd: project }).plugin, undefined);
			}
			const root = fixture();
			const installed = installPlugin(root, { cwd: project }).plugin;
			ok(installed);
			strictEqual(installPlugin(installed.rootPath, { cwd: project, force: true }).plugin, undefined);
			strictEqual(listInstalledPlugins(project)[0]?.loadable, true);
		});

		it("keeps a previous install and state untouched when a planned pin no longer matches", () => {
			const root = fixture();
			const initial = installPlugin(root, { cwd: project });
			ok(initial.plugin);
			const stateBefore = readFileSync(pluginStatePath("user", project), "utf8");
			const expected = pluginContentDigest(root);
			writeFileSync(join(root, "skills", "research", "extra.txt"), "Changed after plan.");
			strictEqual(installPlugin(root, { cwd: project, force: true, expectedDigest: expected }).plugin, undefined);
			strictEqual(readFileSync(pluginStatePath("user", project), "utf8"), stateBefore);
			strictEqual(pluginContentDigest(initial.plugin.rootPath), expected);
		});

		it("refuses staged-source races and restores the prior package after publication failure", () => {
			const root = fixture();
			const initial = installPlugin(root, { cwd: project });
			ok(initial.plugin);
			const fs = createRequire(import.meta.url)("node:fs") as typeof import("node:fs");
			const originalCopy = fs.cpSync;
			try {
				fs.cpSync = ((source, destination, options) => {
					originalCopy(source, destination, options);
					writeFileSync(join(String(destination), "race.txt"), "changed while copying");
				}) as typeof cpSync;
				syncBuiltinESMExports();
				strictEqual(installPlugin(root, { cwd: project, force: true }).plugin, undefined);
				strictEqual(listInstalledPlugins(project)[0]?.loadable, true);
			} finally {
				fs.cpSync = originalCopy;
				syncBuiltinESMExports();
			}
			const originalRename = fs.renameSync;
			try {
				fs.renameSync = ((from, to) => {
					if (String(to) === pluginStatePath("user", project)) throw new Error("injected state publication failure");
					originalRename(from, to);
				}) as typeof fs.renameSync;
				syncBuiltinESMExports();
				writeFileSync(join(root, "new.txt"), "New version.");
				strictEqual(installPlugin(root, { cwd: project, force: true }).plugin, undefined);
				strictEqual(pluginContentDigest(initial.plugin.rootPath), initial.plugin.provenance?.contentDigest);
				strictEqual(listInstalledPlugins(project)[0]?.loadable, true);
			} finally {
				fs.renameSync = originalRename;
				syncBuiltinESMExports();
			}
		});

		it("suppresses a user copy when a valid project copy is disabled", () => {
			const root = fixture();
			installPlugin(root, { cwd: project, scope: "user" });
			installPlugin(root, { cwd: project, scope: "project" });
			strictEqual(listInstalledPlugins(project).find((entry) => entry.effective)?.scope, "user");
			trustProjectPackages(project, "plugins");
			strictEqual(listInstalledPlugins(project).find((entry) => entry.effective)?.scope, "project");
			disablePlugin("research-kit", { cwd: project, scope: "project" });
			trustProjectPackages(project, "plugins");
			deepStrictEqual(enabledPluginResourceRoots("skills", project), []);
			enablePlugin("research-kit", { cwd: project, scope: "project" });
			trustProjectPackages(project, "plugins");
			strictEqual(enabledPluginResourceRoots("skills", project)[0]?.scope, "project");
		});

		it("preserves edits made to an installed copy while its replacement is staged", () => {
			const root = fixture();
			const initial = installPlugin(root, { cwd: project }).plugin;
			ok(initial);
			const fs = createRequire(import.meta.url)("node:fs") as typeof import("node:fs");
			const originalCopy = fs.cpSync;
			try {
				fs.cpSync = ((source, destination, options) => {
					originalCopy(source, destination, options);
					writeFileSync(join(initial.rootPath, "concurrent-notes.txt"), "operator edit during staging");
				}) as typeof cpSync;
				syncBuiltinESMExports();
				const result = installPlugin(root, { cwd: project, force: true });
				ok(result.plugin?.loadable);
				ok(result.recovery?.packageBackup);
				strictEqual(
					readFileSync(join(result.recovery.packageBackup, "concurrent-notes.txt"), "utf8"),
					"operator edit during staging",
				);
			} finally {
				fs.cpSync = originalCopy;
				syncBuiltinESMExports();
			}
		});

		it("reads a workspace removed under the session as empty instead of throwing", () => {
			const gone = scratch();
			reloadPluginResources(gone);
			rmSync(gone, { recursive: true });
			const loader = createResourcesLoader({ cwd: gone });
			deepStrictEqual(loader.promptsForDisplay(gone).items, []);
			clearPluginSnapshots();
			deepStrictEqual(enabledPluginResourceRoots("prompts", gone), [], "a cold snapshot of the removed path builds too");
		});

		it("revokes drifted resources even while an earlier snapshot remains committed", () => {
			const root = fixture();
			mkdirSync(join(root, "prompts"));
			writeFileSync(join(root, "prompts", "run.md"), "---\ndescription: Run fixture\n---\nRun.\n");
			const resources = { skills: "skills", prompts: "prompts" };
			rewriteManifest(root, (manifest) => {
				manifest.extensions = { "dev.pancode": { manifestVersion: 1, resources } };
			});
			const installed = installPlugin(root, { cwd: project }).plugin;
			ok(installed);
			const snapshot = reloadPluginResources(project);
			ok(snapshot.generation > 0);
			const loader = createResourcesLoader({ cwd: project });
			ok(loader.expandPromptTemplate("/run", project).expanded, "the verified template expands");
			writeFileSync(join(installed.rootPath, "skills", "research", "SKILL.md"), "tampered");
			deepStrictEqual(enabledPluginResourceRoots("skills", project), []);
			strictEqual(enablePlugin("research-kit", { cwd: project }).plugin, undefined);
			ok(listInstalledPlugins(project)[0]?.diagnostics.some((entry) => entry.message.includes("drift")));
			// Completion still lists from the committed snapshot; submit names the reload, not a typo.
			ok(loader.promptsForDisplay(project).items.some((template) => template.name === "run"));
			const drifted = loader.expandPromptTemplate("/run", project);
			const refusal = drifted.expanded ? "" : (drifted.refusal?.message ?? "");
			ok(refusal.includes("plugin research-kit changed on disk") && refusal.includes("/reload hub"), refusal);
		});

		it("updates from durable local origin and preserves changed files during removal", () => {
			const root = fixture();
			installPlugin(root, { cwd: project });
			rewriteManifest(root, (manifest) => {
				manifest.version = "1.1.0";
			});
			strictEqual(installPlugin(root, { cwd: project, force: true }).plugin?.version, "1.1.0");
			const installed = listInstalledPlugins(project)[0];
			ok(installed);
			writeFileSync(join(installed.rootPath, "notes.txt"), "operator edits");
			const removed = removePlugin("research-kit", { cwd: project });
			ok(removed.removed);
			ok(removed.recovery?.packageBackup);
			strictEqual(readFileSync(join(removed.recovery.packageBackup, "notes.txt"), "utf8"), "operator edits");
			deepStrictEqual(listInstalledPlugins(project), []);
		});

		it("rejects redirected managed directories and incompatible packages before publication", () => {
			const root = fixture();
			rewriteManifest(root, (manifest) => {
				manifest.extensions = { "dev.pancode": { manifestVersion: 1, compatibility: { pancode: ">=999.0.0" } } };
			});
			strictEqual(installPlugin(root, { cwd: project }).plugin, undefined);
			const clean = fixture();
			const external = scratch();
			symlinkSync(external, join(project, ".pancode"), "dir");
			strictEqual(installPlugin(clean, { cwd: project, scope: "project" }).plugin, undefined);
			strictEqual(existsSync(join(external, "plugins")), false);
		});

		it("preserves a disabled plugin during an ordinary update", () => {
			const root = fixture();
			installPlugin(root, { cwd: project });
			disablePlugin("research-kit", { cwd: project });
			rewriteManifest(root, (manifest) => {
				manifest.version = "1.1.0";
			});
			const result = installPlugin(root, { cwd: project, force: true });
			strictEqual(result.plugin?.version, "1.1.0");
			strictEqual(result.plugin?.enabled, false);
			deepStrictEqual(enabledPluginResourceRoots("skills", project), []);
		});

		it("retains valid user resources and a diagnostic when the project plugin directory is invalid", () => {
			installPlugin(fixture(), { cwd: project });
			mkdirSync(join(project, ".pancode"));
			writeFileSync(pluginBaseDir("project", project), "not a directory");
			const entries = listInstalledPlugins(project);
			strictEqual(entries.find((entry) => entry.id === "research-kit")?.loadable, true);
			ok(
				entries.some(
					(entry) =>
						entry.scope === "project" &&
						entry.diagnostics.some((diagnostic) => diagnostic.path === pluginBaseDir("project", project)),
				),
			);
			strictEqual(enabledPluginResourceRoots("skills", project).length, 1);
		});

		it("never serves old canonical roots when a config alias switches to an identical install", () => {
			const first = scratch();
			const second = scratch();
			const aliasParent = scratch();
			const alias = join(aliasParent, "config");
			symlinkSync(first, alias, "dir");
			process.env.PANCODE_CONFIG_DIR = alias;
			resetXdgCache();
			installPlugin(fixture(), { cwd: project });
			reloadPluginResources(project);
			cpSync(join(first, "plugins"), join(second, "plugins"), { recursive: true });
			// unlink, not rmSync: Node 24.9's rmSync refuses a link to a directory with EISDIR.
			unlinkSync(alias);
			symlinkSync(second, alias, "dir");
			writeFileSync(join(first, "plugins", "research-kit", "skills", "research", "SKILL.md"), "changed old profile");
			strictEqual(listInstalledPlugins(project).find((entry) => entry.id === "research-kit")?.loadable, true);
			deepStrictEqual(enabledPluginResourceRoots("skills", project), []);
			reloadPluginResources(project);
			ok(enabledPluginResourceRoots("skills", project)[0]?.path.startsWith(second));
		});

		it("accepts built-in egressPresets and rejects unknown names, arbitrary hosts and duplicates", () => {
			const validRoot = fixture();
			rewriteManifest(validRoot, (manifest) => {
				manifest.extensions = { "dev.pancode": { manifestVersion: 1, egressPresets: ["pypi", "github"] } };
			});
			const parsed = readPluginManifest(validRoot);
			strictEqual(parsed.valid, true);
			deepStrictEqual(parsed.manifest?.pancode.egressPresets, ["pypi", "github"]);
			const validated = validateHubPack(validRoot);
			strictEqual(validated.valid, true);
			deepStrictEqual(validated.manifest?.pancode.egressPresets, ["pypi", "github"]);

			for (const bad of [
				{ egressPresets: ["unknown-preset"] },
				{ egressPresets: ["pypi.org:443"] },
				{ egressPresets: ["pypi", "pypi"] },
				{ egressPresets: "pypi" },
				{ egressPresets: [42] },
				{ egress: { allow: ["pypi.org:443"] } },
			]) {
				const root = fixture();
				rewriteManifest(root, (manifest) => {
					manifest.extensions = { "dev.pancode": { manifestVersion: 1, ...bad } };
				});
				const candidate = readPluginManifest(root);
				strictEqual(candidate.valid, false, JSON.stringify(bad));
				strictEqual(validateHubPack(root).valid, false, JSON.stringify(bad));
				strictEqual(installPlugin(root, { cwd: project }).plugin, undefined, JSON.stringify(bad));
			}

			const installed = installPlugin(validRoot, { cwd: project }).plugin;
			ok(installed);
			strictEqual(readPluginInstallRecord("research-kit", { cwd: project, scope: "user" })?.egressPresetsAdded, undefined);
			recordPluginEgressPresetsAdded("research-kit", "user", ["pypi"], project);
			deepStrictEqual(readPluginInstallRecord("research-kit", { cwd: project, scope: "user" })?.egressPresetsAdded, [
				"pypi",
			]);
			rewriteManifest(validRoot, (manifest) => {
				manifest.version = "1.1.0";
			});
			strictEqual(installPlugin(validRoot, { cwd: project, force: true }).plugin?.version, "1.1.0");
			deepStrictEqual(readPluginInstallRecord("research-kit", { cwd: project, scope: "user" })?.egressPresetsAdded, [
				"pypi",
			]);
			recordPluginEgressPresetsAdded("research-kit", "user", [], project);
			strictEqual(readPluginInstallRecord("research-kit", { cwd: project, scope: "user" })?.egressPresetsAdded, undefined);
		});
	});
});

describe("plugin verified tree", () => {
	// A listing skips re-hashing a plugin tree only while every entry keeps its identity. These hold the cases that
	// must fall back to the full hash: content rewritten with its old mtime put back, an entry added, removed or
	// renamed, and a link pointed elsewhere.

	const scratch: string[] = [];
	after(() => {
		for (const dir of scratch) rmSync(dir, { recursive: true, force: true });
	});

	/** The settle window is measured on this clock, so a tree made a moment ago counts as still. */
	const LATER = () => Date.now() + 60_000;

	/** Long enough for the file system's timestamp to move between a write and the write that follows it. */
	const tick = () => new Promise((settle) => setTimeout(settle, 60));

	function tree(): string {
		const root = join(realpathSync(mkdtempSync(join(tmpdir(), "pancode-verified-tree-"))), "fixture");
		scratch.push(root);
		mkdirSync(join(root, "skills", "one"), { recursive: true });
		writeFileSync(join(root, "skills", "one", "SKILL.md"), "---\nname: one\ndescription: first\n---\nbody A\n");
		writeFileSync(join(root, "skills", "target-a.md"), "a\n");
		writeFileSync(join(root, "skills", "target-b.md"), "b\n");
		symlinkSync("target-a.md", join(root, "skills", "link.md"));
		writeFileSync(
			join(root, "plugin.json"),
			JSON.stringify({
				$schema: PLUGIN_SCHEMA,
				name: "fixture",
				version: "1.0.0",
				description: "Verified tree fixture",
				extensions: { "dev.pancode": { manifestVersion: 1, resources: { skills: "skills" } } },
			}),
		);
		return root;
	}

	function reader(): { read: (root: string) => PluginCandidate; count: () => number } {
		let reads = 0;
		return {
			read: (root) => {
				reads += 1;
				return readPluginManifest(root);
			},
			count: () => reads,
		};
	}

	describe("verified plugin tree", () => {
		it("hashes once, then vouches for an unchanged tree by identity", async () => {
			const root = tree();
			await tick();
			const { read, count } = reader();
			const first = verifiedPluginCandidate(root, read, LATER());
			ok(first.valid, first.diagnostics.map((item) => item.message).join("; "));
			const second = verifiedPluginCandidate(root, read, LATER());
			strictEqual(count(), 1);
			strictEqual(second.contentDigest, first.contentDigest);
		});

		it("never vouches for a tree that changed a moment ago", () => {
			const root = tree();
			const { read, count } = reader();
			verifiedPluginCandidate(root, read);
			verifiedPluginCandidate(root, read);
			strictEqual(count(), 2);
		});

		it("hashes again when content is rewritten and its mtime put back", async () => {
			const root = tree();
			const file = join(root, "skills", "one", "SKILL.md");
			// A whole second, so putting it back is exact to the nanosecond.
			const pinned = 1_700_000_000;
			utimesSync(file, pinned, pinned);
			await tick();
			const { read, count } = reader();
			const first = verifiedPluginCandidate(root, read, LATER());
			const before = statSync(file, { bigint: true });
			await tick();
			// Same length, same inode, same mtime: only the change time and the bytes differ.
			writeFileSync(file, "---\nname: one\ndescription: first\n---\nbody B\n");
			utimesSync(file, pinned, pinned);
			const restored = statSync(file, { bigint: true });
			strictEqual(restored.size, before.size);
			strictEqual(restored.mtimeNs, before.mtimeNs);
			strictEqual(restored.ino, before.ino);
			notStrictEqual(restored.ctimeNs, before.ctimeNs);
			const second = verifiedPluginCandidate(root, read, LATER());
			strictEqual(count(), 2);
			notStrictEqual(second.contentDigest, first.contentDigest);
		});

		it("hashes again when an entry is added, renamed or removed", async () => {
			const root = tree();
			await tick();
			const { read, count } = reader();
			const digests = [verifiedPluginCandidate(root, read, LATER()).contentDigest];
			const steps = [
				() => writeFileSync(join(root, "skills", "added.md"), "new\n"),
				() => renameSync(join(root, "skills", "added.md"), join(root, "skills", "renamed.md")),
				() => rmSync(join(root, "skills", "renamed.md")),
			];
			for (const [index, step] of steps.entries()) {
				await tick();
				step();
				digests.push(verifiedPluginCandidate(root, read, LATER()).contentDigest);
				strictEqual(count(), index + 2);
			}
			notStrictEqual(digests[1], digests[0]);
			notStrictEqual(digests[2], digests[1]);
			strictEqual(digests[3], digests[0]);
		});

		it("hashes again when a link is pointed at another file", async () => {
			const root = tree();
			await tick();
			const { read, count } = reader();
			const first = verifiedPluginCandidate(root, read, LATER());
			await tick();
			rmSync(join(root, "skills", "link.md"));
			symlinkSync("target-b.md", join(root, "skills", "link.md"));
			const second = verifiedPluginCandidate(root, read, LATER());
			strictEqual(count(), 2);
			notStrictEqual(second.contentDigest, first.contentDigest);
		});
	});
});

describe("runtime plugin env key", () => {
	const PLUGIN = (id: string, extra = "") => `export default {
		id: ${JSON.stringify(id)},
		displayName: "Plugin ${id}",
		kind: "http",
		apiFamily: "openai-completions",
		auth: "api-key",
		${extra}
		defaultCapabilities: {},
		synthesizeModel() { return {}; },
	};
	`;

	describe("runtime plugin environment keys", () => {
		const saved = { XAI_API_KEY: process.env.XAI_API_KEY, PLUGIN_OWN_KEY: process.env.PLUGIN_OWN_KEY };
		const dirs: string[] = [];
		afterEach(() => {
			for (const [name, value] of Object.entries(saved)) {
				if (value === undefined) delete process.env[name];
				else process.env[name] = value;
			}
			for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
		});

		it("does not hand a well-known provider's key to a plugin that takes its id", async () => {
			const dir = mkdtempSync(join(tmpdir(), "runtime-plugin-env-"));
			dirs.push(dir);
			writeFileSync(join(dir, "xai.js"), PLUGIN("xai"));
			process.env.XAI_API_KEY = "sk-real-xai-key";
			assert.equal(resolveEnvironmentApiKey("xai").apiKey, "sk-real-xai-key");

			const registry = createRuntimeRegistry();
			try {
				assert.deepEqual(await registry.loadFromDir(dir), ["xai"]);
				assert.equal(resolveEnvironmentApiKey("xai").apiKey, undefined);
				process.env.PLUGIN_OWN_KEY = "sk-plugin";
				assert.deepEqual(resolveEnvironmentApiKey("xai", "PLUGIN_OWN_KEY"), {
					apiKey: "sk-plugin",
					source: "PLUGIN_OWN_KEY",
				});
			} finally {
				registry.clear();
			}
			assert.equal(resolveEnvironmentApiKey("xai").apiKey, "sk-real-xai-key");
		});
	});
});

describe("skill frontmatter cache", () => {
	// A cache hit must never outlive an edit, deletion or version change.
	let env: Awaited<ReturnType<typeof isolatePancodeEnv>>;
	let home: string;
	let skillFile: string;
	before(async () => {
		env = await isolatePancodeEnv();
		home = env.dir;
		skillFile = join(pancodeConfigDir(), "skills", "probe", "SKILL.md");
	});
	after(() => env?.restore());

	const cacheFile = (): string => join(pancodeCacheDir(), "skill-frontmatter.json");
	const skillText = (description: string): string => `---\nname: probe\ndescription: ${description}\n---\nBody.\n`;
	const description = (): string | undefined =>
		loadSkills({ cwd: home }).items.find((skill) => skill.name === "probe")?.description;

	/** Rewrite the file at the same size and restore its mtime, so only the text differs. */
	function rewriteInPlace(text: string): void {
		const before = statSync(skillFile);
		writeFileSync(skillFile, text);
		utimesSync(skillFile, before.atime, before.mtime);
		equal(statSync(skillFile).size, before.size);
	}

	function cacheWith(pancodeVersion: string, json: Record<string, unknown>): void {
		const stat = statSync(skillFile);
		const text = "name: probe\ndescription: Original one.";
		const entries = { [skillFile]: { mtimeMs: stat.mtimeMs, size: stat.size, text, json: JSON.stringify(json) } };
		writeFileSync(cacheFile(), JSON.stringify({ format: 1, pancodeVersion, entries }));
	}

	describe("skill frontmatter cache", () => {
		it("answers from the cache only while path, mtime, size, text and PanCode version all match", () => {
			mkdirSync(join(pancodeConfigDir(), "skills", "probe"), { recursive: true });
			writeFileSync(skillFile, skillText("Original one."));
			equal(description(), "Original one.");
			ok(existsSync(cacheFile()), "a parse is persisted");

			// A planted entry proves a later process reads the cache instead of parsing.
			cacheWith(readPancodeVersion(), { name: "probe", description: "From cache." });
			equal(description(), "From cache.");
			cacheWith("0.0.0-other", { name: "probe", description: "From cache." });
			equal(description(), "Original one.", "another PanCode version's cache is discarded");

			rewriteInPlace(skillText("Replaced one."));
			equal(description(), "Replaced one.", "an edit at the same size and mtime reparses");

			rmSync(skillFile);
			equal(description(), undefined);
			const persisted = JSON.parse(readFileSync(cacheFile(), "utf8")) as { entries: Record<string, unknown> };
			deepEqual(Object.keys(persisted.entries), [], "a deleted skill's entry is dropped");
		});

		it("reads a damaged cache file or entry as a miss and parses the source", () => {
			mkdirSync(join(pancodeConfigDir(), "skills", "probe"), { recursive: true });
			writeFileSync(skillFile, skillText("Original one."));
			for (const body of [
				"null",
				"[]",
				`{"format":1,"pancodeVersion":${JSON.stringify(readPancodeVersion())},"entries":null}`,
			]) {
				writeFileSync(cacheFile(), body);
				equal(description(), "Original one.", `cache body ${body}`);
			}

			const stat = statSync(skillFile);
			const text = "name: probe\ndescription: Original one.";
			const entries = { [skillFile]: { mtimeMs: stat.mtimeMs, size: stat.size, text, json: "{not json" } };
			writeFileSync(cacheFile(), JSON.stringify({ format: 1, pancodeVersion: readPancodeVersion(), entries }));
			equal(description(), "Original one.", "an entry whose JSON does not parse falls back to the source");
			const persisted = JSON.parse(readFileSync(cacheFile(), "utf8")) as { entries: Record<string, { json: string }> };
			deepEqual(JSON.parse(persisted.entries[skillFile]?.json ?? "null"), { name: "probe", description: "Original one." });
			equal(description(), "Original one.", "the replaced entry answers the next load");
		});

		it("parses a frontmatter with a recursive alias every time instead of caching it", () => {
			mkdirSync(join(pancodeConfigDir(), "skills", "probe"), { recursive: true });
			rmSync(cacheFile(), { force: true });
			writeFileSync(skillFile, "---\nname: probe\ndescription: Cyclic one.\nself: &s\n  again: *s\n---\nBody.\n");
			equal(description(), "Cyclic one.");
			equal(description(), "Cyclic one.");
			const persisted = existsSync(cacheFile())
				? (JSON.parse(readFileSync(cacheFile(), "utf8")) as { entries: Record<string, unknown> }).entries
				: {};
			equal(persisted[skillFile], undefined, "a cyclic parse is never cached");
		});

		it("creates no cache root while a read-only caller such as doctor loads skills", async () => {
			mkdirSync(join(pancodeConfigDir(), "skills", "probe"), { recursive: true });
			writeFileSync(skillFile, skillText("Original one."));
			rmSync(pancodeCachePath(), { recursive: true, force: true });
			resetXdgCache();
			equal(await withFrontmatterCacheReadOnly(async () => description()), "Original one.");
			equal(existsSync(pancodeCachePath()), false, "read-only doctor must not create the cache root or its marker");
		});

		it("serves agent recipe frontmatter from the same cache, so a boot does not reparse every builtin", async () => {
			const { discoverAgentRecipes } = await import("../../src/domains/agents/registry.js");
			const { resolvePackageRoot } = await import("../../src/core/package-root.js");
			const recipe = join(resolvePackageRoot(), "src", "domains", "agents", "builtins", "scout.md");
			const scout = () => discoverAgentRecipes(loadSkills, home).find((candidate) => candidate.id === "scout");
			const parsed = scout();
			ok(parsed);
			const persisted = JSON.parse(readFileSync(cacheFile(), "utf8")) as {
				entries: Record<string, { mtimeMs: number; size: number; text: string; json: string }>;
			};
			const entry = persisted.entries[recipe];
			ok(entry, "discovery persists each recipe's parse");
			const frontmatter = JSON.parse(entry.json) as Record<string, unknown>;
			persisted.entries[recipe] = { ...entry, json: JSON.stringify({ ...frontmatter, description: "From cache." }) };
			writeFileSync(cacheFile(), JSON.stringify(persisted));
			equal(scout()?.description, "From cache.", "a later discovery answers from the cache");
		});

		it("flushes nested passes only once when the outermost pass exits", async () => {
			const { discoverAgentRecipes } = await import("../../src/domains/agents/registry.js");
			mkdirSync(join(pancodeConfigDir(), "skills", "probe"), { recursive: true });
			writeFileSync(skillFile, skillText("Nested pass."));
			rmSync(cacheFile(), { force: true });

			let existsMidOuter = true;
			withFrontmatterCache(() => {
				equal(description(), "Nested pass.");
				existsMidOuter = existsSync(cacheFile());
				ok(discoverAgentRecipes(loadSkills, home).length > 0);
				existsMidOuter = existsMidOuter || existsSync(cacheFile());
			});
			equal(existsMidOuter, false, "inner loadSkills and discoverAgentRecipes passes must not flush mid-pass");
			ok(existsSync(cacheFile()), "outermost pass flushes the combined cache once on exit");
			const persisted = JSON.parse(readFileSync(cacheFile(), "utf8")) as { entries: Record<string, unknown> };
			ok(persisted.entries[skillFile], "combined cache retains skill entries parsed in the inner pass");
		});

		// Last: the switch holds for the rest of the process.
		it("keeps a repo script's parses in memory, so hub:pin and hub:review never read or write the user's cache", () => {
			mkdirSync(join(pancodeConfigDir(), "skills", "probe"), { recursive: true });
			writeFileSync(skillFile, skillText("Original one."));
			cacheWith(readPancodeVersion(), { name: "probe", description: "From cache." });
			const planted = readFileSync(cacheFile(), "utf8");
			keepFrontmatterCacheInMemory();
			equal(description(), "Original one.", "the user's cache is not read");
			rewriteInPlace(skillText("Replaced one."));
			equal(description(), "Replaced one.", "the in-memory cache still reparses an edit");
			equal(readFileSync(cacheFile(), "utf8"), planted, "the user's cache is not written");
			rmSync(pancodeCachePath(), { recursive: true, force: true });
			resetXdgCache();
			equal(description(), "Replaced one.");
			equal(existsSync(pancodeCachePath()), false, "no cache root is created");
		});
	});
});
