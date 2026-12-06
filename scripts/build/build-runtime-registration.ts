#!/usr/bin/env node
// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
/**
 * Generates src/domains/extensions/runtime-registration.mjs from packages/sdk/src/testing/registration.ts, the one
 * source of the extension registration rules. The runtime child is plain JavaScript loaded from src/ with no compiler,
 * so it imports the generated module; the file is committed so a fresh clone and the npm package carry it.
 *
 *   --write (default)  regenerate the module; `pnpm run build` runs this before bundling
 *   --check            fail when the committed module is not what the source generates
 */

import { spawnSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { transformSync } from "esbuild";

const root = path.resolve(import.meta.dirname, "../..");
const sourceRelative = "packages/sdk/src/testing/registration.ts";
const moduleRelative = "src/domains/extensions/runtime-registration.mjs";

/** biome's formatting and safe fixes of the generated text, so the committed file passes lint as written. */
function formatted(source: string): string {
	const biome = path.join(root, "node_modules", ".bin", process.platform === "win32" ? "biome.cmd" : "biome");
	const result = spawnSync(biome, ["check", "--write", `--stdin-file-path=${moduleRelative}`], {
		cwd: root,
		input: source,
		encoding: "utf8",
		shell: process.platform === "win32",
	});
	if (result.status !== 0) throw new Error(`biome check failed: ${result.stderr || result.stdout}`);
	return result.stdout;
}

export function generateRuntimeRegistration(): string {
	const { code } = transformSync(readFileSync(path.join(root, sourceRelative), "utf8"), {
		loader: "ts",
		format: "esm",
		target: "node22",
	});
	return formatted(
		[
			"// SPDX-License-Identifier: Apache-2.0",
			"// SPDX-FileCopyrightText: 2026 Anthony Kougkas",
			`// Generated from ${sourceRelative} by scripts/build/build-runtime-registration.ts,`,
			"// which pnpm run build runs. Do not edit; change the source and rebuild.",
			code,
		].join("\n"),
	);
}

/**
 * Writes the module only when its content changes, so a build in a tree whose src/ is read-only to it (a dispatched
 * worker's write roots) succeeds while the committed module is current.
 */
export function writeRuntimeRegistration(): void {
	const target = path.join(root, moduleRelative);
	const next = generateRuntimeRegistration();
	let current: string | null = null;
	try {
		current = readFileSync(target, "utf8");
	} catch {
		// A missing module is written below.
	}
	if (current !== next) writeFileSync(target, next);
}

/** The drift message, or null when the committed module is current. */
export function runtimeRegistrationDrift(): string | null {
	const current = readFileSync(path.join(root, moduleRelative), "utf8");
	return current === generateRuntimeRegistration()
		? null
		: `${moduleRelative} is not what ${sourceRelative} generates; run node --import tsx scripts/build/build-runtime-registration.ts and commit the result`;
}

if (import.meta.filename === process.argv[1]) {
	const args = process.argv.slice(2);
	for (const arg of args)
		if (arg !== "--check" && arg !== "--write") throw new Error(`unknown argument ${arg}; use --check or --write`);
	if (args.includes("--check")) {
		const drift = runtimeRegistrationDrift();
		if (drift !== null) {
			process.stderr.write(`${drift}\n`);
			process.exitCode = 1;
		}
	} else writeRuntimeRegistration();
}
