// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
	chmodSync,
	copyFileSync,
	existsSync,
	lstatSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	readlinkSync,
	rmSync,
	symlinkSync,
	utimesSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { gzipSync } from "node:zlib";
import { findPanterm } from "../../src/lib/panterm/config.js";

const REPO_ROOT = process.cwd();
const INSTALL_SH = join(REPO_ROOT, "scripts/install.sh");
const PACK_APP_PY = join(REPO_ROOT, "apps/panterm/macos/pack-app.py");
const RENDER_PLIST_PY = join(REPO_ROOT, "apps/panterm/macos/render-plist.py");
const MAKE_ICNS_PY = join(REPO_ROOT, "apps/panterm/macos/make-icns.py");

const CPU_TYPE_ARM64 = 0x0100000c;
const CPU_TYPE_X86_64 = 0x01000007;

function sha256File(path: string): string {
	return createHash("sha256").update(readFileSync(path)).digest("hex");
}

function assertNoInternalJargon(res: ReturnType<typeof spawnSync>, label: string): void {
	const combined = `${String(res.stdout ?? "")}\n${String(res.stderr ?? "")}`;
	assert.doesNotMatch(combined, /panterm|herdr|\brio\b/i, `${label} leaked internal terminology:\n${combined}`);
}

/** Fake macOS uname/sysctl seam prepended to PATH so Linux CI runs the real os=darwin path in install.sh. */
function makeFakeDarwinBin(dir: string, machine: "arm64" | "x86_64"): string {
	const binDir = join(dir, `darwin-seam-${machine}`);
	mkdirSync(binDir, { recursive: true });
	writeFileSync(
		join(binDir, "uname"),
		[
			"#!/bin/sh",
			'case "$1" in',
			"  -s) printf 'Darwin\\n' ;;",
			`  -m) printf '${machine}\\n' ;;`,
			"  -n) printf 'test-mac\\n' ;;",
			"  *) printf 'Darwin\\n' ;;",
			"esac",
		].join("\n"),
		{ mode: 0o755 },
	);
	writeFileSync(join(binDir, "sysctl"), "#!/bin/sh\nprintf '0\\n'\n", { mode: 0o755 });
	return binDir;
}

function makeThinMachO(cpuType: number, seed: string): Buffer {
	const header = Buffer.alloc(32);
	header.writeUInt32BE(0xcffaedfe, 0); // MH_MAGIC_64 (little-endian)
	header.writeUInt32LE(cpuType, 4);
	return Buffer.concat([header, Buffer.from(`panterm-${seed}\n`)]);
}

function makeFatMachO(cpuTypes: number[], seed: string, corruptSlice = false): Buffer {
	const headerLen = 8 + cpuTypes.length * 20;
	const header = Buffer.alloc(headerLen);
	header.writeUInt32BE(0xcafebabe, 0); // FAT_MAGIC (big-endian)
	header.writeUInt32BE(cpuTypes.length, 4);
	const slices: Buffer[] = [];
	let cursor = headerLen;
	for (let i = 0; i < cpuTypes.length; i++) {
		const cpu = cpuTypes[i] ?? 0;
		const slice = corruptSlice ? Buffer.from("not-a-macho-slice\n") : makeThinMachO(cpu, `${seed}-${i}`);
		const base = 8 + i * 20;
		header.writeUInt32BE(cpu, base);
		header.writeUInt32BE(cursor, base + 8);
		header.writeUInt32BE(slice.length, base + 12);
		slices.push(slice);
		cursor += slice.length;
	}
	return Buffer.concat([header, ...slices]);
}

function makeFakeBundle(dir: string, version: string, target: string): string {
	const stage = join(dir, `bundle-stage-${version}-${target}`);
	const pkgDir = join(stage, "lib/node_modules/pancode");
	mkdirSync(join(stage, "bin"), { recursive: true });
	mkdirSync(join(pkgDir, "dist/cli"), { recursive: true });
	mkdirSync(join(pkgDir, "scripts"), { recursive: true });
	writeFileSync(join(stage, "bin/node"), `#!/bin/sh\nexec "${process.execPath}" "$@"\n`, { mode: 0o755 });
	writeFileSync(join(pkgDir, "package.json"), JSON.stringify({ name: "@panstudio/pancode", version }));
	writeFileSync(
		join(pkgDir, "dist/cli/index.js"),
		[
			'const fs = require("node:fs");',
			"const args = process.argv.slice(2);",
			'if (args[0] === "panes") { console.log(JSON.stringify({ message: "panes ok" })); process.exit(0); }',
			'if (args[0] === "gui" && args[1] === "background" && args[2] === "install") {',
			"  if (process.env.PANCODE_TEST_GUI_LOG) {",
			"    const checkPath = process.env.PANCODE_TEST_PANTERM_CHECK || '';",
			'    fs.appendFileSync(process.env.PANCODE_TEST_GUI_LOG, JSON.stringify({ args, pantermPresent: checkPath ? fs.existsSync(checkPath) : false }) + "\\n");',
			"  }",
			'  console.log(JSON.stringify({ status: "installed", desktop: "installed" }));',
			"  process.exit(0);",
			"}",
			'if (args[0] === "setup") { console.log("Run: pancode"); process.exit(0); }',
			"process.exit(0);",
		].join("\n"),
	);
	writeFileSync(
		join(pkgDir, "scripts/native-install.cjs"),
		[
			'const fs = require("node:fs");',
			'const path = require("node:path");',
			"const [cmd, root, prefix, launcher] = process.argv.slice(2);",
			'if (cmd === "probe") process.exit(0);',
			'if (cmd === "activate") {',
			"  fs.mkdirSync(path.dirname(launcher), { recursive: true });",
			'  fs.writeFileSync(launcher, "#!/bin/sh\\n# pancode-installer launcher\\nexit 0\\n", { mode: 0o755 });',
			'  fs.writeFileSync(path.join(root, "install.json"), JSON.stringify({ schema: 3, kind: "pancode-installer", current: prefix, node: path.join(prefix, "bin/node"), launcher }, null, 2) + "\\n");',
			"}",
		].join("\n"),
	);
	const out = join(dir, `pancode-${version}-${target}.tar.gz`);
	const tar = spawnSync("tar", ["-czf", out, "-C", stage, "."], { encoding: "utf8" });
	assert.equal(tar.status, 0, tar.stderr);
	return out;
}

function makeFakePantermArchive(
	dir: string,
	version: string,
	target: string,
	payloadSeed = "v1",
	customBinary?: Buffer,
): {
	archive: string;
	binarySha256: string;
} {
	const stage = join(dir, `panterm-stage-${version}-${target}-${payloadSeed}`);
	const app = join(stage, "PanTerm.app");
	mkdirSync(join(app, "Contents/MacOS"), { recursive: true });
	mkdirSync(join(app, "Contents/Resources"), { recursive: true });
	mkdirSync(join(app, "Contents/_CodeSignature"), { recursive: true });
	mkdirSync(join(app, "Contents/Frameworks/Dummy.framework/Versions/A"), { recursive: true });
	symlinkSync("A", join(app, "Contents/Frameworks/Dummy.framework/Versions/Current"));

	const plist = spawnSync(
		"python3",
		["-BS", RENDER_PLIST_PY, "--min-os", "11.0", "--output", join(app, "Contents/Info.plist")],
		{ encoding: "utf8" },
	);
	assert.equal(plist.status, 0, plist.stderr);
	const icns = spawnSync("python3", ["-BS", MAKE_ICNS_PY, "--output", join(app, "Contents/Resources/PanCode.icns")], {
		encoding: "utf8",
	});
	assert.equal(icns.status, 0, icns.stderr);
	writeFileSync(join(app, "Contents/PkgInfo"), "APPL????");
	writeFileSync(join(app, "Contents/_CodeSignature/CodeResources"), "<plist/>\n");
	const defaultCpu = target === "darwin-x64" ? CPU_TYPE_X86_64 : CPU_TYPE_ARM64;
	const binBytes = customBinary ?? makeThinMachO(defaultCpu, payloadSeed);
	const binPath = join(app, "Contents/MacOS/panterm");
	writeFileSync(binPath, binBytes, { mode: 0o755 });
	chmodSync(binPath, 0o755);

	const out = join(dir, `panterm-${version}-${target}.tar.gz`);
	const pack = spawnSync("python3", ["-BS", PACK_APP_PY, "--app", app, "--output", out], { encoding: "utf8" });
	assert.equal(pack.status, 0, pack.stderr);
	return { archive: out, binarySha256: createHash("sha256").update(binBytes).digest("hex") };
}

function makePaxRecord(key: string, value: string): Buffer {
	const body = `${key}=${value}\n`;
	let len = Buffer.byteLength(body, "utf8") + 2;
	while (true) {
		const rec = `${len} ${body}`;
		const actual = Buffer.byteLength(rec, "utf8");
		if (actual === len) return Buffer.from(rec, "utf8");
		len = actual;
	}
}

function makeRawTarGz(
	entries: Array<{ name: string; type: "0" | "2" | "5" | "x"; data?: Buffer; mode?: number; linkname?: string }>,
): Buffer {
	const blocks: Buffer[] = [];
	for (const entry of entries) {
		const hdr = Buffer.alloc(512);
		const data = entry.data ?? Buffer.alloc(0);
		hdr.write(entry.name, 0, 100, "utf8");
		hdr.write((entry.mode ?? (entry.type === "5" ? 0o755 : 0o644)).toString(8).padStart(7, "0"), 100, 8, "ascii");
		hdr.write("0000000", 108, 8, "ascii");
		hdr.write("0000000", 116, 8, "ascii");
		hdr.write(data.length.toString(8).padStart(11, "0"), 124, 12, "ascii");
		hdr.write("00000000000", 136, 12, "ascii");
		hdr.fill(0x20, 148, 156);
		hdr.write(entry.type, 156, 1, "ascii");
		if (entry.linkname) hdr.write(entry.linkname, 157, 100, "utf8");
		hdr.write("ustar\0", 257, 6, "ascii");
		hdr.write("00", 263, 2, "ascii");
		let sum = 0;
		for (let i = 0; i < 512; i++) sum += hdr[i] ?? 0;
		hdr.write(`${sum.toString(8).padStart(6, "0")}\0 `, 148, 8, "ascii");
		blocks.push(hdr);
		if (data.length > 0) {
			blocks.push(data);
			const rem = data.length % 512;
			if (rem !== 0) blocks.push(Buffer.alloc(512 - rem));
		}
	}
	blocks.push(Buffer.alloc(1024));
	return gzipSync(Buffer.concat(blocks));
}

function runInstall(args: string[], env: Record<string, string>, prependPath?: string): ReturnType<typeof spawnSync> {
	const basePath = process.env.PATH ?? "/usr/bin:/bin";
	return spawnSync("sh", [INSTALL_SH, ...args], {
		env: {
			PATH: prependPath ? `${prependPath}:${basePath}` : basePath,
			...env,
		},
		encoding: "utf8",
	});
}

describe("install.sh macOS PanTerm provisioning", () => {
	it("silently installs hidden PanTerm.app under <data>/tools/panterm/<version>/bundle.noindex, checks fileSha256 on reuse, protects unowned version dirs without --force, runs before --gui, and resolves via findPanterm", (t) => {
		const root = mkdtempSync(join(tmpdir(), "pancode-install-mac-pt-"));
		t.after(() => rmSync(root, { recursive: true, force: true }));
		const darwinArmBin = makeFakeDarwinBin(root, "arm64");
		const home = join(root, "home");
		const dataDir = join(root, "data");
		const installDir = join(root, "install");
		const binDir = join(root, "bin");
		const mirror = join(root, "mirror");
		const releaseDir = join(mirror, "v0.9.9");
		mkdirSync(home, { recursive: true });
		mkdirSync(join(mirror, "channel"), { recursive: true });
		mkdirSync(releaseDir, { recursive: true });

		const target = "darwin-arm64";
		const bundle = makeFakeBundle(root, "0.9.9", target);
		const panterm = makeFakePantermArchive(root, "0.5.32-1", target, "v1");
		const archiveSha = sha256File(panterm.archive);
		copyFileSync(bundle, join(releaseDir, `pancode-0.9.9-${target}.tar.gz`));
		copyFileSync(panterm.archive, join(releaseDir, `panterm-0.5.32-1-${target}.tar.gz`));
		writeFileSync(join(mirror, "channel/latest"), "0.9.9\n");
		writeFileSync(
			join(releaseDir, "SHA256SUMS"),
			[
				`${sha256File(bundle)}  pancode-0.9.9-${target}.tar.gz`,
				`${archiveSha}  panterm-0.5.32-1-${target}.tar.gz`,
				"",
			].join("\n"),
		);

		const env = {
			HOME: home,
			PANCODE_DATA_DIR: dataDir,
			PANCODE_RELEASE_MIRROR: `file://${mirror}`,
		};
		const baseArgs = [
			"--install-dir",
			installDir,
			"--bin-dir",
			binDir,
			"--yes",
			"--no-gui",
			"--no-post-install",
			"--no-modify-path",
		];

		// On a Linux host with forced PANCODE_TARGET=darwin-arm64 (no darwin uname), plan_panterm stays none.
		if (process.platform === "linux") {
			const linuxForcedData = join(root, "linux-forced-data");
			const linuxForced = runInstall(
				[
					"--install-dir",
					join(root, "install-linux-forced"),
					"--bin-dir",
					join(root, "bin-linux-forced"),
					"--yes",
					"--no-gui",
					"--no-post-install",
					"--no-modify-path",
				],
				{
					HOME: home,
					PANCODE_DATA_DIR: linuxForcedData,
					PANCODE_TARGET: target,
					PANCODE_RELEASE_MIRROR: `file://${mirror}`,
				},
			);
			assert.equal(linuxForced.status, 0, `${linuxForced.stdout}\n${linuxForced.stderr}`);
			assert.match(String(linuxForced.stdout), /PanCode will open in your terminal/);
			assertNoInternalJargon(linuxForced, "linux forced darwin target");
			assert.equal(existsSync(join(linuxForcedData, "tools/panterm")), false);
		}

		// Dry run stays silent about PanTerm and writes nothing.
		const dry = runInstall([...baseArgs, "--dry-run"], env, darwinArmBin);
		assert.equal(dry.status, 0, `${dry.stdout}\n${dry.stderr}`);
		assertNoInternalJargon(dry, "dry-run");
		assert.equal(existsSync(join(home, "Applications/PanTerm.app")), false);
		assert.equal(existsSync(join(dataDir, "tools/panterm")), false);

		// Seed owned superseded version, unowned sibling, stale staging, and fresh staging.
		const ptParent = join(dataDir, "tools/panterm");
		const superseded = join(ptParent, "0.5.31-1");
		const unownedSibling = join(ptParent, "custom-user-copy");
		const staleStaging = join(ptParent, ".0.5.30-1.replaced-stale");
		const freshStaging = join(ptParent, ".0.5.32-1.incomplete-fresh");
		for (const dir of [superseded, unownedSibling, staleStaging, freshStaging]) mkdirSync(dir, { recursive: true });
		writeFileSync(join(superseded, "pancode-install.json"), JSON.stringify({ owner: "pancode" }));
		writeFileSync(join(unownedSibling, "keep.txt"), "user\n");
		const twoHoursAgo = new Date(Date.now() - 2 * 3_600_000);
		utimesSync(staleStaging, twoHoursAgo, twoHoursAgo);

		// First install places PanTerm.app hidden under <data>/tools/panterm/<version>/bundle.noindex (never ~/Applications).
		const first = runInstall(baseArgs, env, darwinArmBin);
		assert.equal(first.status, 0, `${first.stdout}\n${first.stderr}`);
		assertNoInternalJargon(first, "first install");
		assert.equal(existsSync(join(home, "Applications/PanTerm.app")), false);
		const verDir = join(ptParent, "0.5.32-1");
		const appDir = join(verDir, "bundle.noindex/PanTerm.app");
		const installedBin = join(appDir, "Contents/MacOS/panterm");
		const installedPlist = join(appDir, "Contents/Info.plist");
		const origPlistBytes = readFileSync(installedPlist);
		assert.equal(existsSync(installedBin), true);
		assert.notEqual(lstatSync(installedBin).mode & 0o111, 0);
		assert.equal(sha256File(installedBin), panterm.binarySha256);
		assert.equal(readlinkSync(join(appDir, "Contents/Frameworks/Dummy.framework/Versions/Current")), "A");
		assert.equal(existsSync(join(appDir, "pancode-install.json")), false, "receipt stays outside signed PanTerm.app");
		assert.equal(existsSync(superseded), false, "owned superseded version pruned");
		assert.equal(existsSync(unownedSibling), true, "unowned sibling preserved");
		assert.equal(existsSync(staleStaging), false, "stale staging swept");
		assert.equal(existsSync(freshStaging), true, "fresh staging preserved");

		const receipt = JSON.parse(readFileSync(join(verDir, "pancode-install.json"), "utf8")) as Record<string, unknown>;
		assert.equal(receipt.schema, 1);
		assert.equal(receipt.owner, "pancode");
		assert.equal(receipt.id, "panterm");
		assert.equal(receipt.version, "0.5.32-1");
		assert.equal(receipt.target, target);
		assert.equal(receipt.archive, `panterm-0.5.32-1-${target}.tar.gz`);
		assert.equal(receipt.archiveSha256, archiveSha);
		assert.equal(receipt.binary, "bundle.noindex/PanTerm.app/Contents/MacOS/panterm");
		assert.equal(receipt.binarySha256, panterm.binarySha256);
		assert.ok(
			Array.isArray(receipt.files) && receipt.files.includes("bundle.noindex/PanTerm.app/Contents/MacOS/panterm"),
		);
		const fileSha256 = receipt.fileSha256 as Record<string, string>;
		assert.equal(fileSha256["bundle.noindex/PanTerm.app/Contents/MacOS/panterm"], panterm.binarySha256);
		assert.equal(typeof fileSha256["bundle.noindex/PanTerm.app/Contents/Resources/PanCode.icns"], "string");

		// findPanterm() on darwin resolves this exact installed hidden bundle end-to-end.
		assert.equal(findPanterm({ platform: "darwin", env: { HOME: home, PANCODE_DATA_DIR: dataDir } }), installedBin);

		// Re-run with same archive reuses silently without re-unpacking.
		const second = runInstall(baseArgs, env, darwinArmBin);
		assert.equal(second.status, 0, `${second.stdout}\n${second.stderr}`);
		assertNoInternalJargon(second, "reused install");

		// Tampering with a non-binary bundle file (Info.plist) fails fileSha256 reuse check and repairs cleanly.
		writeFileSync(installedPlist, "<tampered/>\n");
		const repairedPlist = runInstall(baseArgs, env, darwinArmBin);
		assert.equal(repairedPlist.status, 0, `${repairedPlist.stdout}\n${repairedPlist.stderr}`);
		assertNoInternalJargon(repairedPlist, "repaired plist");
		assert.deepEqual(readFileSync(installedPlist), origPlistBytes);

		// An existing unowned <ver> dir (no pancode-install.json receipt) is preserved without --force, replaced with --force.
		const unownedData = join(root, "data-unowned-ver");
		const unownedVer = join(unownedData, "tools/panterm/0.5.32-1");
		mkdirSync(unownedVer, { recursive: true });
		writeFileSync(join(unownedVer, "marker.txt"), "foreign-copy\n");
		const refusedSwap = runInstall(
			[
				"--install-dir",
				join(root, "install-unowned"),
				"--bin-dir",
				join(root, "bin-unowned"),
				"--yes",
				"--no-gui",
				"--no-post-install",
				"--no-modify-path",
			],
			{ ...env, PANCODE_DATA_DIR: unownedData },
			darwinArmBin,
		);
		assert.equal(refusedSwap.status, 0, `${refusedSwap.stdout}\n${refusedSwap.stderr}`);
		assert.match(
			String(refusedSwap.stderr),
			/optional desktop component could not be set up; PanCode will open in your terminal/,
		);
		assertNoInternalJargon(refusedSwap, "unowned version dir refusal");
		assert.equal(readFileSync(join(unownedVer, "marker.txt"), "utf8"), "foreign-copy\n");

		const forcedSwap = runInstall(
			[
				"--install-dir",
				join(root, "install-unowned"),
				"--bin-dir",
				join(root, "bin-unowned"),
				"--yes",
				"--force",
				"--no-gui",
				"--no-post-install",
				"--no-modify-path",
			],
			{ ...env, PANCODE_DATA_DIR: unownedData },
			darwinArmBin,
		);
		assert.equal(forcedSwap.status, 0, `${forcedSwap.stdout}\n${forcedSwap.stderr}`);
		assertNoInternalJargon(forcedSwap, "forced version dir swap");
		assert.equal(existsSync(join(unownedVer, "marker.txt")), false);
		assert.equal(sha256File(join(unownedVer, "bundle.noindex/PanTerm.app/Contents/MacOS/panterm")), panterm.binarySha256);

		// When --gui runs, install_panterm places the hidden bundle BEFORE gui background install executes.
		const guiData = join(root, "data-gui");
		const guiLog = join(root, "gui-order.jsonl");
		const expectedGuiBin = join(guiData, "tools/panterm/0.5.32-1/bundle.noindex/PanTerm.app/Contents/MacOS/panterm");
		const guiRes = runInstall(
			[
				"--install-dir",
				join(root, "install-gui"),
				"--bin-dir",
				join(root, "bin-gui"),
				"--yes",
				"--gui",
				"--no-post-install",
				"--no-modify-path",
			],
			{
				...env,
				PANCODE_DATA_DIR: guiData,
				PANCODE_TEST_GUI_LOG: guiLog,
				PANCODE_TEST_PANTERM_CHECK: expectedGuiBin,
			},
			darwinArmBin,
		);
		assert.equal(guiRes.status, 0, `${guiRes.stdout}\n${guiRes.stderr}`);
		assertNoInternalJargon(guiRes, "gui ordering");
		const guiCalls = readFileSync(guiLog, "utf8")
			.trim()
			.split("\n")
			.map((line) => JSON.parse(line) as { args: string[]; pantermPresent: boolean });
		assert.deepEqual(guiCalls, [{ args: ["gui", "background", "install", "--json"], pantermPresent: true }]);
	});

	it("validates SHA256SUMS, pre-0.9.9 skips, darwin-x64, universal fat Mach-O, wrong cputype, disallowed PAX xattrs, and chained escaping symlinks", (t) => {
		const root = mkdtempSync(join(tmpdir(), "pancode-install-mac-pt-edge-"));
		t.after(() => rmSync(root, { recursive: true, force: true }));
		const darwinArmBin = makeFakeDarwinBin(root, "arm64");
		const darwinX64Bin = makeFakeDarwinBin(root, "x86_64");
		const target = "darwin-arm64";
		const bundle099 = makeFakeBundle(root, "0.9.9", target);
		const bundle098 = makeFakeBundle(root, "0.9.8", target);
		const panterm = makeFakePantermArchive(root, "0.5.32-1", target, "edge");

		// 1. Tampered SHA256SUMS fails with "a PanCode component failed verification" before activation.
		const badMirror = join(root, "bad-mirror");
		mkdirSync(join(badMirror, "v0.9.9"), { recursive: true });
		copyFileSync(bundle099, join(badMirror, `v0.9.9/pancode-0.9.9-${target}.tar.gz`));
		copyFileSync(panterm.archive, join(badMirror, `v0.9.9/panterm-0.5.32-1-${target}.tar.gz`));
		writeFileSync(
			join(badMirror, "v0.9.9/SHA256SUMS"),
			[
				`${sha256File(bundle099)}  pancode-0.9.9-${target}.tar.gz`,
				`${"0".repeat(64)}  panterm-0.5.32-1-${target}.tar.gz`,
				"",
			].join("\n"),
		);
		const homeBad = join(root, "home-bad");
		const installBad = join(root, "install-bad");
		mkdirSync(homeBad, { recursive: true });
		const badRes = runInstall(
			[
				"--version",
				"0.9.9",
				"--install-dir",
				installBad,
				"--bin-dir",
				join(root, "bin-bad"),
				"--yes",
				"--no-gui",
				"--no-post-install",
				"--no-modify-path",
			],
			{
				HOME: homeBad,
				PANCODE_DATA_DIR: join(root, "data-bad"),
				PANCODE_RELEASE_MIRROR: `file://${badMirror}`,
			},
			darwinArmBin,
		);
		assert.notEqual(badRes.status, 0);
		assert.match(`${badRes.stdout}\n${badRes.stderr}`, /a PanCode component failed verification; nothing was installed/);
		assertNoInternalJargon(badRes, "sha256 mismatch");
		assert.equal(existsSync(join(installBad, "install.json")), false);

		// 2. Missing macOS asset in 0.9.9 fails before activation; missing in 0.9.8 skips silently.
		const missingMirror = join(root, "missing-mirror");
		mkdirSync(join(missingMirror, "v0.9.9"), { recursive: true });
		mkdirSync(join(missingMirror, "v0.9.8"), { recursive: true });
		copyFileSync(bundle099, join(missingMirror, `v0.9.9/pancode-0.9.9-${target}.tar.gz`));
		copyFileSync(bundle098, join(missingMirror, `v0.9.8/pancode-0.9.8-${target}.tar.gz`));
		writeFileSync(join(missingMirror, "v0.9.9/SHA256SUMS"), `${sha256File(bundle099)}  pancode-0.9.9-${target}.tar.gz\n`);
		writeFileSync(join(missingMirror, "v0.9.8/SHA256SUMS"), `${sha256File(bundle098)}  pancode-0.9.8-${target}.tar.gz\n`);

		const missing099 = runInstall(
			[
				"--version",
				"0.9.9",
				"--install-dir",
				join(root, "install-miss99"),
				"--bin-dir",
				join(root, "bin-miss99"),
				"--yes",
				"--no-gui",
				"--no-post-install",
				"--no-modify-path",
			],
			{
				HOME: homeBad,
				PANCODE_DATA_DIR: join(root, "data-miss99"),
				PANCODE_RELEASE_MIRROR: `file://${missingMirror}`,
			},
			darwinArmBin,
		);
		assert.notEqual(missing099.status, 0);
		assert.match(
			`${missing099.stdout}\n${missing099.stderr}`,
			/a PanCode component is missing from the release for 0\.9\.9/,
		);
		assertNoInternalJargon(missing099, "missing 0.9.9 asset");
		assert.equal(existsSync(join(root, "install-miss99/install.json")), false);

		const skip098 = runInstall(
			[
				"--version",
				"0.9.8",
				"--install-dir",
				join(root, "install-skip98"),
				"--bin-dir",
				join(root, "bin-skip98"),
				"--yes",
				"--no-gui",
				"--no-post-install",
				"--no-modify-path",
			],
			{
				HOME: homeBad,
				PANCODE_DATA_DIR: join(root, "data-skip98"),
				PANCODE_RELEASE_MIRROR: `file://${missingMirror}`,
			},
			darwinArmBin,
		);
		assert.equal(skip098.status, 0, `${skip098.stdout}\n${skip098.stderr}`);
		assertNoInternalJargon(skip098, "pre-0.9.9 skip");

		// 3. Offline --bundle without sibling skips quietly; unverified sibling warns and skips; .sha256 sidecar installs darwin-x64 cleanly.
		const offlineNoPt = join(root, "offline-no-pt");
		mkdirSync(offlineNoPt, { recursive: true });
		const lonelyBundle = join(offlineNoPt, `pancode-0.9.9-${target}.tar.gz`);
		copyFileSync(bundle099, lonelyBundle);
		const dataOff1 = join(root, "data-off1");
		const offSkip = runInstall(
			[
				"--bundle",
				lonelyBundle,
				"--install-dir",
				join(root, "install-off1"),
				"--bin-dir",
				join(root, "bin-off1"),
				"--yes",
				"--no-gui",
				"--no-post-install",
				"--no-modify-path",
			],
			{ HOME: homeBad, PANCODE_DATA_DIR: dataOff1 },
			darwinArmBin,
		);
		assert.equal(offSkip.status, 0, `${offSkip.stdout}\n${offSkip.stderr}`);
		assertNoInternalJargon(offSkip, "offline no sibling");
		assert.equal(existsSync(join(dataOff1, "tools/panterm")), false);

		const x64Dir = join(root, "offline-x64");
		mkdirSync(x64Dir, { recursive: true });
		const x64Bundle = makeFakeBundle(root, "0.9.9", "darwin-x64");
		const x64Pt = makeFakePantermArchive(root, "0.5.32-1", "darwin-x64", "x64");
		const x64PairedBundle = join(x64Dir, "pancode-0.9.9-darwin-x64.tar.gz");
		const x64PairedPt = join(x64Dir, "panterm-0.5.32-1-darwin-x64.tar.gz");
		copyFileSync(x64Bundle, x64PairedBundle);
		copyFileSync(x64Pt.archive, x64PairedPt);
		const dataUnverified = join(root, "data-x64-unverified");
		const unverifiedRes = runInstall(
			[
				"--bundle",
				x64PairedBundle,
				"--install-dir",
				join(root, "install-x64-unverified"),
				"--bin-dir",
				join(root, "bin-x64-unverified"),
				"--yes",
				"--no-gui",
				"--no-post-install",
				"--no-modify-path",
			],
			{ HOME: homeBad, PANCODE_DATA_DIR: dataUnverified },
			darwinX64Bin,
		);
		assert.equal(unverifiedRes.status, 0, `${unverifiedRes.stdout}\n${unverifiedRes.stderr}`);
		assert.match(String(unverifiedRes.stderr), /skipped an unverified optional PanCode component/);
		assertNoInternalJargon(unverifiedRes, "offline unverified");
		assert.equal(existsSync(join(dataUnverified, "tools/panterm")), false);

		writeFileSync(`${x64PairedPt}.sha256`, `${sha256File(x64PairedPt)}  panterm-0.5.32-1-darwin-x64.tar.gz\n`);
		const dataX64 = join(root, "data-x64");
		const x64Ok = runInstall(
			[
				"--bundle",
				x64PairedBundle,
				"--install-dir",
				join(root, "install-x64"),
				"--bin-dir",
				join(root, "bin-x64"),
				"--yes",
				"--no-gui",
				"--no-post-install",
				"--no-modify-path",
			],
			{ HOME: homeBad, PANCODE_DATA_DIR: dataX64 },
			darwinX64Bin,
		);
		assert.equal(x64Ok.status, 0, `${x64Ok.stdout}\n${x64Ok.stderr}`);
		assertNoInternalJargon(x64Ok, "offline darwin-x64 sidecar");
		assert.equal(
			sha256File(join(dataX64, "tools/panterm/0.5.32-1/bundle.noindex/PanTerm.app/Contents/MacOS/panterm")),
			x64Pt.binarySha256,
		);

		// 4. Universal fat Mach-O containing arm64+x86_64 succeeds on darwin-arm64; wrong-arch thin binary is refused.
		const fatDir = join(root, "offline-fat");
		mkdirSync(fatDir, { recursive: true });
		const fatBundle = join(fatDir, `pancode-0.9.9-${target}.tar.gz`);
		const fatPt = makeFakePantermArchive(
			root,
			"0.5.32-1",
			target,
			"fat",
			makeFatMachO([CPU_TYPE_X86_64, CPU_TYPE_ARM64], "universal"),
		);
		const fatArchive = join(fatDir, `panterm-0.5.32-1-${target}.tar.gz`);
		copyFileSync(bundle099, fatBundle);
		copyFileSync(fatPt.archive, fatArchive);
		writeFileSync(`${fatArchive}.sha256`, `${sha256File(fatArchive)}  panterm-0.5.32-1-${target}.tar.gz\n`);
		const dataFat = join(root, "data-fat");
		const fatOk = runInstall(
			[
				"--bundle",
				fatBundle,
				"--install-dir",
				join(root, "install-fat"),
				"--bin-dir",
				join(root, "bin-fat"),
				"--yes",
				"--no-gui",
				"--no-post-install",
				"--no-modify-path",
			],
			{ HOME: homeBad, PANCODE_DATA_DIR: dataFat },
			darwinArmBin,
		);
		assert.equal(fatOk.status, 0, `${fatOk.stdout}\n${fatOk.stderr}`);
		assertNoInternalJargon(fatOk, "universal fat Mach-O");
		assert.equal(
			sha256File(join(dataFat, "tools/panterm/0.5.32-1/bundle.noindex/PanTerm.app/Contents/MacOS/panterm")),
			fatPt.binarySha256,
		);

		const wrongCpuDir = join(root, "offline-wrong-cpu");
		mkdirSync(wrongCpuDir, { recursive: true });
		const wrongCpuBundle = join(wrongCpuDir, `pancode-0.9.9-${target}.tar.gz`);
		const wrongCpuPt = makeFakePantermArchive(
			root,
			"0.5.32-1",
			target,
			"wrongcpu",
			makeThinMachO(CPU_TYPE_X86_64, "wrong-arch"),
		);
		const wrongCpuArchive = join(wrongCpuDir, `panterm-0.5.32-1-${target}.tar.gz`);
		copyFileSync(bundle099, wrongCpuBundle);
		copyFileSync(wrongCpuPt.archive, wrongCpuArchive);
		writeFileSync(`${wrongCpuArchive}.sha256`, `${sha256File(wrongCpuArchive)}  panterm-0.5.32-1-${target}.tar.gz\n`);
		const dataWrongCpu = join(root, "data-wrong-cpu");
		const wrongCpuRes = runInstall(
			[
				"--bundle",
				wrongCpuBundle,
				"--install-dir",
				join(root, "install-wrong-cpu"),
				"--bin-dir",
				join(root, "bin-wrong-cpu"),
				"--yes",
				"--no-gui",
				"--no-post-install",
				"--no-modify-path",
			],
			{ HOME: homeBad, PANCODE_DATA_DIR: dataWrongCpu },
			darwinArmBin,
		);
		assert.equal(wrongCpuRes.status, 0, `${wrongCpuRes.stdout}\n${wrongCpuRes.stderr}`);
		assert.match(
			String(wrongCpuRes.stderr),
			/optional desktop component could not be set up; PanCode will open in your terminal/,
		);
		assertNoInternalJargon(wrongCpuRes, "wrong cputype");
		assert.equal(existsSync(join(dataWrongCpu, "tools/panterm/0.5.32-1")), false);

		// 4b. Fat Mach-O whose matching slice is not a valid thin Mach-O header is refused.
		const badFatDir = join(root, "offline-bad-fat");
		mkdirSync(badFatDir, { recursive: true });
		const badFatBundle = join(badFatDir, `pancode-0.9.9-${target}.tar.gz`);
		const badFatPt = makeFakePantermArchive(
			root,
			"0.5.32-1",
			target,
			"badfat",
			makeFatMachO([CPU_TYPE_ARM64], "corrupt", true),
		);
		const badFatArchive = join(badFatDir, `panterm-0.5.32-1-${target}.tar.gz`);
		copyFileSync(bundle099, badFatBundle);
		copyFileSync(badFatPt.archive, badFatArchive);
		writeFileSync(`${badFatArchive}.sha256`, `${sha256File(badFatArchive)}  panterm-0.5.32-1-${target}.tar.gz\n`);
		const dataBadFat = join(root, "data-bad-fat");
		const badFatRes = runInstall(
			[
				"--bundle",
				badFatBundle,
				"--install-dir",
				join(root, "install-bad-fat"),
				"--bin-dir",
				join(root, "bin-bad-fat"),
				"--yes",
				"--no-gui",
				"--no-post-install",
				"--no-modify-path",
			],
			{ HOME: homeBad, PANCODE_DATA_DIR: dataBadFat },
			darwinArmBin,
		);
		assert.equal(badFatRes.status, 0, `${badFatRes.stdout}\n${badFatRes.stderr}`);
		assert.match(
			String(badFatRes.stderr),
			/optional desktop component could not be set up; PanCode will open in your terminal/,
		);
		assertNoInternalJargon(badFatRes, "corrupt fat slice");
		assert.equal(existsSync(join(dataBadFat, "tools/panterm/0.5.32-1")), false);

		// 5. Disallowed PAX xattr key (SCHILY.xattr.com.apple.quarantine) is refused with zero residue.
		const paxDir = join(root, "offline-pax-xattr");
		mkdirSync(paxDir, { recursive: true });
		const paxBundle = join(paxDir, `pancode-0.9.9-${target}.tar.gz`);
		const paxPt = join(paxDir, `panterm-0.5.32-1-${target}.tar.gz`);
		copyFileSync(bundle099, paxBundle);
		writeFileSync(
			paxPt,
			makeRawTarGz([
				{ name: "PanTerm.app", type: "5" },
				{ name: "PanTerm.app/Contents/Info.plist", type: "0", data: Buffer.from("<plist/>") },
				{
					name: "PaxHeader/panterm",
					type: "x",
					data: makePaxRecord("SCHILY.xattr.com.apple.quarantine", "0081;00000000;Safari;"),
				},
				{
					name: "PanTerm.app/Contents/MacOS/panterm",
					type: "0",
					mode: 0o755,
					data: makeThinMachO(CPU_TYPE_ARM64, "quarantined"),
				},
			]),
		);
		writeFileSync(`${paxPt}.sha256`, `${sha256File(paxPt)}  panterm-0.5.32-1-${target}.tar.gz\n`);
		const dataPax = join(root, "data-pax-xattr");
		const paxRes = runInstall(
			[
				"--bundle",
				paxBundle,
				"--install-dir",
				join(root, "install-pax"),
				"--bin-dir",
				join(root, "bin-pax"),
				"--yes",
				"--no-gui",
				"--no-post-install",
				"--no-modify-path",
			],
			{ HOME: homeBad, PANCODE_DATA_DIR: dataPax },
			darwinArmBin,
		);
		assert.equal(paxRes.status, 0, `${paxRes.stdout}\n${paxRes.stderr}`);
		assert.match(
			String(paxRes.stderr),
			/optional desktop component could not be set up; PanCode will open in your terminal/,
		);
		assertNoInternalJargon(paxRes, "disallowed PAX xattr");
		assert.equal(existsSync(join(dataPax, "tools/panterm/0.5.32-1")), false);

		// 6. Malicious archive with chained escaping symlinks (even with matching sidecar) is rejected with zero residue.
		const evilDir = join(root, "offline-evil");
		mkdirSync(evilDir, { recursive: true });
		const evilBundle = join(evilDir, `pancode-0.9.9-${target}.tar.gz`);
		const evilPt = join(evilDir, `panterm-0.5.32-1-${target}.tar.gz`);
		copyFileSync(bundle099, evilBundle);
		writeFileSync(
			evilPt,
			makeRawTarGz([
				{ name: "PanTerm.app", type: "5" },
				{ name: "PanTerm.app/Contents/Info.plist", type: "0", data: Buffer.from("<plist/>") },
				{
					name: "PanTerm.app/Contents/MacOS/panterm",
					type: "0",
					mode: 0o755,
					data: makeThinMachO(CPU_TYPE_ARM64, "evil"),
				},
				{ name: "PanTerm.app/Contents/p", type: "2", linkname: "../Contents" },
				{ name: "PanTerm.app/Contents/q", type: "2", linkname: "p/../.." },
			]),
		);
		writeFileSync(`${evilPt}.sha256`, `${sha256File(evilPt)}  panterm-0.5.32-1-${target}.tar.gz\n`);
		const dataEvil = join(root, "data-evil");
		const evilRes = runInstall(
			[
				"--bundle",
				evilBundle,
				"--install-dir",
				join(root, "install-evil"),
				"--bin-dir",
				join(root, "bin-evil"),
				"--yes",
				"--no-gui",
				"--no-post-install",
				"--no-modify-path",
			],
			{ HOME: homeBad, PANCODE_DATA_DIR: dataEvil },
			darwinArmBin,
		);
		assert.equal(evilRes.status, 0, `${evilRes.stdout}\n${evilRes.stderr}`);
		assert.match(
			String(evilRes.stderr),
			/optional desktop component could not be set up; PanCode will open in your terminal/,
		);
		assertNoInternalJargon(evilRes, "chained symlink escape");
		assert.equal(existsSync(join(dataEvil, "tools/panterm/0.5.32-1")), false);
	});
});
