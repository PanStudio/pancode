// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas

import { deepStrictEqual, equal, match, ok, throws } from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, realpathSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, it } from "node:test";
import { extensionContentDigest } from "../../src/domains/extensions/integrity.js";
import {
	createWriteRoots,
	PathGrantError,
	releaseCreatedRoots,
	resolvePathGrants,
} from "../../src/domains/extensions/path-grants.js";
import { isolatePancodeEnvForTest } from "../harness/scratch-env.js";

function gitInit(repo: string) {
	mkdirSync(repo, { recursive: true });
	execFileSync("git", ["init", "-q"], { cwd: repo, stdio: "ignore" });
}

describe("an extension tree's integrity digest", () => {
	it("refuses an absolute symbolic link that leaves the extension root", async (t) => {
		const env = await isolatePancodeEnvForTest(t, "pancode-ext-links-");
		const root = join(realpathSync(env.dir), "ext");
		mkdirSync(root);
		writeFileSync(join(root, "x"), "inside\n");
		symlinkSync("/x", join(root, "escape"));
		throws(() => extensionContentDigest(root), /symbolic link escapes the extension root/u);
	});
});

describe("runs, long commands, verbs and path grants", () => {
	it("resolves verb path grants, refuses forbidden roots, and creates/releases write roots", async (t) => {
		const declared = [
			{ flag: "--in", access: "read" as const },
			{ flag: "--out", access: "write" as const },
		];
		const env = await isolatePancodeEnvForTest(t, "pancode-grants-");
		const realDir = realpathSync(env.dir);
		const ws = join(realDir, "ws");
		mkdirSync(join(ws, ".pancode"), { recursive: true });
		mkdirSync(join(ws, "sub"));
		writeFileSync(join(ws, "in.txt"), "");
		writeFileSync(join(ws, "file"), "");
		gitInit(ws);

		deepStrictEqual(
			resolvePathGrants(declared, ["--in", "in.txt", "--json", "--out", "o", "--", "--in", "x"], ws).map(
				({ flag, access, path: p, exists }) => [flag, access, p, exists],
			),
			[
				["--in", "read", join(ws, "in.txt"), true],
				["--out", "write", join(ws, "o"), false],
			],
		);
		deepStrictEqual(resolvePathGrants(declared, ["--in"], ws), []);
		deepStrictEqual(resolvePathGrants(declared, ["--other", "/"], ws), []);

		process.env.HOME = join(env.dir, "home");
		mkdirSync(process.env.HOME);
		const other = join(realDir, "other-project");
		mkdirSync(join(other, ".pancode"), { recursive: true });
		symlinkSync(join(env.dir, "config", "sub"), join(ws, "config-link"));
		symlinkSync(join(ws, "loop"), join(ws, "loop"));
		const safeTarget = join(realDir, "safe-dir");
		mkdirSync(join(safeTarget, "sub"), { recursive: true });
		symlinkSync(join(safeTarget, "sub"), join(ws, "safe-link"));

		const refusal = (argv: string[], from = ws): string => {
			try {
				resolvePathGrants(declared, argv, from);
			} catch (error) {
				ok(error instanceof PathGrantError);
				return `${error.flag} ${error.value}: ${error.message}`;
			}
			return "granted";
		};
		for (const [argv, from, re] of [
			[["--in", "/"], ws, /^--in \/: cannot grant the filesystem root$/u],
			[["--in", join(env.dir, "config", "x")], ws, /overlaps PanCode-managed path/u],
			[["--out", env.dir], ws, /overlaps PanCode-managed path/u],
			[["--out", ".pancode/out"], ws, /overlaps PanCode-managed path .*\.pancode$/u],
			[["--out", "../.pancode"], join(ws, "sub"), /overlaps PanCode-managed path/u],
			[["--out", join(other, ".pancode", "out")], ws, /overlaps PanCode-managed path/u],
			[["--out", other], ws, /overlaps PanCode-managed path/u],
			[["--in", "config-link/.."], ws, /overlaps PanCode-managed path/u],
			[["--in", "loop"], ws, /cannot resolve path/u],
			[["--out", "file"], ws, /^--out file: is not a directory$/u],
		] as const) {
			match(refusal([...argv], from), re);
		}
		equal(refusal(["--in", process.env.HOME]), `--in ${process.env.HOME}: cannot grant the home directory itself`);
		equal(refusal(["--in", ".pancode"]), "granted");
		const nestedHome = join(env.dir, "homes", "alice");
		mkdirSync(nestedHome, { recursive: true });
		process.env.HOME = nestedHome;
		match(refusal(["--in", join(env.dir, "homes")]), /cannot grant an ancestor of the home directory/u);
		const diverged = resolvePathGrants(declared, ["--out", "safe-link/../out"], ws);
		deepStrictEqual([diverged[0]?.path, diverged[0]?.canonical], [join(safeTarget, "out"), join(safeTarget, "out")]);

		const grants = (out: string) => resolvePathGrants(declared, ["--out", out], ws);
		const created = createWriteRoots(grants("a/b"));
		deepStrictEqual(created, [join(ws, "a"), join(ws, "a", "b")]);
		releaseCreatedRoots(created);
		equal(existsSync(join(ws, "a")), false);
		const kept = createWriteRoots(grants("c/d"));
		writeFileSync(join(ws, "c", "d", "result"), "");
		releaseCreatedRoots(kept);
		ok(existsSync(join(ws, "c", "d", "result")));
		writeFileSync(join(ws, "e"), "");
		throws(
			() => createWriteRoots(grants("e/f")),
			(e: unknown) => e instanceof PathGrantError && /ENOTDIR/u.test(e.message),
		);
	});
});
