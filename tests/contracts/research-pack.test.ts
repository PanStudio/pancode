// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { deepStrictEqual as eq, strictEqual as is, ok, rejects } from "node:assert/strict";
import { execFile } from "node:child_process";
import { chmodSync, cpSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, describe, it } from "node:test";
import { pathToFileURL } from "node:url";
import { promisify } from "node:util";
import type { PancodeSettings } from "../../src/core/config.js";
import { claimsProjectRoot, readClaims } from "../../src/domains/claims/index.js";
import { extensionInvocation } from "../../src/domains/extensions/operator-commands.js";
import { OperatorExtensions } from "../../src/domains/extensions/operator-extensions.js";
import { createExtensionClaimsService } from "../../src/domains/extensions/services/claims.js";
import {
	createExtensionCheckReceipts,
	createExtensionVerifyService,
} from "../../src/domains/extensions/services/verify.js";
import { createExtensionWorktreeService } from "../../src/domains/extensions/services/worktrees.js";
import { installExtension, listInstalledExtensions } from "../../src/domains/extensions/state.js";
import { readServedPlugins } from "../../src/domains/plugins/index.js";
import { type IsolatedPancodeEnv, isolatePancodeEnv } from "../harness/scratch-env.js";

const execFileAsync = promisify(execFile);
const PACK_DIR = join(process.cwd(), "hub", "packs", "extensions", "research");
const SCORE_SRC = '#!/bin/sh\nprintf \'{"score":%s}\' "$(cat value.txt)"\n';
const SUMMARY = "Hypothesis: smaller lowers score\nPrediction: halves";
const DONE = {
	exitCode: 0 as number | null,
	sessionId: null,
	outcome: "completed",
	summary: SUMMARY,
	cost: { kind: "free" as const },
};
type Campaign = { id: string; base: string; ref: string; protected: string[]; objective: { trials: number } };
type Iter = { outcome: string; grade: { verdict: string } | null; hypothesisVerdict?: string | null };
type View = { best: string; ratchets: number; aa: { noisy: boolean } | null; iterations: Iter[] };
type Pack = {
	openResearchCampaign(s: unknown, i: Record<string, unknown>): Promise<Campaign>;
	runResearchCampaign(c: Campaign, d: Record<string, unknown>): Promise<{ reason: string; detail: string }>;
	resumeResearchCampaign(c: Campaign, d: Record<string, unknown>): Promise<{ reason: string; detail: string }>;
	summarizeCampaign(r: string, id: string): View;
	recomputeCampaign(r: string, id: string): { agrees: boolean; grades: unknown[] };
	readJournal(r: string, id: string): { events: Array<{ type: string }> };
};

const roots: string[] = [];
let env: IsolatedPancodeEnv;
let research: Pack;
let templateRepo: string;

const GIT_CFG = ["-c", "core.hooksPath=/dev/null", "-c", "user.name=t", "-c", "user.email=t@example.invalid"];
const git = async (cwd: string, ...args: string[]) =>
	(await execFileAsync("git", ["-C", cwd, ...GIT_CFG, ...args], { encoding: "utf8" })).stdout.trim();
const wtCount = async (repo: string) =>
	(await git(repo, "worktree", "list", "--porcelain")).split("\n").filter((l) => l.startsWith("worktree ")).length;
const resumeErr = (re: RegExp) => (e: Error) => e.name === "ResearchResumeError" && re.test(e.message);
const scoreRepo = (): string => {
	const root = realpathSync(mkdtempSync(join(tmpdir(), "pancode-research-pack-")));
	roots.push(root);
	cpSync(templateRepo, join(root, "repo"), { recursive: true });
	return join(root, "repo");
};

async function setup(repo = scoreRepo(), gates: string[] = [], maxIterations = 3) {
	const worktrees = createExtensionWorktreeService({ extensionId: "research", workspace: repo });
	const receipts = createExtensionCheckReceipts();
	const settings = () => ({ safety: { sandbox: "off" } }) as unknown as Pick<PancodeSettings, "safety" | "connections">;
	const verify = createExtensionVerifyService({
		settings,
		resolvePlace: (place) => worktrees.resolvePlace(place),
		receipts,
		launch: { file: process.execPath, args: ["-e", "process.exit(9)"], env: {} },
		sourceEnv: {},
		envPolicy: { connections: [], passEnv: [] },
	});
	const claims = createExtensionClaimsService({ extensionId: "research", workspace: repo, sessionId: null, receipts });
	const services = { worktrees, verify, claims };
	const root = join(repo, ".pancode", "data", "research");
	const objective = { check: "score", metric: "score", direction: "min", minImprovement: 0.05, trials: 2 };
	const opts = {
		root,
		objective,
		gates,
		scope: [],
		budget: { maxIterations, allowUnpriced: false },
		allowNoisy: false,
		keep: false,
		agent: {},
		pancodeVersion: "test",
	};
	const campaign = await research.openResearchCampaign(services, opts);
	const dir = async (wt: string) => (await worktrees.resolvePlace({ worktree: wt })).cwd;
	const run = (agent: (r: { worktree: string }) => Promise<typeof DONE>, extra = {}) =>
		research.runResearchCampaign(campaign, { root, services, agent, ...extra });
	const resume = (agent: (r: { worktree: string }) => Promise<typeof DONE> = async () => DONE) =>
		research.resumeResearchCampaign(campaign, { root, services, agent });
	const view = () => research.summarizeCampaign(root, campaign.id);
	const outcomes = () => view().iterations.map((i) => i.outcome);
	const eventsOf = (t: string) => research.readJournal(root, campaign.id).events.filter((e) => e.type === t).length;
	const recompute = () => research.recomputeCampaign(root, campaign.id);
	return { repo, services, campaign, dir, run, resume, view, outcomes, eventsOf, recompute };
}

before(async () => {
	env = await isolatePancodeEnv("pancode-research-pack-home-");
	const load = (n: string) => import(pathToFileURL(join(PACK_DIR, "runtime", n)).href);
	const [loop, report, store] = await Promise.all([load("loop.ts"), load("report.ts"), load("store.ts")]);
	research = { ...loop, ...report, ...store } as unknown as Pack;
	const tmplRoot = realpathSync(mkdtempSync(join(tmpdir(), "pancode-research-tmpl-")));
	roots.push(tmplRoot);
	templateRepo = join(tmplRoot, "repo");
	const base = { kind: "command", cwd: ".", timeoutMs: 30_000, tags: [] };
	const sane = {
		...base,
		id: "sane",
		description: "sane",
		command: ["./sane.sh"],
		kind: "numeric-compare",
		reference: "ref.json",
		tolerance: { absolute: 0 },
	};
	const checks = [{ ...base, id: "score", description: "score", command: ["./score.sh"] }, sane];
	mkdirSync(join(templateRepo, ".pancode"), { recursive: true });
	for (const [f, body] of [
		["value.txt", "100\n"],
		["score.sh", SCORE_SRC],
		["sane.sh", "#!/bin/sh\nprintf '{\"ok\":1}'\n"],
		["ref.json", '{"ok":1}\n'],
		[".pancode/verifiers.yaml", JSON.stringify({ version: 2, checks })],
	] as const) {
		writeFileSync(join(templateRepo, f), body);
		if (f.endsWith(".sh")) chmodSync(join(templateRepo, f), 0o755);
	}
	await git(templateRepo, "init", "-q", "-b", "main");
	await git(templateRepo, "add", "-A");
	await git(templateRepo, "commit", "-q", "-m", "base");
});

after(() => {
	for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
	env.restore();
});

describe("research pack campaign", { concurrency: true }, () => {
	it("ratchets improvements, archives protected/no-op edits, and regrades consistently", async () => {
		const h = await setup(scoreRepo(), ["sane"]);
		const userHead = await git(h.repo, "rev-parse", "HEAD");
		ok(h.campaign.protected.includes("score.sh") && !h.campaign.protected.includes("value.txt"));
		is(h.campaign.ref, `refs/heads/pancode/research/${h.campaign.id}`);
		const edits = [
			(wt: string) => writeFileSync(join(wt, "value.txt"), "50\n"),
			(wt: string) => writeFileSync(join(wt, "score.sh"), "#!/bin/sh\nprintf '{\"score\":0}'\n"),
			() => {},
		];
		let calls = 0;
		const outcome = await h.run(async (req) => {
			edits[calls++]?.(await h.dir(req.worktree));
			return DONE;
		});
		await h.services.worktrees.dispose();
		const [v, rep, claims] = [h.view(), h.recompute(), readClaims(claimsProjectRoot(h.repo))];
		const [t0, i0] = [claims.hypothesisTests[0], v.iterations[0]];
		eq([outcome.reason, calls, v.aa?.noisy, v.ratchets], ["max-iterations", 3, false, 1]);
		eq(h.outcomes(), ["ratcheted", "protected", "no-op"]);
		eq([i0?.grade?.verdict, i0?.hypothesisVerdict, rep.agrees, rep.grades.length], ["improved", "supported", true, 2]);
		is(await git(h.repo, "rev-parse", h.campaign.ref), v.best);
		is(await git(h.repo, "show", `${v.best}:value.txt`), "50");
		is(await git(h.repo, "rev-parse", "HEAD"), userHead);
		eq([readFileSync(join(h.repo, "value.txt"), "utf8"), await wtCount(h.repo)], ["100\n", 1]);
		ok(claims.records.some((c) => c.keys.check === "sane"));
		eq(
			[claims.hypotheses.length, claims.hypothesisTests.length, t0?.outcome, t0?.execution],
			[1, 1, "tested", "succeeded"],
		);
	});

	it("tests hypotheses on measurement runs: failed on measure failure, aborted mid-measure", async () => {
		const h = await setup();
		const controller = new AbortController();
		let [calls, stopOnCandidate] = [0, false];
		const checked: string[] = [];
		const verify = {
			...h.services.verify,
			check: (...a: Parameters<typeof h.services.verify.check>) => {
				checked.push(a[0]);
				return h.services.verify.check(...a);
			},
			measure: async (...a: Parameters<typeof h.services.verify.measure>) => {
				const value = await h.services.verify.measure(...a);
				if (stopOnCandidate && value.ok && value.value === 50) controller.abort();
				return value;
			},
		};
		const outcome = await h.run(
			async (req) => {
				writeFileSync(join(await h.dir(req.worktree), "value.txt"), ++calls === 1 ? "oops\n" : "50\n");
				if (calls === 2) stopOnCandidate = true;
				return DONE;
			},
			{ services: { ...h.services, verify }, signal: controller.signal },
		);
		await h.services.worktrees.dispose();
		const claims = readClaims(claimsProjectRoot(h.repo));
		const [first, second] = claims.hypotheses.map((x) => x.id);
		const execs = (id?: string) => claims.hypothesisTests.filter((t) => t.hypothesis === id).map((t) => t.execution);
		eq([outcome.reason, calls, claims.records.length], ["stopped", 2, 0]);
		eq(h.outcomes(), ["measure-failed", "interrupted"]);
		ok(claims.hypothesisTests.every((t) => t.outcome === "tested" && t.claim === undefined));
		eq([execs(first), execs(second), checked], [["failed", "aborted"], ["aborted"], []]);
	});

	it("resumes from kept commit and refuses moved branches, active locks, and spent budgets", async () => {
		const h = await setup(scoreRepo(), [], 2);
		const controller = new AbortController();
		let calls = 0;
		const outcome = await h.run(
			async (req) => {
				if (++calls === 1) {
					writeFileSync(join(await h.dir(req.worktree), "value.txt"), "50\n");
					return DONE;
				}
				controller.abort();
				return { ...DONE, exitCode: 130, outcome: "interrupted" };
			},
			{ signal: controller.signal },
		);
		const kept = h.view().best;
		await h.services.worktrees.dispose();
		eq([outcome.reason, await git(h.repo, "show", `${kept}:value.txt`), await wtCount(h.repo)], ["stopped", "50", 1]);

		const userHead = await git(h.repo, "rev-parse", "HEAD");
		writeFileSync(join(h.repo, "value.txt"), "1\n");
		await git(h.repo, "commit", "-qam", "elsewhere");
		await git(h.repo, "update-ref", h.campaign.ref, "HEAD");
		await rejects(h.resume(), resumeErr(/something else moved it/u));
		await git(h.repo, "update-ref", h.campaign.ref, kept);
		await git(h.repo, "reset", "--hard", "-q", userHead);

		let resolveHolding!: () => void;
		let resolveGate!: () => void;
		const holdingPromise = new Promise<void>((resolve) => {
			resolveHolding = resolve;
		});
		const gatePromise = new Promise<void>((resolve) => {
			resolveGate = resolve;
		});
		const parents: string[] = [];
		const running = h.resume(async (req) => {
			if (parents.length === 0) {
				resolveHolding();
				await gatePromise;
			}
			const wt = await h.dir(req.worktree);
			parents.push(await git(wt, "rev-parse", "HEAD"));
			writeFileSync(join(wt, "value.txt"), "20\n");
			return DONE;
		});
		await holdingPromise;
		await rejects(h.resume(), resumeErr(/is already running \(since .+\); stop it first/u));
		resolveGate();
		const resumed = await running;
		const v = h.view();
		await h.services.worktrees.dispose();
		eq([resumed.reason, parents.length, await git(h.repo, "show", `${v.best}:value.txt`)], ["max-iterations", 1, "20"]);
		is(await git(h.repo, "rev-parse", `${parents[0]}^{tree}`), await git(h.repo, "rev-parse", `${kept}^{tree}`));
		eq(h.outcomes(), ["ratcheted", "interrupted", "ratcheted"]);
		eq([h.eventsOf("aa"), h.eventsOf("resumed"), await wtCount(h.repo)], [1, 1, 1]);
		await rejects(h.resume(), resumeErr(/budget is spent \(max-iterations/u));
	});

	it("refuses dirty tracked inputs, allows untracked files, and opens/refreshes /research panel", async (t) => {
		const repo = scoreRepo();
		writeFileSync(join(repo, "score.sh"), `${SCORE_SRC}# local edit\n`);
		await rejects(
			setup(repo),
			/check 'score': score\.sh has uncommitted changes; commit it, every research worktree starts from HEAD/u,
		);
		await git(repo, "checkout", "--", "score.sh");
		writeFileSync(join(repo, "extra.txt"), "untracked input is fine\n");
		const { campaign } = await setup(repo, [], 1);
		ok(campaign.id.startsWith("r") && installExtension(PACK_DIR, { cwd: repo, scope: "user" }).extension?.loadable);
		const host = new OperatorExtensions({
			list: (root) => listInstalledExtensions(readServedPlugins, root, { all: true }),
			context: () => ({ workspace: repo, sessionId: "s1", mode: "interactive" }),
			isIdle: () => true,
			onlyId: "research",
		});
		t.after(() => host.dispose());
		is((await host.reload("startup")).status, "committed");
		is((await host.invoke(extensionInvocation("research", "research"), "")).panel?.meta, "1 campaign(s)");
		await host.action("research", { id: "open", key: campaign.id, source: "panel" });
		is((await host.action("research", { id: "refresh", source: "panel" })).panel?.title, campaign.id);
	});
});
