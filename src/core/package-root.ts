// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { existsSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

/** Injected by tsup (`define`) from `apps/panterm/upstream.lock`; source runs under tsx read the lock directly. */
declare const __PANCODE_PANTERM_VERSION__: string | undefined;

/** The name PanCode is published under on npm. The command, and the package directory inside a bundle, are `pancode`. */
export const PACKAGE_NAME = "@panmorphic/pancode";

/**
 * The name in an installed copy's package.json. The installers and update checks of 0.9.14 refuse a bundle that does not
 * carry the npm name of their own day, so scripts/release/bundle.mjs still writes that one and `pancode upgrade` crosses
 * the rename. Drop it here, in the installers and in native-install.cjs once no supported bundle carries it.
 */
export const isInstalledPackageName = (name: unknown): boolean =>
	name === PACKAGE_NAME || name === "@panstudio/pancode";

let cached: string | null = null;
let cachedPancodeVersion: string | null = null;
let cachedPantermVersion: string | null = null;

export function resolvePackageRoot(metaUrl = import.meta.url): string {
	if (cached) return cached;
	const override = process.env.PANCODE_PACKAGE_ROOT?.trim();
	if (override) {
		cached = resolve(override);
		return cached;
	}
	let dir = resolve(dirname(fileURLToPath(metaUrl)));
	while (true) {
		if (existsSync(join(dir, "package.json"))) {
			cached = dir;
			return dir;
		}
		const parent = dirname(dir);
		if (parent === dir) {
			throw new Error(`Could not find package.json above ${dir}`);
		}
		dir = parent;
	}
}

export function readPancodeVersion(): string {
	if (cachedPancodeVersion) return cachedPancodeVersion;
	const pkg = JSON.parse(readFileSync(join(resolvePackageRoot(), "package.json"), "utf8")) as { version?: string };
	cachedPancodeVersion = pkg.version ?? "0.0.0";
	return cachedPancodeVersion;
}

/** The PanTerm window version this build ships, from `apps/panterm/upstream.lock`. */
export function readPantermVersion(): string {
	if (typeof __PANCODE_PANTERM_VERSION__ === "string" && __PANCODE_PANTERM_VERSION__.length > 0) {
		return __PANCODE_PANTERM_VERSION__;
	}
	if (cachedPantermVersion) return cachedPantermVersion;
	const lock = readFileSync(fileURLToPath(new URL("../../apps/panterm/upstream.lock", import.meta.url)), "utf8");
	const version = /^\[panterm\]\r?\n(?:(?!\[)[^\r\n]*\r?\n)*version\s*=\s*"([^"]+)"/mu.exec(lock)?.[1]?.trim();
	if (!version) throw new Error("Missing [panterm].version in apps/panterm/upstream.lock");
	cachedPantermVersion = version;
	return version;
}
