// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";
import { isDeepStrictEqual } from "node:util";
import ts from "typescript";
import { parse as parseYaml } from "yaml";
import { collectFiles, fail, gitIgnored, readRoot, root, runProcess } from "./context.js";

export function checkCiScripts(): void {
	type Step = {
		"continue-on-error"?: boolean;
		env?: Record<string, string>;
		run?: string;
		uses?: string;
		with?: Record<string, unknown>;
	};
	type Job = {
		name?: string;
		if?: string;
		needs?: string | string[];
		environment?: string;
		permissions?: Record<string, string>;
		strategy?: { matrix?: { node?: number[] } };
		"continue-on-error"?: boolean;
		steps?: Step[];
	};
	const ci = parseYaml(readRoot(".github/workflows/ci.yml")) as {
		on?: Record<string, unknown>;
		permissions?: Record<string, string>;
		jobs?: Record<string, Job>;
	};
	const jobs = ci.jobs ?? {};
	if (!isDeepStrictEqual(Object.keys(ci.on ?? {}), ["push", "pull_request", "workflow_dispatch"]))
		fail("ci-scripts", "ci.yml runs on push, pull_request and workflow_dispatch");
	if (!isDeepStrictEqual(ci.permissions, { contents: "read" }))
		fail("ci-scripts", "ci.yml defaults to read-only contents");
	const releaseJobs = ["tested-run", "publish"];
	const releaseOnly = `\${{ github.event_name == 'workflow_dispatch' && inputs.release }}`;
	const pushOnlyJobs = new Set(["test", "panterm-macos", "panterm-linux-win", "build", "install"]);
	const requiredChecks = new Set(["ci-22", "ci-24"]);
	const nonReleaseIf = `\${{ !inputs.release }}`;
	const pushOnlyIf = `\${{ !inputs.release && github.event_name != 'pull_request' }}`;
	const requiredCheckIf = `\${{ always() && !inputs.release }}`;
	for (const [name, job] of Object.entries(jobs)) {
		if (!releaseJobs.includes(name) && job.permissions !== undefined)
			fail("ci-scripts", `only the release jobs declare permissions; ${name} inherits read-only contents`);
		const expectedIf = requiredChecks.has(name) ? requiredCheckIf : pushOnlyJobs.has(name) ? pushOnlyIf : nonReleaseIf;
		if (!releaseJobs.includes(name) && (job.if ?? "") !== expectedIf)
			fail("ci-scripts", `a release dispatch builds and tests nothing; ${name} must use ${expectedIf}`);
		if (name !== "publish" && job.environment !== undefined)
			fail("ci-scripts", `only the publish job runs in an environment; ${name} names ${job.environment}`);
		if (job["continue-on-error"]) fail("ci-scripts", "gate jobs must propagate failures");
		for (const step of job.steps ?? []) {
			if (step["continue-on-error"] || step.run?.includes("--ignore-scripts"))
				fail("ci-scripts", "steps must propagate failures and lifecycle hooks");
			if (step.uses && !/@[0-9a-f]{40}$/u.test(step.uses)) fail("ci-scripts", `ci.yml must pin ${step.uses}`);
		}
	}
	if (jobs["ci-22"]?.name !== "ci (22)" || jobs["ci-24"]?.name !== "ci (24)")
		fail("ci-scripts", "preserve the branch-protection check names ci (22) and ci (24)");
	for (const major of ["22", "24"] as const) {
		const job = jobs[`ci-${major}`];
		const needed = Array.isArray(job?.needs) ? job.needs : job?.needs ? [job.needs] : [];
		if (!needed.includes("build-npm")) fail("ci-scripts", `ci (${major}) must consume build-npm`);
		const first = job?.steps?.[0];
		if (first?.env?.BUILD_RESULT !== `\${{ needs.build-npm.result }}` || !first.run?.includes("exit 1"))
			fail("ci-scripts", `ci (${major}) must fail first when build-npm did not succeed`);
		if (
			!job?.steps?.some((step) => step.run?.includes("scripts/ci/ci.mjs test") && step.run.includes("--packed-install"))
		)
			fail("ci-scripts", `ci (${major}) must verify the built npm tarball with --packed-install`);
	}
	const testJobTiers = new Set(
		(jobs.test?.steps ?? []).flatMap((step) => {
			if (!step.run?.includes("scripts/ci/ci.mjs test")) return [];
			const match = /--tier\s+([a-z,]+)/u.exec(step.run);
			return match?.[1]?.split(",").filter(Boolean) ?? [];
		}),
	);
	for (const tier of ["core", "gui"])
		if (!testJobTiers.has(tier))
			fail("ci-scripts", `the push-run test job must run the ${tier} tier against the built tarball`);
	const pantermMacos = jobs["panterm-macos"];
	if (pantermMacos?.name !== "panterm (macos)")
		fail("ci-scripts", "preserve the panterm (macos) job name that tested-run.mjs requires");
	if (
		!pantermMacos?.steps?.some(
			(step) =>
				step.run?.includes("apps/panterm/macos/build.sh") &&
				step.run.includes("--target all") &&
				step.run.includes("darwin-arm64") &&
				step.run.includes("darwin-x64"),
		)
	)
		fail("ci-scripts", "panterm-macos must build and check both darwin-arm64 and darwin-x64 archives");
	if (
		!pantermMacos?.steps?.some(
			(step) => step.uses?.startsWith("actions/upload-artifact@") && step.with?.name === "panterm-macos",
		)
	)
		fail("ci-scripts", "panterm-macos must upload the panterm-macos artifact");
	const pantermLinuxWin = jobs["panterm-linux-win"];
	if (pantermLinuxWin?.name !== "panterm (linux, windows)")
		fail("ci-scripts", "preserve the panterm (linux, windows) job name that tested-run.mjs requires");
	if (
		!pantermLinuxWin?.steps?.some(
			(step) =>
				step.run?.includes("apps/panterm/build.sh") &&
				step.run.includes("x86_64-unknown-linux-gnu") &&
				step.run.includes("x86_64-pc-windows-msvc") &&
				step.run.includes("--accept-ms-crt-sdk-license") &&
				step.run.includes("apps/panterm/scripts/pack-archive.py") &&
				step.run.includes("linux-x64.tar.gz") &&
				step.run.includes("win-x64.zip"),
		)
	)
		fail("ci-scripts", "panterm-linux-win must build, pack and check both linux-x64 and win-x64 archives");
	if (
		!pantermLinuxWin?.steps?.some(
			(step) => step.uses?.startsWith("actions/upload-artifact@") && step.with?.name === "panterm-linux-win",
		)
	)
		fail("ci-scripts", "panterm-linux-win must upload the panterm-linux-win artifact");
	const buildNeeds = Array.isArray(jobs.build?.needs) ? jobs.build.needs : jobs.build?.needs ? [jobs.build.needs] : [];
	if (!buildNeeds.includes("panterm-macos")) fail("ci-scripts", "build must consume panterm-macos");
	if (!buildNeeds.includes("panterm-linux-win")) fail("ci-scripts", "build must consume panterm-linux-win");
	for (const artifact of ["panterm-macos", "panterm-linux-win"]) {
		if (
			!jobs.build?.steps?.some(
				(step) => step.uses?.startsWith("actions/download-artifact@") && step.with?.name === artifact,
			)
		)
			fail("ci-scripts", `build must download the ${artifact} artifact`);
	}
	if (
		!jobs.build?.steps?.some(
			(step) =>
				step.run?.includes("scripts/release/build.mjs") &&
				step.run.includes('--panterm-dir "$RUNNER_TEMP/panterm-macos"') &&
				step.run.includes('--panterm-dir "$RUNNER_TEMP/panterm-linux-win"'),
		)
	)
		fail("ci-scripts", "build must pass both panterm-macos and panterm-linux-win --panterm-dir flags to build.mjs");
	const tested = jobs["tested-run"];
	const publish = jobs.publish;
	if (tested?.name !== "tested run" || publish?.name !== "publish")
		fail("ci-scripts", "preserve the release job names tested run and publish that tested-run.mjs skips");
	if (tested?.if !== releaseOnly || tested.needs !== undefined || tested.environment !== undefined)
		fail("ci-scripts", "tested-run starts a release dispatch, before the release environment asks for approval");
	if (!isDeepStrictEqual(tested?.permissions, { contents: "read", actions: "read" }))
		fail("ci-scripts", "tested-run reads contents and the push run's artifact, nothing more");
	if (publish?.environment !== "release" || publish.if !== releaseOnly || publish.needs !== "tested-run")
		fail("ci-scripts", "publish runs only for a release dispatch, after tested-run, behind the release environment");
	if (
		!isDeepStrictEqual(publish?.permissions, {
			contents: "read",
			actions: "read",
			"id-token": "write",
			attestations: "write",
		})
	)
		fail("ci-scripts", "publish holds read-only contents and actions plus the OIDC identity for npm and attestations");
	const pinnedNpmInstall = /^npm install --global npm@\d+\.\d+\.\d+$/u;
	const publishSteps = publish?.steps ?? [];
	const pinnedIndex = publishSteps.findIndex((step) => typeof step.run === "string" && pinnedNpmInstall.test(step.run));
	const checkedPublishSteps =
		pinnedIndex >= 0
			? publishSteps.map((step, index) => {
					if (index !== pinnedIndex) return step;
					const { run: _run, ...rest } = step;
					return rest;
				})
			: publishSteps;
	if (/pnpm|npm (?:install|pack|ci)\b|build\.mjs/u.test(JSON.stringify([tested?.steps, checkedPublishSteps])))
		fail("ci-scripts", "a release ships the files the push run tested; it installs and builds nothing");
	if (/NPM_TOKEN|NODE_AUTH_TOKEN/u.test(readRoot(".github/workflows/ci.yml")))
		fail("ci-scripts", "npm is published through trusted publishing; no workflow holds an npm token");
	const labels = parseYaml(readRoot(".github/workflows/report-labels.yml"));
	if (!isDeepStrictEqual(labels.permissions, { contents: "read", issues: "write" }))
		fail("ci-scripts", "report-labels.yml may only read contents and write issues");
	for (const job of Object.values(labels.jobs ?? {}) as Array<{
		permissions?: unknown;
		"continue-on-error"?: boolean;
		steps?: Array<{ "continue-on-error"?: boolean; run?: string; uses?: string; with?: { script?: string } }>;
	}>) {
		if (job.permissions !== undefined) fail("ci-scripts", "report-labels.yml jobs inherit the workflow permissions");
		if (job["continue-on-error"]) fail("ci-scripts", "gate jobs must propagate failures");
		for (const step of job.steps ?? []) {
			if (step["continue-on-error"]) fail("ci-scripts", "steps must propagate failures and lifecycle hooks");
			if (step.uses && !/@[0-9a-f]{40}$/u.test(step.uses)) fail("ci-scripts", `report-labels.yml must pin ${step.uses}`);
			if (`${step.run ?? ""}${step.with?.script ?? ""}`.includes("${{"))
				fail("ci-scripts", "report-labels.yml must not interpolate expressions into a step");
		}
	}
	if (existsSync(join(root, ".github/workflows/pages.yml")))
		fail("ci-scripts", "keep the existing gh-pages deployment without a duplicate main-triggered workflow");
}

export async function checkHubPin(): Promise<void> {
	const result = await runProcess("node", ["--import", "tsx", "scripts/hub/pin-hub.ts", "--check"], {});
	if (result.status !== 0) fail("hub-pin", result.output.trim());
}

export async function checkThirdPartyNotices(): Promise<void> {
	const result = await runProcess("node", ["scripts/build/third-party-notices.mjs", "--check"], {});
	if (result.status !== 0) fail("third-party-notices", result.output.trim());
}

export async function checkLicenseHeaders(): Promise<void> {
	const result = await runProcess("node", ["scripts/maint/license-headers.mjs", "--check"], {});
	if (result.status !== 0) fail("license-headers", result.output.trim());
}

export async function checkRuntimeRegistration(): Promise<void> {
	const drift = (await import("../build/build-runtime-registration.js")).runtimeRegistrationDrift();
	if (drift !== null) fail("runtime-registration", drift);
}

export async function checkSiteDocsSnapshot(): Promise<void> {
	const result = await runProcess("python3", ["site/sync-docs.py", "--check"], {});
	if (result.status !== 0) {
		fail("site-docs-snapshot", `${result.output.trim()}\nrun python3 site/sync-docs.py --worktree and commit the result`);
	}
}

const GITIGNORED_REFERENCE_ROOTS = ["scripts", "src"];
const GITIGNORED_REFERENCE_EXEMPT = (path: string): boolean => path === "dist" || path.startsWith("dist/");

interface GitignoredReferenceHit {
	file: string;
	line: number;
	joinedPath: string;
}

function repoRootAnchors(source: ts.SourceFile): Set<string> {
	const anchors = new Set<string>();
	const visit = (node: ts.Node): void => {
		if (
			ts.isVariableDeclaration(node) &&
			ts.isIdentifier(node.name) &&
			node.initializer?.getText(source).includes("import.meta.url")
		) {
			anchors.add(node.name.text);
		}
		ts.forEachChild(node, visit);
	};
	visit(source);
	return anchors;
}

function gitignoredReferenceHits(absolute: string, anchors: Set<string>): GitignoredReferenceHit[] {
	const text = readFileSync(absolute, "utf8");
	const source = ts.createSourceFile(absolute, text, ts.ScriptTarget.ESNext, true);
	const hits: GitignoredReferenceHit[] = [];
	const visit = (node: ts.Node): void => {
		if (
			ts.isCallExpression(node) &&
			ts.isIdentifier(node.expression) &&
			["join", "resolve"].includes(node.expression.text)
		) {
			const [first, ...rest] = node.arguments;
			if (first && ts.isIdentifier(first) && anchors.has(first.text) && rest.length > 0) {
				const segments: string[] = [];
				for (const argument of rest) {
					if (ts.isStringLiteral(argument)) segments.push(argument.text);
					else break;
				}
				if (segments.length === rest.length && segments.length > 0) {
					const joinedPath = segments.join("/").replaceAll(/\/+/g, "/");
					hits.push({
						file: relative(root, absolute).replaceAll("\\", "/"),
						line: source.getLineAndCharacterOfPosition(node.getStart(source)).line + 1,
						joinedPath,
					});
				}
			}
		}
		ts.forEachChild(node, visit);
	};
	visit(source);
	return hits;
}

export function checkGitignoredReference(): void {
	const candidates: GitignoredReferenceHit[] = [];
	for (const area of GITIGNORED_REFERENCE_ROOTS) {
		const extensions = area === "scripts" ? [".ts", ".mjs", ".js"] : [".ts"];
		for (const absolute of collectFiles([join(root, area)], extensions)) {
			const text = readFileSync(absolute, "utf8");
			if (!text.includes("import.meta.url")) continue;
			const source = ts.createSourceFile(absolute, text, ts.ScriptTarget.ESNext, true);
			const anchors = repoRootAnchors(source);
			if (anchors.size === 0) continue;
			candidates.push(...gitignoredReferenceHits(absolute, anchors));
		}
	}
	if (candidates.length === 0) return;
	const ignored = gitIgnored(candidates.map((hit) => hit.joinedPath));
	const offenders = candidates.filter(
		(hit) => ignored.has(hit.joinedPath) && !GITIGNORED_REFERENCE_EXEMPT(hit.joinedPath),
	);
	if (offenders.length > 0) {
		fail(
			"gitignored-reference",
			`a gitignored path is joined onto this checkout's own root, so it is absent on a fresh clone:\n  ${offenders
				.map((hit) => `${hit.file}:${hit.line} resolves ${hit.joinedPath}`)
				.join("\n  ")}`,
		);
	}
}

export function checkTrackedIgnored(): void {
	let listed: string;
	try {
		listed = execFileSync("git", ["ls-files", "-z", "--cached", "--ignored", "--exclude-per-directory=.gitignore"], {
			cwd: root,
			encoding: "utf8",
			stdio: ["ignore", "pipe", "ignore"],
			maxBuffer: 64 * 1024 * 1024,
		});
	} catch {
		return;
	}
	const tracked = listed.split("\0").filter((path) => path.length > 0);
	if (tracked.length === 0) return;
	const shown = tracked.slice(0, 20);
	const more = tracked.length > shown.length ? `\n  ...and ${tracked.length - shown.length} more` : "";
	fail(
		"tracked-ignored",
		`${tracked.length} tracked path(s) match .gitignore; run \`git rm --cached\` on them or narrow the rule:\n  ${shown.join("\n  ")}${more}`,
	);
}
