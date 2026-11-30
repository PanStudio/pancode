// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { deepStrictEqual, notStrictEqual, ok, strictEqual } from "node:assert/strict";
import {
	cpSync,
	existsSync,
	linkSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	symlinkSync,
	unlinkSync,
	writeFileSync,
} from "node:fs";
import { createRequire, syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, it } from "node:test";
import type { runCommandVector } from "../../src/core/safe-exec.js";
import { resetXdgCache } from "../../src/core/xdg.js";
import { extensionContentDigest } from "../../src/domains/extensions/integrity.js";
import { createResourcesLoader } from "../../src/domains/hub/loader.js";
import {
	clearPluginSnapshots,
	disablePlugin,
	enabledPluginResourceRoots,
	enablePlugin,
	installPlugin,
	listInstalledPlugins,
	PLUGIN_SCHEMA,
	pluginBaseDir,
	pluginBoardViewSources,
	pluginContentDigest,
	pluginStatePath,
	readPluginManifest,
	reloadPluginResources,
	removePlugin,
	updatePlugin,
} from "../../src/domains/plugins/index.js";
import { trustProjectPackages } from "../harness/project-trust.js";
import { type IsolatedPancodeEnv, isolatePancodeEnv } from "../harness/scratch-env.js";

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

	it("parses declared board views and refuses a command that leaves the workspace", () => {
		const root = fixture();
		const view = { id: "lab", title: "Lab", command: ["uv", "run", "tools/check.py", "--json"] };
		rewriteManifest(root, (manifest) => {
			manifest.extensions = { "dev.pancode": { manifestVersion: 1, board: { views: [view] } } };
		});
		deepStrictEqual(readPluginManifest(root).manifest?.pancode.board, { views: [{ ...view, refresh: "turn" }] });
		for (const bad of [
			{ ...view, command: ["../outside/check"] },
			{ ...view, shell: true },
		]) {
			rewriteManifest(root, (manifest) => {
				manifest.extensions = { "dev.pancode": { manifestVersion: 1, board: { views: [bad] } } };
			});
			strictEqual(readPluginManifest(root).valid, false);
		}
	});

	it("runs a trusted user pack's board command only in a folder whose plugins the operator trusted", async () => {
		const root = fixture();
		rewriteManifest(root, (manifest) => {
			manifest.extensions = {
				"dev.pancode": {
					manifestVersion: 1,
					board: { views: [{ id: "lab", title: "Lab", command: ["uv", "run", "tools/check.py"] }] },
				},
			};
		});
		strictEqual(installPlugin(root, { cwd: project }).plugin?.trust, "trusted");
		const ran: string[] = [];
		const lab = (cwd: string) =>
			pluginBoardViewSources({
				cwd,
				run: async (file, args, options) => {
					ran.push(`${options?.cwd}: ${[file, ...args].join(" ")}`);
					return {
						launched: true,
						exitCode: 0,
						stdout: JSON.stringify({
							schema: "pancode.board.view/v1",
							title: "Lab",
							sections: [{ kind: "text", text: "ok" }],
						}),
						stderr: "",
					} as Awaited<ReturnType<typeof runCommandVector>>;
				},
			}).find((source) => source.id === "plugin:research-kit/lab");

		// A folder with no PanCode configuration carries no trust: the view lists, and its command never starts.
		const refused = await lab(project)?.load();
		const row = refused?.sections[0]?.kind === "status" ? refused.sections[0].rows[0] : undefined;
		strictEqual(row?.label, "not run");
		ok(row?.detail?.includes("/trust"));
		deepStrictEqual(ran, []);

		installPlugin(fixture("other-kit"), { cwd: project, scope: "project" });
		trustProjectPackages(project, "plugins");
		strictEqual((await lab(project)?.load())?.title, "Lab");
		deepStrictEqual(ran, [`${project}: uv run tools/check.py`]);
	});

	it("lists a project pack's board views while its approval is stale, each loading as one 'not run' row", async () => {
		const root = fixture("course-kit");
		rewriteManifest(root, (manifest) => {
			manifest.extensions = {
				"dev.pancode": {
					manifestVersion: 1,
					board: { views: [{ id: "lab", title: "Lab", command: ["uv", "run", "tools/check.py"] }] },
				},
			};
		});
		installPlugin(root, { cwd: project, scope: "project" });
		let ran = 0;
		const lab = pluginBoardViewSources({
			cwd: project,
			run: async () => {
				ran += 1;
				throw new Error("a blocked copy never runs");
			},
		}).find((source) => source.id === "plugin:course-kit/lab");
		const document = await lab?.load();
		const row = document?.sections[0]?.kind === "status" ? document.sections[0].rows[0] : undefined;
		strictEqual(row?.label, "not run");
		ok(row?.detail?.includes("/trust"));
		strictEqual(ran, 0);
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
		strictEqual(updatePlugin("research-kit", { cwd: project }).plugin?.version, "1.1.0");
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
		const result = updatePlugin("research-kit", { cwd: project });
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
});
