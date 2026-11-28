// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { deepStrictEqual, match, strictEqual, throws } from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	realpathSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { runPlaybookGraph } from "../../src/cli/playbook-graph.js";
import { runPlaybookValidate } from "../../src/cli/playbook-validate.js";
import { updateSettings } from "../../src/core/config.js";
import { DEFAULT_SETTINGS } from "../../src/core/defaults.js";
import { captureProjectSurface, recordProjectSurfaceTrust } from "../../src/core/workspace-trust.js";
import { pancodeStateDir } from "../../src/core/xdg.js";
import { parsePlaybook } from "../../src/domains/agents/playbook.js";
import { agentRoleFactsResolver } from "../../src/domains/dispatch/execution-role.js";
import { expectRedFailure } from "../../src/domains/dispatch/fleet-gate.js";
import { fleetRunCard, fleetRunCardText } from "../../src/domains/dispatch/fleet-run-card.js";
import { compileFleetRunPreview } from "../../src/domains/dispatch/fleet-run-preview.js";
import { grade } from "../../src/domains/dispatch/grading.js";
import { mergeWithheldDetail } from "../../src/domains/dispatch/merge-gate.js";
import { dispatchStubContext } from "../harness/dispatch-stub-context.js";
import { BUILDER_GRADE, cleanGradeFacts } from "../harness/grade-facts.js";
import { type IsolatedPancodeEnv, isolatePancodeEnv } from "../harness/scratch-env.js";

const CLI_ENTRY = fileURLToPath(new URL("../../src/cli/index.ts", import.meta.url));

/** Run a synchronous CLI entry with its output captured. */
function captured(run: () => number): { code: number; stdout: string; stderr: string } {
	const out = process.stdout.write.bind(process.stdout);
	const err = process.stderr.write.bind(process.stderr);
	let stdout = "";
	let stderr = "";
	process.stdout.write = ((chunk: string | Uint8Array) => {
		stdout += String(chunk);
		return true;
	}) as typeof process.stdout.write;
	process.stderr.write = ((chunk: string | Uint8Array) => {
		stderr += String(chunk);
		return true;
	}) as typeof process.stderr.write;
	try {
		return { code: run(), stdout, stderr };
	} finally {
		process.stdout.write = out;
		process.stderr.write = err;
	}
}

describe("playbook CLI variables", () => {
	let env: IsolatedPancodeEnv;
	let root: string;
	let previous: string;
	beforeEach(async () => {
		env = await isolatePancodeEnv("pancode-playbook-cli-");
		root = realpathSync(mkdtempSync(join(tmpdir(), "pancode-playbook-cli-")));
		mkdirSync(join(root, ".pancode", "playbooks"), { recursive: true });
		writeFileSync(
			join(root, ".pancode", "playbooks", "stage.md"),
			[
				"---",
				"version: 3",
				"name: stage",
				'description: "Stage one named fixture."',
				"steps:",
				"  - kind: code",
				"    id: stage",
				"    command: stage",
				'    args: ["{{fixture}}"]',
				"    scope: readonly",
				"    dependencies: []",
				"maxWorkers: 1",
				"onFailure: stop",
				"---",
				"",
				"Stage {{fixture}}.",
				"",
			].join("\n"),
		);
		writeFileSync(
			join(root, ".pancode", "playbooks", "commands.yaml"),
			[
				"version: 1",
				"commands:",
				"  stage:",
				"    argv: [node, -e, '0']",
				"    argumentSlots: [{name: fixture, maxLength: 64}]",
				"",
			].join("\n"),
		);
		previous = process.cwd();
		process.chdir(root);
	});
	afterEach(() => {
		process.chdir(previous);
		rmSync(root, { recursive: true, force: true });
		env.restore();
	});

	it("validates and graphs a code step's variable argument from --var", () => {
		const bare = captured(() => runPlaybookValidate(["stage"]));
		strictEqual(bare.code, 2, bare.stdout + bare.stderr);
		match(bare.stderr, /missing variable fixture/);
		const valid = captured(() => runPlaybookValidate(["stage", "--var", "fixture=r7", "--json"]));
		strictEqual(valid.code, 0, valid.stdout + valid.stderr);
		match(valid.stdout, /"valid": true/);
		const graph = captured(() => runPlaybookGraph(["--var", "fixture=r7", "stage", "--json"]));
		strictEqual(graph.code, 0, graph.stdout + graph.stderr);
		match(graph.stdout, /"command": "stage"/);
		const malformed = captured(() => runPlaybookValidate(["stage", "--var", "fixture"]));
		strictEqual(malformed.code, 2);
		match(malformed.stderr, /--var requires key=value/);
	});

	it("resolves a .md name or a path in the project playbooks directory to the bare name, and refuses others", () => {
		const inside = join(root, ".pancode", "playbooks", "stage.md");
		for (const spelling of ["stage.md", ".pancode/playbooks/stage.md", inside]) {
			const result = captured(() => runPlaybookValidate([spelling, "--var", "fixture=r7", "--json"]));
			strictEqual(result.code, 0, `${spelling}: ${result.stdout}${result.stderr}`);
		}
		writeFileSync(join(root, "stage.md"), readFileSync(inside, "utf8"));
		for (const spelling of ["./stage.md", join(root, "stage.md"), ".pancode/playbooks/../../stage.md"]) {
			const refused = captured(() => runPlaybookValidate([spelling, "--var", "fixture=r7"]));
			strictEqual(refused.code, 2, `${spelling}: ${refused.stdout}${refused.stderr}`);
			match(refused.stderr, /playbook path refused: .* pass a playbook name \(hello for .*hello\.md\) or a builtin name/);
		}
		const missing = captured(() => runPlaybookValidate(["absent.md"]));
		strictEqual(missing.code, 2);
		match(missing.stderr, /playbook not found: .*absent\.md \(and no builtin named 'absent'\); pass a playbook name/);
	});

	it("exits 2 for a parse, schema, or unknown-dependency error in text and --json (SPEC L7a row 7)", () => {
		const path = join(root, ".pancode", "playbooks", "stage.md");
		const source = readFileSync(path, "utf8");
		const broken: ReadonlyArray<[string, RegExp]> = [
			["---\nversion: 3\nsteps: [ {kind: agent\n---\n", /invalid YAML/],
			[source.replace("scope: readonly", "scope: everywhere"), /stage\.md: \/steps\/0/],
			[source.replace("dependencies: []", "dependencies: [absent]"), /unknown dependency 'absent'/],
		];
		for (const [text, diagnostic] of broken) {
			writeFileSync(path, text);
			const plain = captured(() => runPlaybookValidate(["stage", "--var", "fixture=r7"]));
			strictEqual(plain.code, 2, plain.stdout + plain.stderr);
			match(plain.stderr, diagnostic);
			const json = captured(() => runPlaybookValidate(["stage", "--var", "fixture=r7", "--json"]));
			strictEqual(json.code, 2, json.stdout + json.stderr);
			match(json.stdout, /"valid": false/);
			// `playbook graph` refuses the same playbook with the same code.
			const graph = captured(() => runPlaybookGraph(["stage", "--var", "fixture=r7"]));
			strictEqual(graph.code, 2, graph.stdout + graph.stderr);
			match(graph.stderr, diagnostic);
		}
	});

	it("preflights a route from the trusted project settings layer fleet run reads", () => {
		writeFileSync(
			join(root, ".pancode", "playbooks", "routed.md"),
			[
				"---",
				"version: 5",
				"name: routed",
				'description: "One routed agent step."',
				"steps:",
				"  - kind: agent",
				"    id: build",
				"    agent: coder",
				"    connection: project-route",
				"    scope: readonly",
				"    dependencies: []",
				"maxWorkers: 1",
				"onFailure: stop",
				"---",
				"",
				"Build it.",
				"",
			].join("\n"),
		);
		writeFileSync(
			join(root, ".pancode", "settings.local.yaml"),
			"version: 2\nconnections:\n  - id: project-route\n    runtime: openai-compat\n    url: http://127.0.0.1:1/v1\n    defaultModel: fixture\n",
		);
		// Version 5 enforces write boundaries, which compare a git checkout.
		execFileSync("git", ["init", "-q"], { cwd: root });
		const untrusted = captured(() => runPlaybookValidate(["routed"]));
		// SPEC L7a row 7: exit 2, as `fleet run routed` refuses it.
		strictEqual(untrusted.code, 2);
		// The preflight fleet run shares, so the diagnostic reads the same from both commands.
		match(untrusted.stderr, /preflight failed: unknown connection 'project-route' at step 'build'/);
		recordProjectSurfaceTrust(root, "settings", captureProjectSurface(root, "settings").contentHash as string);
		const trusted = captured(() => runPlaybookValidate(["routed"]));
		strictEqual(trusted.code, 0, `${trusted.stdout}${trusted.stderr}`);
		const graph = captured(() =>
			runPlaybookGraph(["routed", "--json"], (step) => ({
				connectionId: step.connection ?? "unrouted",
				wireModelId: "fixture",
				nodeId: "local",
			})),
		);
		strictEqual(graph.code, 0, `${graph.stdout}${graph.stderr}`);
		deepStrictEqual(
			(JSON.parse(graph.stdout) as { waves: Array<{ steps: Array<{ route: unknown }> }> }).waves[0]?.steps[0]?.route,
			{ connectionId: "project-route", model: "fixture", nodeId: "local" },
		);
	});
	it("refuses shadow agents during playbook validation", () => {
		const path = join(root, ".pancode", "playbooks", "stage.md");
		const source = readFileSync(path, "utf8");
		for (const agent of ["scout", "oracle", "provenance", "researcher", "world-knowledge"]) {
			writeFileSync(
				path,
				source.replace(
					/ {2}- kind: code[\s\S]*? {4}dependencies: \[\]/,
					`  - kind: agent\n    id: stage\n    agent: ${agent}\n    scope: readonly\n    dependencies: []`,
				),
			);
			const result = captured(() => runPlaybookValidate(["stage", "--var", "fixture=r7", "--json"]));
			strictEqual(result.code, 2, result.stdout + result.stderr);
			match(result.stdout, /reserved for PanCode internal orchestration/);
		}
	});

	it("refuses a shadow agent before fleet writes a run journal", async () => {
		const path = join(root, ".pancode", "playbooks", "stage.md");
		writeFileSync(
			path,
			readFileSync(path, "utf8").replace(
				/ {2}- kind: code[\s\S]*? {4}dependencies: \[\]/,
				"  - kind: agent\n    id: stage\n    agent: scout\n    scope: readonly\n    dependencies: []",
			),
		);
		process.env.HOME = env.dir;
		updateSettings((settings) => {
			settings.connections.push({
				id: "fixture",
				runtime: "openai-compat",
				url: "http://127.0.0.1:1/v1",
				defaultModel: "fixture",
			});
			settings.fleet.default.connection = "fixture";
			settings.fleet.default.model = "fixture";
		});
		const { runFleetCommand } = await import("../../src/cli/fleet.js");
		strictEqual(await runFleetCommand(["run", "stage", "--var", "fixture=r7"]), 2);
		const runs = join(pancodeStateDir(), "fleet-runs");
		deepStrictEqual(existsSync(runs) ? readdirSync(runs) : [], []);
	});

	it("answers a fleet run a drained admission gate denied with a refused result, not a completed one", () => {
		writeFileSync(
			join(root, ".pancode", "playbooks", "one.md"),
			[
				"---",
				"version: 3",
				"name: one",
				'description: "One agent step."',
				"steps:",
				"  - kind: agent",
				"    id: one",
				"    agent: coder",
				"    scope: readonly",
				"    dependencies: []",
				"maxWorkers: 1",
				"onFailure: stop",
				"---",
				"",
				"Do one thing.",
				"",
			].join("\n"),
		);
		process.env.HOME = env.dir;
		updateSettings((settings) => {
			settings.connections.push({
				id: "fixture",
				runtime: "openai-compat",
				url: "http://127.0.0.1:1/v1",
				defaultModel: "fixture",
			});
			settings.fleet.default.connection = "fixture";
			settings.fleet.default.model = "fixture";
		});
		const cli = (args: ReadonlyArray<string>) =>
			spawnSync(process.execPath, ["--import", import.meta.resolve("tsx"), CLI_ENTRY, ...args], {
				cwd: root,
				env: { ...process.env, NO_COLOR: "1" },
				encoding: "utf8",
			});
		const drain = cli(["fleet", "admission", "drain"]);
		strictEqual(drain.status, 0, drain.stderr);
		const run = cli(["fleet", "run", "one", "--output-format", "json"]);
		strictEqual(run.status, 2, run.stderr);
		const result = JSON.parse(run.stdout) as {
			exitCode: number;
			completion: unknown;
			causes: Array<{ code: string; message?: string }>;
		};
		strictEqual(result.exitCode, 2);
		deepStrictEqual(result.completion, { state: "refused", stopReason: null });
		strictEqual(result.causes[0]?.code, "not_started", run.stdout);
		match(result.causes[0]?.message ?? "", /capacity is draining/);
		// Refused before a root is minted: no root record, so no failed root in fleet list (fleet finding 12).
		const listed = cli(["fleet", "list", "--json"]);
		strictEqual(listed.status, 0, listed.stderr);
		deepStrictEqual((JSON.parse(listed.stdout) as { roots: unknown[] }).roots, [], listed.stdout);
		// Streamed, the refused run answers with its fleet_end alone: it never announced a start it did not make.
		const streamed = cli(["fleet", "run", "one", "--output-format", "stream-json"]);
		strictEqual(streamed.status, 2, streamed.stderr);
		const events = streamed.stdout
			.split("\n")
			.filter((line) => line.trim().length > 0)
			.map((line) => (JSON.parse(line) as { type: string }).type);
		deepStrictEqual(events, ["fleet_end"], streamed.stdout);
	});

	it("refuses consumer agy acp during headless fleet playbook runs before any step launches", () => {
		writeFileSync(
			join(root, ".pancode", "playbooks", "agy-role.md"),
			[
				"---",
				"version: 3",
				"name: agy-role",
				'description: "Role routed to consumer agy acp."',
				"steps:",
				"  - kind: agent",
				"    id: review",
				"    agent: reviewer",
				"    scope: workspace",
				"    dependencies: []",
				"maxWorkers: 1",
				"onFailure: stop",
				"---",
				"",
				"Review the workspace.",
				"",
			].join("\n"),
		);
		process.env.HOME = env.dir;
		updateSettings((settings) => {
			settings.integrations.externalAgents.entries = [
				{
					id: "antigravity",
					command: "agy",
					args: ["acp"],
					toolGovernance: "pancode-policy",
					roles: { reviewer: {} },
				},
			];
		});
		const run = spawnSync(
			process.execPath,
			["--import", import.meta.resolve("tsx"), CLI_ENTRY, "fleet", "run", "agy-role", "--output-format", "json"],
			{ cwd: root, env: { ...process.env, NO_COLOR: "1" }, encoding: "utf8" },
		);
		strictEqual(run.status, 2, `${run.stdout}\n${run.stderr}`);
		const result = JSON.parse(run.stdout) as {
			exitCode: number;
			completion: unknown;
			causes: Array<{ code: string; message?: string }>;
		};
		strictEqual(result.exitCode, 2);
		deepStrictEqual(result.completion, { state: "refused", stopReason: null });
		match(
			result.causes[0]?.message ?? "",
			/runs consumer Antigravity \(agy acp\), which is restricted to interactive, single-user sessions/u,
		);
	});

	it("names a worktree run's kept worktree, its committed branch and the land command in fleet_end", () => {
		writeFileSync(
			join(root, ".pancode", "playbooks", "wt.md"),
			[
				"---",
				"version: 3",
				"name: wt",
				'description: "Build in a task worktree."',
				"steps:",
				"  - {kind: code, id: build, command: build, scope: worktree, dependencies: []}",
				"maxWorkers: 1",
				"onFailure: stop",
				"---",
				"",
				"Build it.",
				"",
			].join("\n"),
		);
		writeFileSync(
			join(root, ".pancode", "playbooks", "commands.yaml"),
			"version: 1\ncommands:\n  build:\n    argv: [node, -e, \"require('node:fs').writeFileSync('built.txt','built')\"]\n",
		);
		writeFileSync(join(root, ".gitignore"), ".pancode/\n");
		const repo = (...args: string[]) => execFileSync("git", ["-C", root, ...args], { encoding: "utf8" }).trim();
		repo("init", "-q");
		repo("-c", "user.name=Contract", "-c", "user.email=contract@example.invalid", "add", ".gitignore");
		repo("-c", "user.name=Contract", "-c", "user.email=contract@example.invalid", "commit", "-qm", "base");
		const run = spawnSync(
			process.execPath,
			["--import", import.meta.resolve("tsx"), CLI_ENTRY, "fleet", "run", "wt", "--output-format", "json"],
			{ cwd: root, env: { ...process.env, NO_COLOR: "1" }, encoding: "utf8" },
		);
		strictEqual(run.status, 0, run.stderr);
		const end = JSON.parse(run.stdout) as {
			rootId: string;
			worktree?: { path: string; branch: string; commit: string | null; preview: string; land: string };
		};
		const branch = `pancode/task/${end.rootId}`;
		deepStrictEqual(
			{ ...end.worktree, path: undefined },
			{
				path: undefined,
				branch,
				commit: repo("rev-parse", branch),
				preview: `pancode fleet land ${end.rootId}`,
				land: `pancode fleet land ${end.rootId} --yes`,
			},
			run.stdout,
		);
		strictEqual(readFileSync(join(end.worktree?.path ?? "", "built.txt"), "utf8"), "built");
		strictEqual(repo("show", `${branch}:built.txt`), "built");
	});

	it("validates expect: red playbook rules and test-first red grading", () => {
		const valid = parsePlaybook(
			[
				"---",
				"version: 3",
				"name: tdd-valid",
				'description: "Valid test-first playbook."',
				"steps:",
				"  - {id: red, agent: coder, scope: worktree, expect: red, dependencies: []}",
				"  - {id: green, agent: coder, scope: worktree, dependencies: [red]}",
				"maxWorkers: 1",
				"onFailure: stop",
				"---",
				"Goal.",
			].join("\n"),
			"tdd-valid.md",
		);
		const firstStep = valid.steps[0];
		strictEqual(firstStep?.kind, "agent");
		strictEqual(firstStep.expect, "red");
		throws(
			() =>
				parsePlaybook(
					[
						"---",
						"version: 3",
						"name: bad-readonly",
						'description: "Readonly cannot expect red."',
						"steps:",
						"  - {id: red, agent: coder, scope: readonly, expect: red, dependencies: []}",
						"  - {id: green, agent: coder, scope: worktree, dependencies: [red]}",
						"maxWorkers: 1",
						"onFailure: stop",
						"---",
						"Goal.",
					].join("\n"),
					"bad-readonly.md",
				),
			/scope readonly cannot/u,
		);
		throws(
			() =>
				parsePlaybook(
					[
						"---",
						"version: 3",
						"name: bad-leaf",
						'description: "Leaf step cannot expect red."',
						"steps:",
						"  - {id: red, agent: coder, scope: worktree, expect: red, dependencies: []}",
						"maxWorkers: 1",
						"onFailure: stop",
						"---",
						"Goal.",
					].join("\n"),
					"bad-leaf.md",
				),
			/a later step must depend on it/u,
		);
		throws(
			() =>
				parsePlaybook(
					[
						"---",
						"version: 3",
						"name: bad-code",
						'description: "Code step cannot expect red."',
						"steps:",
						"  - {kind: code, id: red, command: test, scope: worktree, expect: red, dependencies: []}",
						"  - {id: green, agent: coder, scope: worktree, dependencies: [red]}",
						"maxWorkers: 1",
						"onFailure: stop",
						"---",
						"Goal.",
					].join("\n"),
					"bad-code.md",
				),
			/must not have additional properties/u,
		);
		throws(
			() =>
				parsePlaybook(
					[
						"---",
						"version: 2",
						"name: bad-v2",
						'description: "v2 cannot use expect."',
						"steps:",
						"  - {id: red, agent: coder, scope: worktree, expect: red, dependencies: []}",
						"  - {id: green, agent: coder, scope: worktree, dependencies: [red]}",
						"maxWorkers: 1",
						"onFailure: stop",
						"---",
						"Goal.",
					].join("\n"),
					"bad-v2.md",
				),
			/expect: red requires playbook version: 3|must not have additional properties|version: 3/u,
		);

		const passed = grade(
			BUILDER_GRADE,
			cleanGradeFacts({ assurance: { value: "compromised", expectedRed: true, cause: "node --test failed" } }),
		);
		strictEqual(passed.outcome, "succeeded");
		const failed = grade(
			BUILDER_GRADE,
			cleanGradeFacts({ assurance: { value: "compromised", cause: "node --test failed" } }),
		);
		strictEqual(failed.outcome, "failed");
		strictEqual(failed.outcomeCode, "assurance_compromised");

		strictEqual(expectRedFailure("compromised"), null);
		strictEqual(expectRedFailure("verified"), "expected_red_not_observed");
		strictEqual(expectRedFailure(undefined), "expected_red_not_observed");

		const redBranch = {
			assurance: "compromised" as const,
			contract: null,
			output: null,
			branch: "pancode/task/red-step",
			failedChecks: ["node --test"],
		};
		match(mergeWithheldDetail(redBranch) ?? "", /merge withheld:/u);
		strictEqual(mergeWithheldDetail({ ...redBranch, expectedRed: true }), null);
		match(
			mergeWithheldDetail({
				...redBranch,
				expectedRed: true,
				removedTests: ["tests/a.test.ts: it('existing')"],
			}) ?? "",
			/removes existing test cases/u,
		);

		const agents = dispatchStubContext({ settings: DEFAULT_SETTINGS }).getContract("agents");
		strictEqual(agents !== null, true);
		const preview = compileFleetRunPreview({
			workspaceRoot: root,
			name: valid.name,
			vars: {},
			getAgentSpec: (id) => agents?.getSpec(id) ?? null,
			roleFacts: agentRoleFactsResolver((id) => agents?.getSpec(id) ?? null),
			resolveRoute: () => ({
				connectionId: "conn-a",
				wireModelId: "model-a",
				nodeId: "local",
			}),
			load: () => ({
				commands: null,
				playbook: valid,
			}),
		});
		strictEqual(preview.ok, true, preview.ok ? "" : preview.diagnostics.join("; "));
		if (preview.ok) {
			strictEqual(preview.preview.waves[0]?.steps[0]?.expect, "red");
			const card = fleetRunCard(preview.preview);
			strictEqual(card.waves[0]?.steps[0]?.expect, "red");
			match(fleetRunCardText(card), /expect red/u);
		}
	});
});
