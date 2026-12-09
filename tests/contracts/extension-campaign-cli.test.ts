// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { strict as assert } from "node:assert";
import { mkdirSync, mkdtempSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import {
	type CampaignHost,
	CampaignUsageError,
	HELP,
	runCampaignCli,
} from "../../hub/packs/extensions/campaign/runtime/cli.ts";
import { emptyContextFacts } from "../../hub/packs/extensions/campaign/runtime/context-facts.ts";
import {
	type CampaignInput,
	type CampaignResult,
	emptyDigest,
} from "../../hub/packs/extensions/campaign/runtime/types.ts";

interface Setup {
	root: string;
	args: string[];
	host: (overrides?: Partial<CampaignHost>) => () => CampaignHost;
	runs: CampaignInput[];
}

function setup(): Setup {
	const root = mkdtempSync(join(tmpdir(), "campaign-cli-"));
	mkdirSync(join(root, "fixture"));
	writeFileSync(join(root, "roster.yaml"), JSON.stringify({ roster: [{ connection: "t", model: "m" }] }));
	writeFileSync(join(root, "answers.yaml"), "answers: []\n");
	const args = [
		"run",
		"--fixture",
		join(root, "fixture"),
		"--roster",
		join(root, "roster.yaml"),
		"--answers",
		join(root, "answers.yaml"),
		"--prompt",
		"go",
		"--out",
		join(root, "out"),
	];
	const runs: CampaignInput[] = [];
	const host =
		(overrides: Partial<CampaignHost> = {}) =>
		(): CampaignHost => ({
			path: (flag) => {
				const index = args.indexOf(flag);
				return args[index + 1] as string;
			},
			readText: (file) => readFileSync(file, "utf8"),
			yaml: async (text) => JSON.parse(text),
			answersRefusal: async () => null,
			yoloRefusal: async () => null,
			run: async (input) => {
				runs.push(input);
				return result(input, ["completed", "failed"]);
			},
			interrupted: () => false,
			...overrides,
		});
	return { root, args, host, runs };
}

function result(input: CampaignInput, statuses: Array<CampaignResult["entries"][number]["status"]>): CampaignResult {
	return {
		schemaVersion: 2,
		fixture: input.fixture,
		answers: input.answersFile,
		prompt: input.prompt,
		out: input.out,
		timeoutSeconds: input.timeoutSeconds,
		repeat: 1,
		autonomy: input.autonomy,
		grader: input.grader,
		arm: input.arm,
		startedAt: "2026-01-01T00:00:00.000Z",
		completedAt: "2026-01-01T00:01:00.000Z",
		canceled: false,
		entries: statuses.map((status, index) => ({
			schemaVersion: 2,
			arm: input.arm,
			index,
			repetition: 0,
			label: `e${index}`,
			connection: "t",
			model: "m",
			thinking: null,
			status,
			exitCode: status === "completed" ? 0 : 1,
			startedAt: null,
			wallMs: 1500,
			dir: join(input.out, `0${index + 1}-e${index}`),
			metrics: { ...emptyDigest(), gates: { reached: ["c1"], interviews: 1, answered: 1, unscripted: 0, unanswered: 0 } },
			completion: { claimed: "done", assessed: "partly_done", facts: ["failed_check"] },
			verification: null,
			grade:
				index === 0
					? {
							checks: [
								{ id: "hidden", execution: "succeeded", validation: "passed", exitCode: 0, durationMs: 9, passed: true },
								{ id: "edge", execution: "succeeded", validation: "failed", exitCode: 1, durationMs: 9, passed: false },
							],
							passed: 1,
							total: 2,
							error: null,
						}
					: null,
			context:
				index === 0
					? {
							...emptyContextFacts(),
							sessions: 1,
							window: 50_000,
							peakContextTokens: 41_234,
							pruned: { llm_summary: { count: 2, tokensRemoved: 30_000, triggers: { auto: 1, overflow: 1 } } },
							compactions: { committed: 2 },
						}
					: null,
			desk: null,
			error: status === "completed" ? null : "boom\nbang",
		})),
	};
}

const usage = (message: string): string => `error: campaign: ${message}\n  see pancode campaign --help\n`;

describe("campaign command line", () => {
	it("prints help for no command, --help and -h anywhere", async () => {
		const { host } = setup();
		for (const args of [[], ["--help"], ["run", "-h"], ["run", "--fixture", "x", "--help"]]) {
			const answer = await runCampaignCli(args, host());
			assert.equal(answer.exitCode, 0);
			assert.equal(answer.stdout, `${HELP}\n`);
		}
	});

	it("words usage errors as the core command did, in its order", async () => {
		const { args, host, root } = setup();
		const cases: Array<[string[], string]> = [
			[["frob"], "unknown campaign command: frob"],
			[["run"], "campaign run needs --fixture"],
			[["run", "--fixture", "f"], "campaign run needs --out"],
			[[...args, "--bogus"], "unknown option: --bogus"],
			[[...args, "stray"], "unexpected argument: stray"],
			[[...args, "--out", "o2"], "--out given more than once"],
			[[...args, "--timeout"], "--timeout needs a value"],
			[[...args, "--probe", "nocolon"], "--probe takes <extension>:<command>, got 'nocolon'"],
			[[...args, "--timeout", "0"], "--timeout takes a positive whole number of seconds"],
			[[...args, "--timeout", "86401"], "--timeout takes at most 86400 seconds"],
			[[...args, "--repeat", "x"], "--repeat takes a positive whole number"],
			[[...args, "--autonomy", "wild"], "--autonomy takes default or yolo"],
			[[...args.slice(0, 8), "  ", ...args.slice(9)], "campaign run needs --prompt"],
		];
		for (const [argv, message] of cases) {
			const answer = await runCampaignCli(argv, host());
			assert.equal(answer.stderr, usage(message), argv.join(" "));
			assert.equal(answer.exitCode, 2);
		}
		const missingFixture = args.map((arg) => (arg === join(root, "fixture") ? join(root, "nofix") : arg));
		const answer = await runCampaignCli(
			missingFixture,
			setup().host({ path: (flag) => missingFixture[missingFixture.indexOf(flag) + 1] as string }),
		);
		assert.equal(answer.stderr, usage(`--fixture ${join(root, "nofix")} does not exist`));
	});

	it("takes a value flag's next argument as its value even when it starts with --", async () => {
		const { args, host } = setup();
		const answer = await runCampaignCli([...args.slice(0, 8), "--json", ...args.slice(9)], host());
		assert.equal(answer.exitCode, 0);
	});

	it("prefixes the file to roster, answers and path refusals", async () => {
		const { args, host, root } = setup();
		writeFileSync(join(root, "bad.yaml"), JSON.stringify({ roster: [{ connection: "t" }] }));
		const roster = await runCampaignCli(
			args,
			host({
				readText: (file) => (file.endsWith("roster.yaml") ? JSON.stringify({ roster: [{ connection: "t" }] }) : ""),
			}),
		);
		assert.equal(
			roster.stderr,
			usage(`--roster ${join(root, "roster.yaml")}: roster[0].model: expected a non-empty string`),
		);
		const unreadable = await runCampaignCli(
			args,
			host({
				readText: () => {
					throw new Error("ENOENT: gone");
				},
			}),
		);
		assert.equal(unreadable.stderr, usage(`--roster ${join(root, "roster.yaml")}: cannot read the file: ENOENT: gone`));
		const answers = await runCampaignCli(args, host({ answersRefusal: async () => "answers: expected a list" }));
		assert.equal(answers.stderr, usage(`--answers ${join(root, "answers.yaml")}: answers: expected a list`));
		const inside = args.map((arg) => (arg === join(root, "out") ? join(root, "fixture", "sub") : arg));
		const nested = await runCampaignCli(inside, host({ path: (flag) => inside[inside.indexOf(flag) + 1] as string }));
		assert.equal(
			nested.stderr,
			usage(`--out ${join(root, "fixture", "sub")} is inside the fixture; the fixture is copied whole`),
		);
		symlinkSync(join(root, "fixture"), join(root, "fixture-link"));
		const viaLink = args.map((arg) =>
			arg === join(root, "fixture")
				? join(root, "fixture-link")
				: arg === join(root, "out")
					? join(root, "fixture", "sub")
					: arg,
		);
		const nestedViaLink = await runCampaignCli(
			viaLink,
			host({ path: (flag) => viaLink[viaLink.indexOf(flag) + 1] as string }),
		);
		assert.equal(
			nestedViaLink.stderr,
			usage(`--out ${join(root, "fixture", "sub")} is inside the fixture; the fixture is copied whole`),
		);
		const fileFixture = args.map((arg) => (arg === join(root, "fixture") ? join(root, "roster.yaml") : arg));
		const notDir = await runCampaignCli(
			fileFixture,
			host({ path: (flag) => fileFixture[fileFixture.indexOf(flag) + 1] as string }),
		);
		assert.equal(notDir.stderr, usage(`--fixture ${join(root, "roster.yaml")} is not a directory`));
		mkdirSync(join(root, "out"));
		writeFileSync(join(root, "out", "x"), "");
		const full = await runCampaignCli(args, host());
		assert.equal(full.exitCode, 2);
		assert.equal(full.stderr, usage(`--out ${join(root, "out")} already holds files; name an absent or empty directory`));
	});

	it("refuses a path no grant opened, and yolo the host cannot contain", async () => {
		const { args, host } = setup();
		const ungranted = await runCampaignCli(
			args,
			host({
				path: (flag) => {
					throw new CampaignUsageError(`${flag} not granted`);
				},
			}),
		);
		assert.equal(ungranted.stderr, usage("--fixture not granted"));
		const yolo = await runCampaignCli([...args, "--autonomy", "yolo"], host({ yoloRefusal: async () => "no sandbox" }));
		assert.equal(yolo.stderr, usage("no sandbox"));
	});

	it("passes a grader holding a catalog and no --out, and refuses any other", async () => {
		const { args, host, root, runs } = setup();
		const withGrader = (grader: string): string[] => [...args, "--grader", grader];
		const pathOf = (list: string[]) => (flag: string) => list[list.indexOf(flag) + 1] as string;
		mkdirSync(join(root, "grader"));
		const empty = withGrader(join(root, "grader"));
		assert.equal(
			(await runCampaignCli(empty, host({ path: pathOf(empty) }))).stderr,
			usage(`--grader ${join(root, "grader")} holds no .pancode/verifiers.yaml to judge with`),
		);
		mkdirSync(join(root, "grader", ".pancode"));
		writeFileSync(join(root, "grader", ".pancode", "verifiers.yaml"), "version: 2\nchecks: []\n");
		const holdsOut = withGrader(join(root, "grader")).map((arg) =>
			arg === join(root, "out") ? join(root, "grader", "out") : arg,
		);
		assert.equal(
			(await runCampaignCli(holdsOut, host({ path: pathOf(holdsOut) }))).stderr,
			usage(`--out ${join(root, "grader", "out")} is inside the grader; the grader is copied whole`),
		);
		const answer = await runCampaignCli(empty, host({ path: pathOf(empty) }));
		assert.equal(answer.exitCode, 0, answer.stderr);
		assert.equal(runs[0]?.grader, join(root, "grader"));
	});

	it("records --arm on the input and the summary, and refuses a label it cannot be", async () => {
		const { args, host, runs } = setup();
		const answer = await runCampaignCli([...args, "--arm", "fold-off"], host());
		assert.equal(runs[0]?.arm, "fold-off");
		assert.ok(answer.stdout.includes("\narm fold-off\nentries and logs under "));
		assert.equal(
			(await runCampaignCli([...args, "--arm", "-x y"], host())).stderr,
			usage("--arm takes at most 80 letters, digits and . _ @ / : + -, starting with a letter or digit"),
		);
	});

	it("runs with the answers text and the longest timeout by default, forwards --repeat, and gates --exit-code on fail", async () => {
		const { args, host, runs } = setup();
		const answer = await runCampaignCli([...args, "--json"], host());
		assert.equal(answer.exitCode, 0);
		assert.equal(runs[0]?.answers, "answers: []\n");
		assert.equal(runs[0]?.timeoutSeconds, 86_400);
		const document = JSON.parse(answer.stdout);
		assert.deepEqual(document.completion, { state: "completed", stopReason: null });
		assert.equal(document.verdict.aggregate, "partial");
		assert.equal((await runCampaignCli([...args, "--exit-code"], host())).exitCode, 1);

		const repeated = await runCampaignCli([...args, "--repeat", "2", "--json"], host());
		assert.equal(repeated.exitCode, 0);
		assert.equal(runs[2]?.repeat, 2);

		const allFailed = await runCampaignCli(
			[...args, "--json", "--exit-code"],
			host({ run: async (input) => result(input, ["failed", "unscripted"]) }),
		);
		assert.equal(allFailed.exitCode, 1);
		assert.equal(JSON.parse(allFailed.stdout).verdict.aggregate, "fail");
	});

	it("renders the table with its notes", async () => {
		const { args, host, root } = setup();
		const answer = await runCampaignCli(args, host());
		const lines = answer.stdout.split("\n");
		assert.match(
			lines[0] ?? "",
			/^ENTRY {2}STATUS +EXIT {2}DONE +GRADE {2}GATES {2}REFUSALS h\/t {2}LOOP {2}INPUT {2}FRESH {2}CACHED {2}OUTPUT {2}CONTEXT +WALL {2}DESK$/,
		);
		assert.match(
			lines[1] ?? "",
			/^e0 +completed +0 +done>partly_done +1\/2 +1 +0\/0 +0 +- +- +- +- +41\.2K\/50\.0K +1\.5s +-$/,
		);
		assert.ok(answer.stdout.includes("e0: context llm_summary 2 (auto 1, overflow 1) -30.0K; compactions committed 2"));
		assert.ok(answer.stdout.includes("e0: grade missed edge (failed)"));
		assert.ok(answer.stdout.includes("e1: boom / bang"));
		assert.ok(answer.stdout.includes("e0: completion facts failed_check"));
		assert.ok(answer.stdout.endsWith(`\nentries and logs under ${join(root, "out")}\n`));
	});

	it("reports any other failure with exit 1", async () => {
		const { args, host } = setup();
		const answer = await runCampaignCli(
			args,
			host({
				run: async () => {
					throw new Error("no runs service");
				},
			}),
		);
		assert.equal(answer.stderr, "error: campaign: no runs service\n");
		assert.equal(answer.exitCode, 1);
	});
});
