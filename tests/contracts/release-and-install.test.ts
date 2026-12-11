// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { deepStrictEqual, match, strictEqual } from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { crc32, deflateRawSync } from "node:zlib";

const ROOT = fileURLToPath(new URL("../..", import.meta.url));
const INSTALL_SH = join(ROOT, "scripts/install.sh");
const NATIVE_INSTALL = join(ROOT, "scripts/native-install.cjs");

interface PruneResult {
	proof: boolean;
	removed: Array<{ name: string }>;
	kept: Array<{ name: string; why: string }>;
}
const { prune } = createRequire(import.meta.url)(NATIVE_INSTALL) as {
	prune: (
		root: string,
		options: { inventory: () => { complete: boolean; reason: string; texts: string[] } },
	) => PruneResult;
};

function nodeOf(prefix: string): string {
	return process.platform === "win32" ? join(prefix, "node.exe") : join(prefix, "bin", "node");
}

function writeManifest(root: string, fields: { current: string; previous?: string }): void {
	writeFileSync(
		join(root, "install.json"),
		JSON.stringify({
			schema: 3,
			kind: "pancode-installer",
			node: nodeOf(fields.current),
			launcher: join(root, "bin", "pancode"),
			...fields,
		}),
	);
}

/** prune() reads the home's GUI service files; point it at the scratch root for one synchronous call. */
function withScratchHome<T>(home: string, fn: () => T): T {
	const keys = ["HOME", "XDG_CONFIG_HOME", "XDG_DATA_HOME", "PANCODE_STATE_DIR"] as const;
	const saved = keys.map((key) => [key, process.env[key]] as const);
	process.env.HOME = home;
	process.env.XDG_CONFIG_HOME = join(home, ".config");
	process.env.XDG_DATA_HOME = join(home, ".local/share");
	process.env.PANCODE_STATE_DIR = join(home, "state");
	try {
		return fn();
	} finally {
		for (const [key, value] of saved) {
			if (value === undefined) Reflect.deleteProperty(process.env, key);
			else process.env[key] = value;
		}
	}
}

function buildZip(entries: ReadonlyArray<{ name: string; data: Buffer }>): Buffer {
	const locals: Buffer[] = [];
	const centrals: Buffer[] = [];
	let offset = 0;
	for (const { name, data } of entries) {
		const nameBuf = Buffer.from(name, "utf8");
		const comp = deflateRawSync(data);
		const sum = crc32(data) >>> 0;
		const local = Buffer.alloc(30 + nameBuf.length);
		local.writeUInt32LE(0x04034b50, 0);
		local.writeUInt16LE(20, 4);
		local.writeUInt16LE(8, 8);
		local.writeUInt32LE(sum, 14);
		local.writeUInt32LE(comp.length, 18);
		local.writeUInt32LE(data.length, 22);
		local.writeUInt16LE(nameBuf.length, 26);
		nameBuf.copy(local, 30);
		locals.push(local, comp);
		const central = Buffer.alloc(46 + nameBuf.length);
		central.writeUInt32LE(0x02014b50, 0);
		central.writeUInt16LE(20, 4);
		central.writeUInt16LE(20, 6);
		central.writeUInt16LE(8, 10);
		central.writeUInt32LE(sum, 16);
		central.writeUInt32LE(comp.length, 20);
		central.writeUInt32LE(data.length, 24);
		central.writeUInt16LE(nameBuf.length, 28);
		central.writeUInt32LE(offset, 42);
		nameBuf.copy(central, 46);
		centrals.push(central);
		offset += local.length + comp.length;
	}
	const cd = Buffer.concat(centrals);
	const eocd = Buffer.alloc(22);
	eocd.writeUInt32LE(0x06054b50, 0);
	eocd.writeUInt16LE(entries.length, 8);
	eocd.writeUInt16LE(entries.length, 10);
	eocd.writeUInt32LE(cd.length, 12);
	eocd.writeUInt32LE(offset, 16);
	return Buffer.concat([...locals, cd, eocd]);
}

describe("native installer", () => {
	it("install.sh under WSL refuses a PanTerm zip member that climbs out of the install directory", (t) => {
		const scratch = mkdtempSync(join(tmpdir(), "pancode-install-sh-wsl-traversal-"));
		t.after(() => rmSync(scratch, { recursive: true, force: true }));
		// A Linux x64 glibc host, whatever runs the test: install.sh reads only uname and getconf.
		const seam = join(scratch, "seam");
		mkdirSync(seam);
		writeFileSync(join(seam, "uname"), '#!/bin/sh\ncase "$1" in -m) echo x86_64 ;; *) echo Linux ;; esac\n', {
			mode: 0o755,
		});
		writeFileSync(join(seam, "getconf"), "#!/bin/sh\necho 'glibc 2.35'\n", { mode: 0o755 });

		const stage = join(scratch, "stage");
		const pkg = join(stage, "lib/node_modules/pancode");
		mkdirSync(join(stage, "bin"), { recursive: true });
		mkdirSync(join(pkg, "dist/cli"), { recursive: true });
		mkdirSync(join(pkg, "scripts"), { recursive: true });
		symlinkSync(process.execPath, join(stage, "bin/node"));
		writeFileSync(join(pkg, "package.json"), JSON.stringify({ name: "@panstudio/pancode", version: "0.9.9" }));
		writeFileSync(join(pkg, "dist/cli/index.js"), "process.exit(0);\n");
		writeFileSync(
			join(pkg, "scripts/native-install.cjs"),
			`const fs = require("node:fs"), path = require("node:path");
const [action, root, current, launcher] = process.argv.slice(2);
if (action === "activate") {
	fs.mkdirSync(path.dirname(launcher), { recursive: true });
	fs.writeFileSync(launcher, "#!/bin/sh\\n# pancode-installer launcher\\n", { mode: 0o755 });
	fs.writeFileSync(path.join(root, "install.json"), JSON.stringify({ schema: 3, kind: "pancode-installer", node: path.join(current, "bin", "node"), current, launcher }));
}
`,
		);
		const offline = join(scratch, "offline");
		mkdirSync(offline);
		const bundle = join(offline, "pancode-0.9.9-linux-x64.tar.gz");
		execFileSync("tar", ["-czf", bundle, "-C", stage, "."]);
		const ptAsset = "panterm-0.5.32-1-win-x64.zip";
		const zip = buildZip([
			{ name: "panterm/panterm.exe", data: Buffer.from("MZ-fake-panterm-exe") },
			{ name: "panterm/../escaped.txt", data: Buffer.from("outside the install directory\n") },
		]);
		writeFileSync(join(offline, ptAsset), zip);
		writeFileSync(join(offline, `${ptAsset}.sha256`), `${createHash("sha256").update(zip).digest("hex")}  ${ptAsset}\n`);

		const home = join(scratch, "home");
		const winLocal = join(scratch, "win-local");
		mkdirSync(winLocal, { recursive: true });
		const res = spawnSync(
			"sh",
			[INSTALL_SH, "--bundle", bundle, "--no-modify-path", "--no-post-install", "--no-gui", "--yes"],
			{
				env: {
					PATH: `${seam}:${process.env.PATH ?? "/usr/bin:/bin"}`,
					HOME: home,
					PANCODE_HOME: join(home, "pancode"),
					WSL_DISTRO_NAME: "TestDistro",
					LOCALAPPDATA: winLocal,
					TMPDIR: scratch,
				},
				encoding: "utf8",
			},
		);
		strictEqual(res.status, 0, `${res.stdout}\n${res.stderr}`);
		match(res.stderr, /optional desktop component could not be set up; PanCode will open in your terminal/u);
		strictEqual(existsSync(join(winLocal, "PanCode", "escaped.txt")), false, "a member escaped the install directory");
		strictEqual(existsSync(join(winLocal, "PanCode", "PanTerm", "panterm.exe")), false);
		strictEqual(existsSync(join(home, "pancode", "install", "install.json")), true, "PanCode itself stays installed");
	});

	it("the launcher refuses a manifest whose current version lies outside the owned versions directory", (t) => {
		const root = mkdtempSync(join(tmpdir(), "pancode-native-ownership-"));
		t.after(() => rmSync(root, { recursive: true, force: true }));
		const foreign = join(root, "foreign");
		const marker = join(root, "foreign-ran");
		const cli = join(foreign, "lib/node_modules/pancode/dist/cli/index.js");
		mkdirSync(dirname(nodeOf(foreign)), { recursive: true });
		symlinkSync(process.execPath, nodeOf(foreign));
		mkdirSync(dirname(cli), { recursive: true });
		writeFileSync(cli, `process.getBuiltinModule("node:fs").writeFileSync(${JSON.stringify(marker)}, "ran");\n`);
		mkdirSync(join(root, "bin"));
		writeFileSync(join(root, "bin", "pancode"), "#!/bin/sh\n# pancode-installer launcher\n", { mode: 0o755 });
		mkdirSync(join(root, "versions"));
		writeManifest(root, { current: foreign });

		const res = spawnSync(process.execPath, [NATIVE_INSTALL, "launch", root, "--version"], {
			env: { ...process.env, PANCODE_STATE_DIR: join(root, "state") },
			encoding: "utf8",
		});
		strictEqual(res.status, 1, `${res.stdout}\n${res.stderr}`);
		match(res.stderr, /Invalid installer ownership/u);
		strictEqual(existsSync(marker), false, "the launcher ran a prefix outside versions/");
	});

	it("prune keeps the current version and the rollback target and removes an unreferenced one", (t) => {
		const root = mkdtempSync(join(tmpdir(), "pancode-native-prune-"));
		t.after(() => rmSync(root, { recursive: true, force: true }));
		const version = (name: string): string => {
			const prefix = join(root, "versions", name);
			mkdirSync(join(prefix, "lib/node_modules/pancode"), { recursive: true });
			writeFileSync(
				join(prefix, "lib/node_modules/pancode/package.json"),
				JSON.stringify({ name: "@panstudio/pancode", version: name }),
			);
			return prefix;
		};
		const current = version("0.9.9");
		const previous = version("0.9.8");
		const stale = version("0.9.7");
		writeManifest(root, { current, previous });

		const result = withScratchHome(join(root, "home"), () =>
			prune(root, { inventory: () => ({ complete: true, reason: "", texts: [] }) }),
		);
		strictEqual(result.proof, true);
		deepStrictEqual(result.kept.map((entry) => [entry.name, entry.why]).sort(), [
			["0.9.8", "previous"],
			["0.9.9", "current"],
		]);
		deepStrictEqual(
			result.removed.map((entry) => entry.name),
			["0.9.7"],
		);
		strictEqual(existsSync(previous), true, "rollback target removed");
		strictEqual(existsSync(current), true);
		strictEqual(existsSync(stale), false);
	});
});
