// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { deepStrictEqual, match, ok, strictEqual } from "node:assert/strict";
import { cpSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import path from "node:path";
import { it, type TestContext } from "node:test";
import { PANCODE_SELF_DEVELOPMENT_SKILLS } from "../../src/core/pancode-repo.js";
import { agentSkillToolPolicy, withModelSkillActivation } from "../../src/core/skill-activation.js";
import { loadRecipesFromDir } from "../../src/domains/agents/registry.js";
import { loadSkills, modelVisibleSkills } from "../../src/domains/hub/skills/loader.js";
import {
	clearPluginSnapshots,
	disablePlugin,
	installPlugin,
	listInstalledPlugins,
	pluginContentDigest,
} from "../../src/domains/plugins/index.js";
import { AUTONOMY_LEVELS, modelMayActivateSkills } from "../../src/lib/autonomy/autonomy.js";
import { createContextTool } from "../../src/tools/context/index.js";
import { headlessScratch, runCli } from "../harness/headless-run.js";
import {
	closeServer,
	seedOpenAICompatToolOrchestrator,
	startOpenAICompatFixture,
} from "../harness/openai-compat-fixture.js";
import { trustProjectPackages } from "../harness/project-trust.js";
import { isolatePancodeEnv } from "../harness/scratch-env.js";

async function fixture(t: TestContext, worktree = false) {
	const env = await isolatePancodeEnv("pancode-self-development-");
	t.after(() => {
		clearPluginSnapshots();
		env.restore();
	});
	const cwd = path.join(env.dir, "repo");
	mkdirSync(cwd);
	if (worktree) writeFileSync(path.join(cwd, ".git"), "gitdir: /fixture/worktree\n");
	else mkdirSync(path.join(cwd, ".git"));
	writeFileSync(
		path.join(cwd, "package.json"),
		JSON.stringify({ name: "@panstudio/pancode", repository: "https://github.com/PanStudio/pancode" }),
	);
	for (const marker of [
		"src/entry/orchestrator.ts",
		"src/worker/entry.ts",
		"src/domains/prompts/fragments/identity/pancode.md",
	]) {
		mkdirSync(path.dirname(path.join(cwd, marker)), { recursive: true });
		writeFileSync(path.join(cwd, marker), "fixture\n");
	}
	for (const name of PANCODE_SELF_DEVELOPMENT_SKILLS) {
		cpSync(
			new URL(`../../hub/packs/skills/meta/${name}/`, import.meta.url),
			path.join(cwd, "hub/packs/skills/meta", name),
			{
				recursive: true,
			},
		);
	}
	return { env, cwd };
}

for (const worktree of [false, true]) {
	it(`loads the two checkout skills through normal admission from a ${worktree ? "worktree" : "repository"} subdirectory`, async (t) => {
		const { env, cwd } = await fixture(t, worktree);
		const nested = path.join(cwd, "src");
		const list = loadSkills({ cwd: nested, home: env.dir });
		const source = modelVisibleSkills(list.items).filter((skill) => skill.sourceInfo.source === "self-development");
		deepStrictEqual(
			source.map((skill) => skill.name),
			[...PANCODE_SELF_DEVELOPMENT_SKILLS],
		);
		for (const level of AUTONOMY_LEVELS) {
			const context = createContextTool({ getCwd: () => nested, skillMarketplace: false });
			for (const name of PANCODE_SELF_DEVELOPMENT_SKILLS) {
				const pendingSkillPolicy = withModelSkillActivation(undefined, modelMayActivateSkills());
				const result = await context.run({ scope: "skills", name }, pendingSkillPolicy ? { pendingSkillPolicy } : {});
				strictEqual(result.kind, modelMayActivateSkills() ? "ok" : "error", level);
				if (result.kind === "ok") {
					ok(pendingSkillPolicy?.loadedSkillNames.has(name));
				} else match(result.message, /only the operator can activate/);
			}
		}
		const bound = withModelSkillActivation(agentSkillToolPolicy(["unrelated-skill"]), true);
		ok(bound);
		const denied = await createContextTool({ getCwd: () => nested }).run(
			{ scope: "skills", name: "pancode-dev" },
			{ pendingSkillPolicy: bound },
		);
		strictEqual(denied.kind, "error");
		if (denied.kind === "error") match(denied.message, /only its declared skill/);
	});
}

it("does not discover checkout skills outside the owning repo or when discovery is disabled", async (t) => {
	const { env, cwd } = await fixture(t);
	const nestedRepo = path.join(cwd, "nested");
	mkdirSync(path.join(nestedRepo, ".git"), { recursive: true });
	for (const input of [
		{ cwd, home: env.dir, disableDiscovery: true },
		{ cwd: nestedRepo, home: env.dir },
		{ cwd: env.dir, home: env.dir },
		{ cwd, home: env.dir, roots: [] },
	]) {
		strictEqual(
			loadSkills(input).items.some((skill) => skill.sourceInfo.source === "self-development"),
			false,
		);
	}
	rmSync(path.join(cwd, ".git"), { recursive: true });
	strictEqual(
		loadSkills({ cwd, home: env.dir }).items.some((skill) => skill.sourceInfo.source === "self-development"),
		false,
	);
});

it("honors hidden source skills and refuses source symlinks outside the checkout", async (t) => {
	const { env, cwd } = await fixture(t);
	const devPath = path.join(cwd, "hub/packs/skills/meta/pancode-dev/SKILL.md");
	writeFileSync(
		devPath,
		readFileSync(devPath, "utf8").replace("name: pancode-dev", "name: pancode-dev\ndisable-model-invocation: true"),
	);
	const testRoot = path.join(cwd, "hub/packs/skills/meta/pancode-test");
	const outside = path.join(env.dir, "outside");
	cpSync(testRoot, outside, { recursive: true });
	rmSync(testRoot, { recursive: true });
	symlinkSync(outside, testRoot, "dir");
	const loaded = loadSkills({ cwd, home: env.dir });
	strictEqual(
		modelVisibleSkills(loaded.items).some((skill) => PANCODE_SELF_DEVELOPMENT_SKILLS.some((name) => name === skill.name)),
		false,
	);
	strictEqual(
		modelVisibleSkills(loadSkills({ cwd: path.join(cwd, "src"), home: env.dir }).items).some((skill) =>
			PANCODE_SELF_DEVELOPMENT_SKILLS.some((name) => name === skill.name),
		),
		false,
	);
	ok(loaded.diagnostics.some((diagnostic) => /outside|escape/i.test(diagnostic.message)));
});

it("installed ownership prevents disabled or damaged packages from falling back to checkout skills", async (t) => {
	const { env, cwd } = await fixture(t);
	for (const [name, state] of [
		["pancode-dev", "disabled"],
		["pancode-test", "damaged"],
	] as const) {
		const source = path.join(cwd, "hub/packs/skills/meta", name);
		const installed = installPlugin(source, {
			cwd,
			scope: "project",
			expectedId: name,
			expectedDigest: pluginContentDigest(source),
		});
		trustProjectPackages(cwd, "plugins");
		const plugin = listInstalledPlugins(cwd).find((entry) => entry.id === name);
		ok(plugin?.loadable, JSON.stringify(installed.diagnostics));
		if (state === "disabled") {
			disablePlugin(name, { cwd, scope: "project" });
			trustProjectPackages(cwd, "plugins");
		} else writeFileSync(path.join(plugin.rootPath, "SKILL.md"), "damaged\n");
	}
	clearPluginSnapshots();
	for (const directory of [cwd, path.join(cwd, "src")]) {
		const loaded = loadSkills({ cwd: directory, home: env.dir });
		strictEqual(
			modelVisibleSkills(loaded.items).some((skill) =>
				PANCODE_SELF_DEVELOPMENT_SKILLS.some((name) => name === skill.name),
			),
			false,
		);
	}
});

for (const overridePath of ["pancode-dev/SKILL.md", "pancode-dev.md", "custom-name/SKILL.md"]) {
	it(`a native local override at ${overridePath} retains ownership from root and subdirectory`, async (t) => {
		const { env, cwd } = await fixture(t);
		const file = path.join(cwd, ".pancode/skills", overridePath);
		mkdirSync(path.dirname(file), { recursive: true });
		writeFileSync(
			file,
			"---\nname: pancode-dev\ndescription: Local override.\ndisable-model-invocation: true\n---\nLocal\n",
		);
		const loaded = loadSkills({ cwd, home: env.dir });
		strictEqual(loaded.items.find((skill) => skill.name === "pancode-dev")?.filePath, file);
		strictEqual(
			modelVisibleSkills(loaded.items).some((skill) => skill.name === "pancode-dev"),
			false,
		);
		strictEqual(
			modelVisibleSkills(loadSkills({ cwd: path.join(cwd, "src"), home: env.dir }).items).some(
				(skill) => skill.name === "pancode-dev",
			),
			false,
		);
	});
}

it("sends both self-development skill bodies on the first model request only in the enabled checkout", async (t) => {
	const { env, cwd } = await fixture(t);
	const scratch = headlessScratch("pancode-first-skill-request-");
	t.after(scratch.cleanup);
	const provider = await startOpenAICompatFixture("done");
	t.after(() => closeServer(provider.server));
	seedOpenAICompatToolOrchestrator(scratch.configDir, provider.url, "default");

	// The checkout fixture copies these same packs. Outside it, each body is still available on request.
	const outside = createContextTool({ getCwd: () => env.dir, skillMarketplace: false });
	const bundled = loadSkills({ cwd: env.dir, home: env.dir }).items;
	const bodies = [];
	for (const name of ["pancode-dev", "pancode-test"]) {
		const skill = bundled.find((item) => item.name === name && item.sourceInfo.source === "bundled");
		ok(skill?.content, `missing bundled ${name}`);
		const pendingSkillPolicy = withModelSkillActivation(undefined, true);
		ok(pendingSkillPolicy);
		const explicit = await outside.run({ scope: "skills", name }, { pendingSkillPolicy });
		ok(explicit.kind === "ok" && explicit.output.includes(skill.content), `explicit load of ${name}`);
		bodies.push({ name, content: skill.content });
	}

	for (const [workspace, flags, automatic] of [
		[cwd, [], true],
		[env.dir, [], false],
		[cwd, ["--no-skills"], false],
	] as const) {
		const first = provider.requests.length;
		const turn = await runCli(["--no-context-files", ...flags, "run", "Say hello."], {
			cwd: workspace,
			env: scratch.env,
		});
		strictEqual(turn.code, 0, turn.stderr);
		const messages = provider.requests[first]?.messages;
		ok(Array.isArray(messages), "expected a first chat request");
		const text = JSON.stringify(messages);
		for (const { name, content } of bodies) {
			for (const line of content.split("\n").filter(Boolean)) {
				strictEqual(text.includes(JSON.stringify(line).slice(1, -1)), automatic, `${name} in ${workspace} ${flags}`);
			}
		}
	}
});

it("binds the self-development skills to built-in edit recipes that require context only in PanCode's checkout", async (t) => {
	const env = await isolatePancodeEnv("pancode-self-development-recipes-");
	t.after(() => env.restore());
	const dir = path.join(import.meta.dirname, "../../src/domains/agents/builtins");
	const bound = (cwd: string, id: string) =>
		loadRecipesFromDir(loadSkills, { source: "builtin", dir, cwd }).find((recipe) => recipe.id === id)?.skills ?? [];
	const repo = path.resolve(import.meta.dirname, "../..");
	ok(bound(repo, "coder").includes("pancode-dev"));
	ok(bound(repo, "coder").includes("pancode-test"));
	// verifier and tester do not require context, so agent spec policy forbids binding them a skill.
	deepStrictEqual(
		bound(repo, "verifier").filter((name) => name.startsWith("pancode-")),
		[],
	);
	deepStrictEqual(
		bound(repo, "scout").filter((name) => name.startsWith("pancode-")),
		[],
	);
	const elsewhere = env.dir;
	deepStrictEqual(
		bound(elsewhere, "coder").filter((name) => name.startsWith("pancode-")),
		[],
	);
});
