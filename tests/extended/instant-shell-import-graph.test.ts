// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { ok, strictEqual } from "node:assert/strict";
import { readFileSync, statSync } from "node:fs";
import { dirname, relative, resolve } from "node:path";
import { test } from "node:test";
import type { Metafile } from "esbuild";

const root = resolve(import.meta.dirname, "../..");
const buildDirectory = "dist";
// The 0.6.2 sprint measured Effect at 55-117 ms per cold first use and cut it.
// An externalized import evades a byte count, so both input and external paths
// are checked for every eagerly loaded chunk.
const effectPackage = /(?:^effect(?:\/|$)|node_modules\/(?:.*\/)?effect(?:\/|$))/u;

function readMetafile(): Metafile {
	return JSON.parse(readFileSync(resolve(root, buildDirectory, "metafile-esm.json"), "utf8")) as Metafile;
}

function assertNoEffect(metadata: Metafile, entry: string, label: string): void {
	const seen = new Set<string>();
	const visit = (name: string): void => {
		if (seen.has(name)) return;
		const output = metadata.outputs[name];
		ok(output, `missing static output: ${name}`);
		seen.add(name);
		for (const source of Object.keys(output.inputs)) {
			ok(!effectPackage.test(source), `${label} bundles Effect: ${source}`);
		}
		for (const dependency of output.imports) {
			if (dependency.kind === "dynamic-import") continue;
			if (dependency.external) ok(!effectPackage.test(dependency.path), `${label} imports Effect: ${dependency.path}`);
			else visit(dependency.path);
		}
	};
	visit(entry);
}

test("production Stage 0 static closure stays within its measured bundle budget", () => {
	const metadata = readMetafile();
	const owners = Object.entries(metadata.outputs).filter(
		([, output]) => "src/interactive/terminal-lease.ts" in output.inputs,
	);
	strictEqual(owners.length, 1, "build with pnpm build before checking the Stage 0 artifact");
	const owner = owners[0];
	ok(owner);
	// Metafile output names belong to the build checkout. Resolve the Stage 0
	// chunks against the selected artifact directory, including isolated builds.
	const chunkPath = (name: string): string => resolve(root, buildDirectory, relative(dirname(owner[0]), name));
	const closure = new Set<string>();
	const visit = (name: string): void => {
		if (closure.has(name)) return;
		const output = metadata.outputs[name];
		ok(output, `missing static output: ${name}`);
		closure.add(name);
		ok(statSync(chunkPath(name)).isFile(), `missing built chunk: ${name}`);
		for (const dependency of output.imports) {
			if (dependency.kind === "dynamic-import") continue;
			if (dependency.external) {
				ok(
					!/^@earendil-works\/pi-(ai|agent-core)(?:\/|$)/u.test(dependency.path),
					`Stage 0 must not load the model/agent SDK: ${dependency.path}`,
				);
			} else visit(dependency.path);
		}
	};
	visit(owner[0]);
	assertNoEffect(metadata, owner[0], "Stage 0");
	let totalBytes = 0;
	let pancodeBytes = 0;
	const forbidden =
		/^(?:src\/(?:entry\/orchestrator|domains\/(?:providers|dispatch|session)|tools\/|worker\/|engine\/(?:agent|api-registry|models|session))|.*node_modules\/.*(?:pi-ai|pi-agent-core|tree-sitter))/u;
	for (const name of closure) {
		const output = metadata.outputs[name];
		ok(output);
		// tsup appends source-map comments after esbuild reports its byte count.
		totalBytes += statSync(chunkPath(name)).size;
		for (const [source, contribution] of Object.entries(output.inputs)) {
			ok(!forbidden.test(source), `heavy runtime source entered Stage 0: ${source}`);
			// Workspace packages are PanCode source bundled from packages/<name>/src, so code moved there stays counted.
			if (source.startsWith("src/") || source.startsWith("packages/")) pancodeBytes += contribution.bytesInOutput;
		}
	}
	// Pi 0.87.1 bundled TUI: 13 chunks / 670,404 B, including 156,272 B of PanCode.
	// 0.5.6 measured 15 chunks and 171,937 B of PanCode: the composer dock and the
	// terminal background probe both draw the first frame, so they belong here.
	// 0.5.7 measured 15 chunks / 731,619 B with 211,363 B of PanCode after the
	// composer rail's context meter moved into a leaf; the caps were doubled
	// from 16 / 700,000 / 175,000 for the larger first frame. A leak through a
	// render module still shows here at several times these numbers.
	// Keep vendor bytes visible, with a separate cap so they cannot hide PanCode growth.
	ok(closure.size <= 32, `Stage 0 chunks: ${closure.size} > 32`);
	ok(totalBytes <= 1_400_000, `Stage 0 bytes: ${totalBytes} > 1,400,000`);
	// 0.9.0 raised the PanCode cap from 350,000 to 400,000 by maintainer ruling: the TUI elevation adds color depth,
	// 16-color pairs, NO_COLOR rules and redesigned first-frame chrome. First-frame speed is still the goal; the cap
	// only catches a leak. 0.9.6 raised it to 500,000 by maintainer ruling: the first frame gets what a top-notch
	// experience needs, and a leak through a render module still shows here at several times this number.
	// 0.9.9 raised it to 525,000 by maintainer ruling after the pre-release Stage 0 closure reached 521,553 B;
	// raised to 530,000 by maintainer ruling on 2026-12-10 for the PanTerm home boot, home rail and first-run tour.
	// 0.9.12 raised it to 640,000 by maintainer ruling on 2026-12-14: marking the tab from the first frame loads the
	// window's control client. The cap keeps growth visible; it is not a speed budget.
	ok(pancodeBytes <= 640_000, `Stage 0 PanCode source bytes: ${pancodeBytes} > 640,000`);
});

test("run --help answers from a module that does not load the run command", () => {
	const metadata = readMetafile();
	const owners = Object.entries(metadata.outputs).filter(([, output]) => "src/cli/run-help.ts" in output.inputs);
	strictEqual(owners.length, 1, "build with pnpm build before checking the run help artifact");
	const owner = owners[0];
	ok(owner);
	const seen = new Set<string>();
	const visit = (name: string): void => {
		if (seen.has(name)) return;
		const output = metadata.outputs[name];
		ok(output, `missing static output: ${name}`);
		seen.add(name);
		for (const source of Object.keys(output.inputs))
			ok(!/^src\/(?:cli\/run\.ts|domains\/(?:dispatch|providers|session)\/)/u.test(source), `run help loads ${source}`);
		for (const dependency of output.imports)
			if (dependency.kind !== "dynamic-import" && !dependency.external) visit(dependency.path);
	};
	visit(owner[0]);
});
