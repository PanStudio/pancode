// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
/**
 * CI workflow security and release-integrity checks for `.github/workflows/ci.yml`
 * and `scripts/ci/panterm-pins.json`. Replaces the older `checkCiScripts` in
 * `scripts/hygiene/repo-and-ci.ts` so path-gated runs and SHA-256-pinned PanTerm
 * reuse are checked alongside every release-integrity invariant.
 */
import { existsSync } from "node:fs";
import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { parse as parseYaml } from "yaml";
import { fail, readRoot, root } from "../hygiene/context.js";
import { readPantermLockVersion } from "../release/panterm.mjs";
import { readPantermPins } from "./panterm-reuse.mjs";

export function checkCiWorkflow(): void {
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

	const releaseJobs = new Set(["tested-run", "publish"]);
	const readActionsJobs = new Set(["panterm-macos", "panterm-linux-win"]);
	const releaseOnly = `\${{ github.event_name == 'workflow_dispatch' && inputs.release }}`;
	const fullPushOnlyJobs = new Set(["test", "panterm-macos", "panterm-linux-win", "build", "install"]);
	const fullPushIf = `\${{ !inputs.release && github.event_name != 'pull_request' && needs.classify.outputs.scope == 'full' }}`;
	const fullAnyIf = `\${{ !inputs.release && needs.classify.outputs.scope == 'full' }}`;
	const nonReleaseIf = `\${{ !inputs.release }}`;
	const requiredCheckIf = `\${{ always() && !inputs.release }}`;

	for (const [name, job] of Object.entries(jobs)) {
		if (!releaseJobs.has(name)) {
			if (readActionsJobs.has(name)) {
				if (!isDeepStrictEqual(job.permissions, { contents: "read", actions: "read" }))
					fail("ci-scripts", `${name} may hold only read-only contents and actions permissions`);
			} else if (job.permissions !== undefined) {
				fail("ci-scripts", `only release and panterm-reuse jobs declare permissions; ${name} inherits read-only contents`);
			}
			const expectedIf =
				name === "ci-22" || name === "ci-24"
					? requiredCheckIf
					: fullPushOnlyJobs.has(name)
						? fullPushIf
						: name === "build-npm"
							? fullAnyIf
							: nonReleaseIf;
			if ((job.if ?? "") !== expectedIf) fail("ci-scripts", `${name} must use ${expectedIf} (got ${job.if ?? "(none)"})`);
		}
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
		if (!needed.includes("build-npm") || !needed.includes("classify") || !needed.includes("check"))
			fail("ci-scripts", `ci (${major}) must consume classify, check and build-npm`);
		const first = job?.steps?.[0];
		if (first?.env?.BUILD_RESULT !== `\${{ needs.build-npm.result }}` || !first.run?.includes("exit 1"))
			fail("ci-scripts", `ci (${major}) must fail first when upstream checks or build-npm did not succeed`);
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
		!pantermMacos?.steps?.some((step) => step.run?.includes("scripts/ci/panterm-reuse.mjs fetch macos")) ||
		!pantermMacos?.steps?.some(
			(step) =>
				step.run?.includes("apps/panterm/macos/build.sh") &&
				step.run.includes("--target all") &&
				step.run.includes("darwin-arm64") &&
				step.run.includes("darwin-x64"),
		)
	)
		fail(
			"ci-scripts",
			"panterm-macos must support SHA-256-pinned reuse and build/check both darwin-arm64 and darwin-x64 archives",
		);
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
		!pantermLinuxWin?.steps?.some((step) => step.run?.includes("scripts/ci/panterm-reuse.mjs fetch linux-win")) ||
		!pantermLinuxWin?.steps?.some((step) => step.run?.includes("scripts/ci/panterm-reuse.mjs check-glyphs")) ||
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
		fail(
			"ci-scripts",
			"panterm-linux-win must support SHA-256-pinned reuse with glyph verification and build/pack/check both linux-x64 and win-x64 archives",
		);
	if (
		!pantermLinuxWin?.steps?.some(
			(step) => step.uses?.startsWith("actions/upload-artifact@") && step.with?.name === "panterm-linux-win",
		)
	)
		fail("ci-scripts", "panterm-linux-win must upload the panterm-linux-win artifact");

	const buildNeeds = Array.isArray(jobs.build?.needs) ? jobs.build.needs : jobs.build?.needs ? [jobs.build.needs] : [];
	for (const dep of ["classify", "build-npm", "panterm-macos", "panterm-linux-win"])
		if (!buildNeeds.includes(dep)) fail("ci-scripts", `build must consume ${dep}`);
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
		fail("ci-scripts", "publish holds read-only contents and actions plus OIDC identity for npm and attestations");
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
	const labels = parseYaml(readRoot(".github/workflows/report-labels.yml")) as {
		permissions?: Record<string, string>;
		jobs?: Record<
			string,
			{
				permissions?: unknown;
				"continue-on-error"?: boolean;
				steps?: Array<{ "continue-on-error"?: boolean; run?: string; uses?: string; with?: { script?: string } }>;
			}
		>;
	};
	if (!isDeepStrictEqual(labels.permissions, { contents: "read", issues: "write" }))
		fail("ci-scripts", "report-labels.yml may only read contents and write issues");
	for (const job of Object.values(labels.jobs ?? {})) {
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

	// Validate SHA-256-pinned PanTerm archive manifest against apps/panterm/upstream.lock.
	try {
		const pins = readPantermPins();
		const lockVersion = readPantermLockVersion();
		if (pins.pantermVersion !== lockVersion) {
			fail(
				"ci-scripts",
				`scripts/ci/panterm-pins.json pantermVersion (${pins.pantermVersion}) disagrees with apps/panterm/upstream.lock (${lockVersion})`,
			);
		}
	} catch (error) {
		fail("ci-scripts", error instanceof Error ? error.message : String(error));
	}
}
