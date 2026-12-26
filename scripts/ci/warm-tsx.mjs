// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
/*
 * `node --import tsx scripts/ci/warm-tsx.mjs` compiles every TypeScript file the tests load into tsx's own cache, once.
 *
 * Without it each test process that starts on a cold cache compiles the whole source graph again beside twenty others
 * doing the same: one web test file took 85 CPU seconds cold and 49 warm. The gate runs it while the build leaves
 * cores idle.
 */
import { readdirSync } from "node:fs";
import { registerHooks } from "node:module";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const root = fileURLToPath(new URL("../..", import.meta.url));
const TREES = ["src", "packages", "tests", "apps/pancode-gui"];
const SKIP = new Set(["node_modules", "dist"]);

function* sources(directory) {
	for (const entry of readdirSync(directory, { withFileTypes: true })) {
		const path = join(directory, entry.name);
		if (entry.isDirectory()) {
			if (!SKIP.has(entry.name)) yield* sources(path);
		} else if (/(?<!\.d)\.tsx?$/u.test(entry.name)) yield path;
	}
}

// Registered after tsx, so it runs first: tsx compiles and keeps the file, and Node is handed an empty module, so
// nothing of the file runs and none of its imports load.
registerHooks({
	load(url, context, next) {
		if (/\.tsx?$/u.test(url)) next(url, context);
		return { format: "module", source: "", shortCircuit: true };
	},
});
let failed = 0;
for (const tree of TREES)
	for (const file of sources(join(root, tree)))
		await import(pathToFileURL(file).href).catch(() => {
			// A fixture of broken source: whichever test loads it meets the same error.
			failed += 1;
		});
if (failed > 0) console.log(`warm-tsx: ${failed} files do not compile`);
