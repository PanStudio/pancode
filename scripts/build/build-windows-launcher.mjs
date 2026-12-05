#!/usr/bin/env node
// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
// Builds and checks the native Windows launcher in assets/windows-launcher/,
// installed as the managed shim's git.exe and as the installer's pancode.exe.
//
//   node scripts/build/build-windows-launcher.mjs --verify-pins   committed binaries match pins.json (no compiler)
//   node scripts/build/build-windows-launcher.mjs --check         rebuild with the pinned zig and compare byte for byte
//   node scripts/build/build-windows-launcher.mjs --write         rebuild into assets/windows-launcher/ and update pins.json
//
// --zig <path> uses that zig binary (it must report the version pinned in
// scripts/build/pinned-zig.mjs). Otherwise the pinned zig release is downloaded,
// checked against its SHA-256 and unpacked under $TMPDIR. The build is deterministic: the same source and zig give the
// same bytes on any host.
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { pinnedZig, sha256, zigEnv } from "./pinned-zig.mjs";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
const ASSETS = join(ROOT, "assets", "windows-launcher");
const SOURCE = join(ASSETS, "launcher.c");
const PIN_FILE = join(ASSETS, "pins.json");
const TARGETS = { x64: "x86_64-windows-gnu", arm64: "aarch64-windows-gnu" };

const assetPath = (arch) => join(ASSETS, `win32-${arch}`, "launcher.exe");

function fail(message) {
	process.stderr.write(`build-windows-launcher: ${message}\n`);
	process.exit(1);
}

function readPins() {
	const recorded = existsSync(PIN_FILE) ? JSON.parse(readFileSync(PIN_FILE, "utf8")) : {};
	const pins = {};
	for (const arch of Object.keys(TARGETS)) {
		const pin = recorded[arch];
		pins[arch] = typeof pin === "string" && /^[0-9a-f]{64}$/.test(pin) ? pin : "missing";
	}
	return pins;
}

function build(zig, arch, output, cache) {
	const include = join(dirname(zig), "lib", "libc", "include", "any-windows-any");
	const args = [
		"cc",
		"-target",
		TARGETS[arch],
		"-Os",
		"-ffreestanding",
		"-fno-stack-protector",
		"-nostdlib",
		"-isystem",
		include,
		"-Wall",
		"-Wextra",
		"-Werror",
		"-Wl,--entry=launch",
		"-Wl,--subsystem,console",
		"-lkernel32",
		"-o",
		output,
		SOURCE,
	];
	execFileSync(zig, args, { env: zigEnv(cache), stdio: "inherit" });
	return readFileSync(output);
}

async function main() {
	const argv = process.argv.slice(2);
	const mode = argv.find((value) => ["--verify-pins", "--check", "--write"].includes(value));
	if (mode === undefined) fail("pass --verify-pins, --check or --write");
	const zigFlag = argv.indexOf("--zig");
	const pins = readPins();

	if (mode === "--verify-pins") {
		for (const [arch, pin] of Object.entries(pins)) {
			const actual = existsSync(assetPath(arch)) ? sha256(readFileSync(assetPath(arch))) : "missing";
			if (actual !== pin) fail(`${assetPath(arch)} is ${actual}, pinned ${pin}`);
		}
		process.stdout.write("windows launchers match their pins\n");
		return;
	}

	const scratch = mkdtempSync(join(tmpdir(), "pancode-windows-launcher-"));
	try {
		const zig = await pinnedZig({
			explicit: zigFlag >= 0 ? (argv[zigFlag + 1] ?? fail("--zig needs a path")) : undefined,
			log: (line) => process.stderr.write(`build-windows-launcher: ${line}\n`),
			fail,
		});
		let mismatched = false;
		for (const arch of Object.keys(TARGETS)) {
			const built = build(zig, arch, join(scratch, `launcher-${arch}.exe`), join(scratch, "cache"));
			const digest = sha256(built);
			if (mode === "--write") {
				mkdirSync(dirname(assetPath(arch)), { recursive: true });
				writeFileSync(assetPath(arch), built);
				process.stdout.write(`${arch}: "${digest}" (${built.length} bytes)\n`);
				pins[arch] = digest;
				continue;
			}
			const committed = existsSync(assetPath(arch)) ? readFileSync(assetPath(arch)) : null;
			if (committed === null || !committed.equals(built) || digest !== pins[arch]) {
				mismatched = true;
				process.stderr.write(
					`build-windows-launcher: ${arch} rebuilt ${digest}, committed ${committed === null ? "missing" : sha256(committed)}, pinned ${pins[arch]}\n`,
				);
			}
		}
		if (mode === "--write") writeFileSync(PIN_FILE, `${JSON.stringify(pins, null, "\t")}\n`);
		if (mismatched) process.exit(1);
		if (mode === "--check") process.stdout.write("windows launchers rebuild byte for byte and match their pins\n");
	} finally {
		rmSync(scratch, { recursive: true, force: true });
	}
}

await main();
