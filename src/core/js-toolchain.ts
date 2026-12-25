// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
/**
 * Which package manager runs a project's scripts, and whether a failed run ever started one. `verify`, host
 * verification and the base replay read both here, so a missing toolchain is never one's failed check (#102).
 */
import { accessSync, constants, existsSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import { stripVTControlCharacters } from "node:util";
import { isStrictDescendant } from "./path-containment.js";

export type JsPackageManager = "npm" | "pnpm" | "yarn" | "bun";

const MANIFEST_MAX_BYTES = 1024 * 1024;

const LOCKFILES: ReadonlyArray<readonly [string, JsPackageManager]> = [
	["pnpm-lock.yaml", "pnpm"],
	["yarn.lock", "yarn"],
	["bun.lock", "bun"],
	["bun.lockb", "bun"],
	["package-lock.json", "npm"],
];

const INSTALL: Record<JsPackageManager | "node", string> = {
	npm: "install Node.js, which includes npm, and put it on PATH",
	pnpm: "install pnpm (`corepack enable` or `npm install -g pnpm`) and put it on PATH",
	yarn: "install yarn (`corepack enable` or `npm install -g yarn`) and put it on PATH",
	bun: "install Bun and put it on PATH",
	node: "install Node.js and put it on PATH",
};

function isJsPackageManager(name: string): name is JsPackageManager {
	return name === "npm" || name === "pnpm" || name === "yarn" || name === "bun";
}

/** Why a program not on PATH kept a check from running, and the remedy, as one clause. */
export function notOnPath(program: string): string {
	return `${program} was not found on PATH; ${isJsPackageManager(program) || program === "node" ? INSTALL[program] : "install it and put it on PATH"}`;
}

/** The package manager `argv` starts, or null when it starts something else. */
export function jsPackageManagerOf(argv: ReadonlyArray<string>): JsPackageManager | null {
	const name = path.basename(argv[0] ?? "");
	return isJsPackageManager(name) ? name : null;
}

function managerDeclaredIn(dir: string): JsPackageManager | undefined {
	try {
		const manifest = path.join(dir, "package.json");
		const stat = statSync(manifest);
		if (stat.isFile() && stat.size <= MANIFEST_MAX_BYTES) {
			const declared: unknown = JSON.parse(readFileSync(manifest, "utf8")).packageManager;
			const name = typeof declared === "string" ? declared.trim().split("@")[0] : undefined;
			if (name !== undefined && isJsPackageManager(name)) return name;
		}
	} catch {
		// A missing or malformed manifest still permits lockfile-based discovery.
	}
	return LOCKFILES.find(([lockfile]) => existsSync(path.join(dir, lockfile)))?.[1];
}

/**
 * The manager `cwd` declares: its `packageManager` field, else its lockfile, else what the nearest enclosing directory
 * up to `root` declares (a workspace package names none of its own), else npm.
 */
export function resolveJsPackageManager(cwd: string, root: string = cwd): JsPackageManager {
	for (let dir = cwd; ; dir = path.dirname(dir)) {
		const declared = managerDeclaredIn(dir);
		if (declared !== undefined) return declared;
		if (!isStrictDescendant(dir, root)) return "npm";
	}
}

function isExecutableFile(file: string): boolean {
	try {
		accessSync(file, constants.X_OK);
		return statSync(file).isFile();
	} catch {
		return false;
	}
}

/**
 * `env` with PanCode's own Node at the end of PATH when PATH has no node. An installed PanCode starts without its
 * bundled Node on PATH, and a project's own Node must always win over it.
 */
export function withNodeFallback(env: NodeJS.ProcessEnv, execPath: string = process.execPath): NodeJS.ProcessEnv {
	const dirs = (env.PATH ?? "").split(path.delimiter).filter(Boolean);
	if (dirs.some((dir) => isExecutableFile(path.join(dir, path.basename(execPath))))) return env;
	return { ...env, PATH: [...dirs, path.dirname(execPath)].join(path.delimiter) };
}

/**
 * The first words of a failure to start a program: from the spawn itself, a sandbox launcher or the base replay. `env`'s
 * own is left out: {@link withNodeFallback} gives every manager a Node, so only a started script can print it.
 */
const LAUNCH_FAILURE =
	/^(?:spawn |bwrap: execvp |sandbox-exec: execvp\(\) of |(?:pancode-[a-z]+|base-check): (?:line )?\d+: (?:exec: )?|base preflight: )['‘"]?(?:\S*\/)?(npm|pnpm|yarn|bun|node)(?=['’":\s]).*/u;

/** pnpm's own refusal, before it starts a script; only its warnings can come first. */
const PNPM_REFUSAL = /^(?:WARN\b.*\n\s*)*ERR_PNPM_UNSUPPORTED_ENGINE\b/u;
const PNPM_REFUSED_VERSION =
	/Your (Node|pnpm) version is incompatible[\s\S]*?Expected version: (\P{Cc}{1,60})\r?\nGot: (\P{Cc}{1,40})/gu;

/**
 * Why a failed npm, pnpm, yarn or bun command never started its script, and the remedy, as one clause. Null when it
 * started one, whose failure is then the check's own, and for any other command. `launched` says a process was created:
 * a spawn error in its output is then a line its script printed.
 */
export function jsToolchainUnavailable(argv: ReadonlyArray<string>, output: string, launched: boolean): string | null {
	const manager = jsPackageManagerOf(argv);
	if (manager === null) return null;
	const text = stripVTControlCharacters(output).trim();
	const launch = launched && text.startsWith("spawn ") ? null : LAUNCH_FAILURE.exec(text);
	const missing = launch?.[1];
	if (missing === "node" || missing === manager) {
		const why = /EACCES|denied/iu.test(launch?.[0] ?? "") ? "is not executable" : "was not found on PATH";
		return `${missing} ${why}; ${INSTALL[missing]}`;
	}
	if (manager !== "pnpm" || !PNPM_REFUSAL.test(text)) return null;
	const versions = [...text.matchAll(PNPM_REFUSED_VERSION)].map(
		([, tool, want, got]) => `${tool} is ${got}, not ${want}`,
	);
	return `pnpm refused to run: ${versions.join(" and ") || "its Node.js or pnpm version is unsupported"}; put the version package.json asks for first on PATH`;
}
