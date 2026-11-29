// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { readFileSync, realpathSync, statSync } from "node:fs";
import { join } from "node:path";
import { sha256Hex } from "../../hash.js";
import { resolvePackageRoot } from "../../package-root.js";

/** The helper's digest by its stat, so a call rereads only pins.json; the pin itself is checked on every call. */
let digested: { path: string; key: string; sha256: string } | null = null;

/**
 * The native helper a proxied bubblewrap launch runs ahead of its command to bind the loopback listeners and hand
 * them to the host (assets/egress-setup/egress-setup.c). It ships prebuilt per Linux architecture and pinned by
 * SHA-256 in assets/egress-setup/pins.json; nothing else binds those listeners, so a helper that is missing,
 * not executable or not the pinned bytes refuses the launch rather than run it some other way.
 *
 * Returns the helper's physical path, or why a proxied launch cannot run on this install. `root` is the package root.
 */
export function egressSetupHelper(root?: string): string | Error {
	const arch = process.arch === "x64" || process.arch === "arm64" ? process.arch : null;
	if (process.platform !== "linux" || arch === null)
		return new Error(`PanCode ships no egress setup helper for ${process.platform}-${process.arch}`);
	if (root === undefined) {
		try {
			root = resolvePackageRoot();
		} catch (error) {
			return new Error(`PanCode's package root is unknown (${error instanceof Error ? error.message : String(error)})`);
		}
	}
	const relative = `assets/egress-setup/linux-${arch}/egress-setup`;
	const reinstall = "reinstall PanCode";
	let path: string;
	let key: string;
	try {
		path = realpathSync(join(root, relative));
		const stat = statSync(path);
		if (!stat.isFile() || (stat.mode & 0o111) === 0)
			return new Error(`PanCode's egress setup helper ${relative} is not executable; ${reinstall}`);
		key = `${stat.dev}:${stat.ino}:${stat.size}:${stat.mtimeMs}:${stat.ctimeMs}`;
	} catch {
		return new Error(`PanCode's egress setup helper ${relative} is missing; ${reinstall}`);
	}
	let pin: unknown;
	let actual: string;
	try {
		pin = (
			JSON.parse(readFileSync(join(root, "assets", "egress-setup", "pins.json"), "utf8")) as Record<string, unknown>
		)[arch];
		actual =
			digested !== null && digested.path === path && digested.key === key
				? digested.sha256
				: sha256Hex(readFileSync(path));
	} catch (error) {
		return new Error(
			`PanCode's egress setup helper ${relative} could not be checked (${error instanceof Error ? error.message : String(error)}); ${reinstall}`,
		);
	}
	digested = { path, key, sha256: actual };
	if (actual !== pin) return new Error(`PanCode's egress setup helper ${relative} does not match its pin; ${reinstall}`);
	return path;
}
