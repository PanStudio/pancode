#!/usr/bin/env node
// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
// Builds and checks the native egress setup helper in assets/egress-setup/,
// which binds a proxied bubblewrap launch's loopback listeners and hands them
// to the host (src/core/sandbox/egress/helper.ts).
//
//   node scripts/build/build-egress-setup.mjs --verify-pins   committed binaries match pins.json (no compiler)
//   node scripts/build/build-egress-setup.mjs --check         rebuild with the pinned zig and compare byte for byte
//   node scripts/build/build-egress-setup.mjs --write         rebuild into assets/egress-setup/ and update pins.json
//
// --zig <path> uses that zig binary (it must report the version pinned in
// scripts/build/pinned-zig.mjs). Otherwise the pinned zig release is downloaded,
// checked against its SHA-256 and unpacked under $TMPDIR. The build is
// deterministic: the same source and zig give the same bytes on any host.
import { execFileSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { pinnedZig, sha256, zigEnv } from "./pinned-zig.mjs";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
const ASSETS = join(ROOT, "assets", "egress-setup");
const SOURCE = join(ASSETS, "egress-setup.c");
const PIN_FILE = join(ASSETS, "pins.json");
// Linux only: the egress bridge runs inside bubblewrap. One static binary per
// architecture serves glibc, old glibc and musl hosts alike.
const TARGETS = { x64: "x86_64-linux-none", arm64: "aarch64-linux-none" };

export const egressSetupAssetPath = (arch) => join(ASSETS, `linux-${arch}`, "egress-setup");

function fail(message) {
	process.stderr.write(`build-egress-setup: ${message}\n`);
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

/** The committed binaries' problems against pins.json: missing, not executable or not the pinned bytes. */
export function egressSetupPinProblems() {
	const problems = [];
	for (const [arch, pin] of Object.entries(readPins())) {
		const path = egressSetupAssetPath(arch);
		if (!existsSync(path)) {
			problems.push(`${path} is missing, pinned ${pin}`);
			continue;
		}
		const actual = sha256(readFileSync(path));
		if (actual !== pin) problems.push(`${path} is ${actual}, pinned ${pin}`);
		if ((statSync(path).mode & 0o111) === 0) problems.push(`${path} is not executable`);
	}
	return problems;
}

/** The pinned SHA-256 per architecture, as recorded in release.json. */
export const egressSetupPins = () => readPins();

function build(zig, arch, output, cache) {
	const args = [
		"cc",
		"-target",
		TARGETS[arch],
		"-Os",
		"-ffreestanding",
		"-fno-stack-protector",
		"-fno-builtin",
		"-fno-pie",
		"-fno-asynchronous-unwind-tables",
		"-fno-unwind-tables",
		"-nostdlib",
		"-static",
		"-s",
		"-Wall",
		"-Wextra",
		"-Werror",
		"-Wl,--build-id=none",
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

	if (mode === "--verify-pins") {
		const problems = egressSetupPinProblems();
		if (problems.length > 0) fail(problems.join("\n"));
		process.stdout.write("egress setup helpers match their pins\n");
		return;
	}

	const pins = readPins();
	const scratch = mkdtempSync(join(tmpdir(), "pancode-egress-setup-"));
	try {
		const zig = await pinnedZig({
			explicit: zigFlag >= 0 ? (argv[zigFlag + 1] ?? fail("--zig needs a path")) : undefined,
			log: (line) => process.stderr.write(`build-egress-setup: ${line}\n`),
			fail,
		});
		let mismatched = false;
		for (const arch of Object.keys(TARGETS)) {
			const built = build(zig, arch, join(scratch, `egress-setup-${arch}`), join(scratch, "cache"));
			const digest = sha256(built);
			const path = egressSetupAssetPath(arch);
			if (mode === "--write") {
				mkdirSync(dirname(path), { recursive: true });
				writeFileSync(path, built);
				chmodSync(path, 0o755);
				process.stdout.write(`${arch}: "${digest}" (${built.length} bytes)\n`);
				pins[arch] = digest;
				continue;
			}
			const committed = existsSync(path) ? readFileSync(path) : null;
			if (committed === null || !committed.equals(built) || digest !== pins[arch]) {
				mismatched = true;
				process.stderr.write(
					`build-egress-setup: ${arch} rebuilt ${digest}, committed ${committed === null ? "missing" : sha256(committed)}, pinned ${pins[arch]}\n`,
				);
			}
		}
		if (mode === "--write") writeFileSync(PIN_FILE, `${JSON.stringify(pins, null, "\t")}\n`);
		if (mismatched) process.exit(1);
		if (mode === "--check") process.stdout.write("egress setup helpers rebuild byte for byte and match their pins\n");
	} finally {
		rmSync(scratch, { recursive: true, force: true });
	}
}

if (process.argv[1] === fileURLToPath(import.meta.url)) await main();
