// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import type { SpawnSyncOptionsWithStringEncoding } from "node:child_process";
import { spawnSync } from "node:child_process";

/**
 * Version reading and comparison for third-party binaries.
 *
 * Every tool in the registry answers `--version` with something different:
 * `herdr 0.8.2` on one line, and a six-line block from yazi whose version sits
 * on the second line after a label. Nothing here tries to know those formats.
 * The first dotted triple in the output is the version, which is true of every
 * tool here and of every convention they might move to.
 */

const VERSION_PATTERN = /(\d+)\.(\d+)\.(\d+)/;

/** How long a version probe may take before the binary is treated as unusable. */
const PROBE_TIMEOUT_MS = 2000;

/** The first dotted triple in some `--version` output. */
function parseVersion(output: string): string | null {
	const match = VERSION_PATTERN.exec(output);
	if (!match) return null;
	return `${match[1]}.${match[2]}.${match[3]}`;
}

/**
 * Negative when `a` is older than `b`, zero when equal, positive when newer.
 * Unparseable input sorts oldest, so an unreadable version never satisfies a
 * minimum.
 */
function compareVersions(a: string, b: string): number {
	const left = numericParts(a);
	const right = numericParts(b);
	for (let i = 0; i < 3; i += 1) {
		const diff = (left[i] ?? 0) - (right[i] ?? 0);
		if (diff !== 0) return diff;
	}
	return 0;
}

/** True when `found` is at least `minimum`. A null `found` never satisfies. */
export function satisfiesMinimum(found: string | null, minimum: string): boolean {
	if (found === null) return false;
	return compareVersions(found, minimum) >= 0;
}

/**
 * Run a binary's version command and read the version out of it.
 *
 * Results are memoized per absolute path for the life of the process. The
 * resolution ladder is consulted every time a pane preset or a doctor row wants
 * a tool, and each miss would otherwise be a process spawn on the interactive
 * path. A binary replaced under a running PanCode keeps its first answer until
 * restart, which is the same staleness every other PATH lookup here carries.
 */
export function probeBinaryVersion(binaryPath: string, args: ReadonlyArray<string>): string | null {
	const cached = probeCache.get(binaryPath);
	if (cached !== undefined) return cached;
	let version: string | null = null;
	try {
		const options: SpawnSyncOptionsWithStringEncoding = {
			timeout: PROBE_TIMEOUT_MS,
			encoding: "utf8",
			// A version probe must never inherit a terminal or wait on input: some
			// of these binaries are full-screen programs when given a tty.
			stdio: ["ignore", "pipe", "pipe"],
		};
		// Closing stdin is not enough: yazi opens /dev/tty itself, puts it in raw mode to query the terminal and
		// reads the reply, and took the operator's next keystroke with it when probed from a pane. A session of
		// its own has no controlling terminal to open. Windows has none either way, and would get a console.
		// Node's synchronous runner honors `detached` as the asynchronous one does; only its typings omit it.
		const result = spawnSync(binaryPath, [...args], Object.assign(options, { detached: process.platform !== "win32" }));
		if (result.error === undefined) {
			version = parseVersion(`${result.stdout ?? ""}\n${result.stderr ?? ""}`);
		}
	} catch {
		version = null;
	}
	probeCache.set(binaryPath, version);
	return version;
}

/**
 * Verify that `binaryPath` can actually be executed with `args` (exits 0 with no spawn error).
 * Uncached so install/repair verification always observes the bytes currently on disk.
 */
export function probeBinaryRunnable(binaryPath: string, args: ReadonlyArray<string>): boolean {
	if (args.length === 0) return true;
	try {
		const options: SpawnSyncOptionsWithStringEncoding = {
			timeout: PROBE_TIMEOUT_MS,
			encoding: "utf8",
			stdio: ["ignore", "pipe", "pipe"],
			windowsHide: true,
		};
		const result = spawnSync(binaryPath, [...args], Object.assign(options, { detached: process.platform !== "win32" }));
		return result.error === undefined && result.status === 0;
	} catch {
		return false;
	}
}

const probeCache = new Map<string, string | null>();

function numericParts(value: string): number[] {
	const match = VERSION_PATTERN.exec(value);
	if (!match) return [0, 0, 0];
	return [Number(match[1]), Number(match[2]), Number(match[3])];
}
