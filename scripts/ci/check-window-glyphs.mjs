// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
/*
 * Holds the characters src/ prints against the fonts the PanCode window embeds (apps/panterm/upstream.lock).
 * A window build checks this too, but most releases ship a window built before their src/.
 */
import { execFile, execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { pinnedFetch, sha256 } from "../build/pinned-zig.mjs";

const panterm = fileURLToPath(new URL("../../apps/panterm/", import.meta.url));
const TOML = "import json,sys,tomllib;print(json.dumps(tomllib.load(open(sys.argv[1],'rb'))['fonts']))";

export async function checkWindowGlyphs() {
	const lock = join(panterm, "upstream.lock");
	const { jetbrains_mono: jb, dejavu: dv } = JSON.parse(
		execFileSync("python3", ["-S", "-c", TOML, lock], { encoding: "utf8" }),
	);
	const cache = join(tmpdir(), "pancode-window-fonts");
	mkdirSync(cache, { recursive: true });
	const jbArchive = join(cache, `jetbrains-${jb.version}.tar.xz`);
	const dvArchive = join(cache, `dejavu-${dv.version}.tar.bz2`);
	await Promise.all([pinnedFetch(jb.url, jb.sha256, jbArchive), pinnedFetch(dv.url, dv.sha256, dvArchive)]);
	const stage = mkdtempSync(join(tmpdir(), "pancode-glyphs-"));
	try {
		const fonts = [
			["regular.ttf", jbArchive, jb.regular_member, jb.regular_sha256],
			["mono.ttf", dvArchive, dv.mono_member, dv.mono_sha256],
			["sans.ttf", dvArchive, dv.sans_member, dv.sans_sha256],
		].flatMap(([name, archive, member, pin]) => {
			const bytes = execFileSync("tar", ["-xf", archive, "-O", member], { maxBuffer: 64 * 1024 * 1024 });
			if (sha256(bytes) !== pin) throw new Error(`${member} is not the pinned font`);
			writeFileSync(join(stage, name), bytes);
			return ["--font", join(stage, name)];
		});
		const args = ["-S", join(panterm, "scripts/check-glyphs.py"), "--repo", join(panterm, "../.."), ...fonts];
		await promisify(execFile)("python3", args).catch((error) => {
			throw new Error(`the window lacks a character src/ prints:\n${error.stdout}${error.stderr}`);
		});
	} finally {
		rmSync(stage, { recursive: true, force: true });
	}
}
