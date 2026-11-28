// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { equal, ok, rejects, throws } from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { pathToFileURL } from "node:url";
import { makeDirectory, makeDirectorySync } from "../src/make-directory.js";

describe("store makeDirectory", () => {
	it("creates nested directories, tolerates existing ones, and refuses file ancestors", async () => {
		const base = mkdtempSync(join(tmpdir(), "store-mkdir-"));
		try {
			const syncTarget = join(base, "a", "b", "c");
			makeDirectorySync(syncTarget, 0o700);
			makeDirectorySync(syncTarget, 0o700);
			ok(statSync(syncTarget).isDirectory());

			const asyncTarget = join(base, "x", "y", "z");
			await makeDirectory(asyncTarget, 0o700);
			await makeDirectory(asyncTarget, 0o700);
			ok(statSync(asyncTarget).isDirectory());

			const file = join(base, "blocker");
			writeFileSync(file, "x");
			throws(() => makeDirectorySync(join(file, "child")), { code: "ENOTDIR" });
			await rejects(makeDirectory(join(file, "child")), { code: "ENOTDIR" });
		} finally {
			rmSync(base, { recursive: true, force: true });
		}
	});

	it("fails with ENOENT instead of spinning when the working directory is removed", () => {
		const helperUrl = pathToFileURL(join(import.meta.dirname, "../src/make-directory.ts")).href;
		const dead = mkdtempSync(join(tmpdir(), "store-mkdir-dead-"));
		const script = `
			import { rmdirSync } from "node:fs";
			import { makeDirectory, makeDirectorySync } from ${JSON.stringify(helperUrl)};
			const dead = ${JSON.stringify(dead)};
			process.chdir(dead);
			rmdirSync(dead);
			let syncCode = "";
			try { makeDirectorySync("a/b"); } catch (e) { syncCode = e?.code ?? ""; }
			let asyncCode = "";
			try { await makeDirectory("a/b"); } catch (e) { asyncCode = e?.code ?? ""; }
			if (syncCode !== "ENOENT" || asyncCode !== "ENOENT") {
				console.error({ syncCode, asyncCode });
				process.exit(1);
			}
		`;
		const res = spawnSync(process.execPath, ["--import", "tsx", "--input-type=module", "-e", script], {
			timeout: 5000,
			encoding: "utf8",
		});
		if (existsSync(dead)) rmSync(dead, { recursive: true, force: true });
		equal(res.signal, null, `timed out or killed: ${res.stderr}`);
		equal(res.status, 0, res.stderr || res.stdout);
	});
});
