// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { deepStrictEqual, equal, ok } from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { parse } from "yaml";
import { runExtensionsAuthoring } from "../../src/cli/extensions-authoring.js";

test("the pipeline builds the release once and every later job consumes that artifact", () => {
	type Step = { uses?: string; run?: string; with?: Record<string, unknown> };
	type Job = {
		name?: string;
		needs?: string | string[];
		strategy?: { matrix?: { include?: Array<Record<string, unknown>> } };
		steps: Step[];
	};
	const workflow = parse(readFileSync(".github/workflows/ci.yml", "utf8")) as {
		jobs: Record<string, Job>;
	};
	const {
		"build-npm": buildNpm,
		build,
		"ci-22": ci22,
		"ci-24": ci24,
		install,
		"tested-run": tested,
		publish,
	} = workflow.jobs;
	ok(buildNpm?.steps.some((step) => step.run?.includes("scripts/release/build.mjs") && step.run.includes("--npm-only")));
	ok(
		buildNpm?.steps.some(
			(step) => step.uses?.startsWith("actions/upload-artifact@") && step.with?.name === "npm-tarball",
		),
	);
	ok([build?.needs].flat().includes("build-npm"), "build needs build-npm");
	ok(
		build?.steps.some(
			(step) =>
				step.run?.includes("scripts/release/build.mjs") &&
				step.run.includes("--from-npm") &&
				step.run.includes("--targets all"),
		),
	);
	ok(build?.steps.some((step) => step.uses?.startsWith("actions/upload-artifact@") && step.with?.name === "release"));
	const downloads = (job: { steps: Step[] }, artifact: string, outputs?: string): boolean =>
		job.steps.some(
			(step) =>
				step.uses?.startsWith("actions/download-artifact@") &&
				(outputs
					? step.with?.["artifact-ids"] === `\${{ ${outputs}.artifact-id }}` &&
						step.with["run-id"] === `\${{ ${outputs}.run-id }}` &&
						step.with["merge-multiple"] === true
					: step.with?.name === artifact && step.with["run-id"] === undefined),
		);
	ok(build && downloads(build, "npm-tarball"), "build downloads the npm-tarball artifact");
	ok(ci22?.name === "ci (22)" && ci24?.name === "ci (24)", "preserve branch-protection check names");
	for (const [name, job] of Object.entries({ ci22, ci24 })) {
		ok(job, name);
		ok([job.needs].flat().includes("build-npm"), `${name} needs build-npm`);
		ok(downloads(job, "npm-tarball"), `${name} downloads the built npm-tarball`);
		ok(
			job.steps.some(
				(step) =>
					step.run?.includes("scripts/ci/ci.mjs test") &&
					step.run.includes("--tier package") &&
					step.run.includes("--packed-install"),
			),
			`${name} runs package smoke and --packed-install against the built tarball`,
		);
	}
	ok(install && [install.needs].flat().includes("build"), "install needs build");
	ok(install && downloads(install, "release"), "install downloads the built release");
	// A release takes the artifact of the push run that built and tested its commit.
	ok(tested && downloads(tested, "release", "steps.find.outputs"), "tested-run downloads the push run's release");
	ok(publish?.needs === "tested-run", "publish needs tested-run");
	ok(downloads(publish, "release", "needs.tested-run.outputs"), "publish downloads the release tested-run checked");
	for (const [name, job] of Object.entries({ ci22, ci24, install, tested, publish }))
		ok(!job?.steps.some((step) => /build\.mjs|npm pack|run build/u.test(step.run ?? "")), `${name} builds nothing`);
	ok(install?.steps.some((step) => step.run?.includes("scripts/release/smoke.mjs")));
	ok(tested.steps.some((step) => step.run?.includes("scripts/release/tested-run.mjs find")));
	ok(publish.steps.some((step) => step.run?.includes("scripts/release/publish.mjs")));
});

test("the package's license files are the committed bytes and LICENSE is the only one", async () => {
	const module = "../../scripts/build/packed-license.mjs";
	const { packedLicenseProblems } = await import(module);
	const root = process.cwd();
	const pkg = JSON.parse(readFileSync(join(root, "package.json"), "utf8")) as { files?: string[] };
	const fileRules = pkg.files ?? [];
	ok(fileRules.includes("!packages/sdk/LICENSE"), "package.json must exclude packages/sdk/LICENSE");
	ok(
		!fileRules.some((rule) => rule === "packages/sdk/LICENSE" || rule === "packages/**"),
		"package.json must not include packages/sdk/LICENSE",
	);
	deepStrictEqual(packedLicenseProblems(root, ["LICENSE", "NOTICE"], root), []);

	const scratch = mkdtempSync(join(tmpdir(), "pancode-packed-license-"));
	try {
		const files = ["LICENSE", "NOTICE", "package.json"];
		const stage = () => {
			for (const name of files) writeFileSync(join(scratch, name), readFileSync(join(root, name)));
		};
		stage();
		deepStrictEqual(packedLicenseProblems(scratch, files, root), []);

		const license = readFileSync(join(root, "LICENSE"));
		const at = license.indexOf("Licensor");
		license.writeUInt8(license.readUInt8(at) ^ 0x20, at);
		writeFileSync(join(scratch, "LICENSE"), license);
		deepStrictEqual(packedLicenseProblems(scratch, files, root), ["packed LICENSE differs from the committed LICENSE"]);

		stage();
		mkdirSync(join(scratch, "packages/sdk"), { recursive: true });
		writeFileSync(join(scratch, "packages/sdk/LICENSE"), readFileSync(join(root, "packages/sdk/LICENSE")));
		ok(
			packedLicenseProblems(scratch, [...files, "packages/sdk/LICENSE"], root).some((problem: string) =>
				problem.startsWith("packages/sdk/LICENSE is in the package"),
			),
		);

		rmSync(join(scratch, "NOTICE"));
		deepStrictEqual(packedLicenseProblems(scratch, ["LICENSE", "package.json"], root), [
			"NOTICE is missing from the package",
		]);
	} finally {
		rmSync(scratch, { recursive: true, force: true });
	}
});

test("check-packed-install passes extensions init flags accepted by the authoring CLI", async () => {
	const script = readFileSync("scripts/ci/check-packed-install.mjs", "utf8");
	const match = /run\(bin\("pancode"\),\s*\[([^\]]*"extensions",\s*"init"[^\]]*)\]/u.exec(script);
	ok(match?.[1], "check-packed-install.mjs must invoke pancode extensions init");
	const scratch = mkdtempSync(join(tmpdir(), "pancode-check-packed-init-"));
	try {
		const targetDir = join(scratch, "packed-probe");
		const rawArgs = match[1].split(",").map((token) => token.trim());
		const argv = rawArgs.map((token) => (token.startsWith('"') && token.endsWith('"') ? JSON.parse(token) : targetDir));
		equal(argv[0], "extensions");
		equal(await runExtensionsAuthoring(argv.slice(1)), 0);
		ok(existsSync(join(targetDir, "pancode-extension.yaml")));
	} finally {
		rmSync(scratch, { recursive: true, force: true });
	}
});
