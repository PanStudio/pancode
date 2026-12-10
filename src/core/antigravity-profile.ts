// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
/**
 * Where an Antigravity (`agy acp`) launch keeps its login, and whether that login is this OS account's own. Path and
 * stat only, so the launch, dispatch admission, the connection probe and doctor all read the same answer without
 * loading the ACP adapter.
 */
import { lstatSync, realpathSync, type Stats, statSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import type { DelegationAgentConfig } from "./defaults.js";
import { shellJoin } from "./shell-quote.js";

const PATH_FLAGS = new Set(["--gemini-dir", "--gemini_dir", "--app-data-dir", "--app_data_dir"]);
const GEMINI_DIR_FLAGS = new Set(["--gemini-dir", "--gemini_dir"]);
const APP_DATA_DIR_FLAGS = new Set(["--app-data-dir", "--app_data_dir"]);
/** agy's defaults for a launch that names no profile flag: `~/.gemini` and `antigravity-cli` inside it. */
const DEFAULT_GEMINI_DIR = ".gemini";
const DEFAULT_APP_DATA_DIR = "antigravity-cli";

/** CA bundles agy's bundled Python is pointed at on Linux, first existing one wins; it misses some distros' paths. */
const LINUX_CA_BUNDLES = [
	"/etc/ssl/certs/ca-bundle.crt",
	"/etc/ssl/certs/ca-certificates.crt",
	"/etc/pki/tls/certs/ca-bundle.crt",
	"/etc/ssl/cert.pem",
];
/**
 * On Linux, the operator's own `SSL_CERT_FILE`/`SSL_CERT_DIR` (the child's allowlisted environment would drop them),
 * else the first CA bundle present as `SSL_CERT_FILE`, so agy's bundled Python verifies TLS on distros whose bundle
 * sits where it does not look. Nothing when the entry sets either key, or off Linux.
 */
export function antigravityCertificateEnv(
	env: Readonly<Record<string, string>>,
	source: NodeJS.ProcessEnv,
): Record<string, string> {
	if (process.platform !== "linux" || env.SSL_CERT_FILE !== undefined || env.SSL_CERT_DIR !== undefined) return {};
	const { SSL_CERT_FILE: file, SSL_CERT_DIR: dir } = source;
	if (file || dir) return { ...(file ? { SSL_CERT_FILE: file } : {}), ...(dir ? { SSL_CERT_DIR: dir } : {}) };
	const bundle = [source.NIX_SSL_CERT_FILE, ...LINUX_CA_BUNDLES].find(
		(candidate): candidate is string =>
			candidate !== undefined &&
			path.isAbsolute(candidate) &&
			statSync(candidate, { throwIfNoEntry: false })?.isFile() === true,
	);
	return bundle === undefined ? {} : { SSL_CERT_FILE: bundle };
}

/** An `agy acp` recipe, whether the command is the bare name or a path to the binary. */
export function isAntigravityAcp(agent: DelegationAgentConfig): boolean {
	const name = path
		.basename(agent.command)
		.toLowerCase()
		.replace(/\.(?:exe|cmd|bat)$/u, "");
	return name === "agy" && agent.args[0] === "acp";
}

function expandHome(value: string, home: string | undefined): string {
	if (home === undefined) return value;
	return value === "~" ? home : value.startsWith("~/") ? path.join(home, value.slice(2)) : value;
}

/** The last non-empty value given for one of `flags`, as `--flag value` or `--flag=value`; a consumed value is skipped. */
function flagValue(args: ReadonlyArray<string>, flags: ReadonlySet<string>): string | undefined {
	let value: string | undefined;
	for (let index = 0; index < args.length; index++) {
		const [flag, inline] = (args[index] ?? "").split(/=(.*)/su, 2);
		if (flag === undefined || !flags.has(flag)) continue;
		const given = inline ?? args[++index];
		// A trailing flag or an empty value names no directory; agy's default stands.
		if (given !== undefined && given.trim().length > 0) value = given;
	}
	return value;
}

interface AntigravityProfile {
	/** The entry's args with `~` in the profile flags expanded. */
	args: string[];
	/** `<gemini-dir>`, agy's state root. */
	geminiDir: string;
	/** `<gemini-dir>/<app-data-dir>`, which holds its login and `conversations/` store. */
	profileDir: string;
}

/** The profile an agy launch uses: its flags, `~` resolved against the child's HOME, else agy's defaults. */
export function antigravityProfile(
	agent: DelegationAgentConfig,
	childHome: string | undefined,
	cwd: string,
): AntigravityProfile {
	const home = [childHome, process.env.HOME, homedir()].find((value) => value !== undefined && value.length > 0);
	const args = agent.args.map((arg, index) => {
		const [flag, inline] = arg.split(/=(.*)/su, 2);
		if (inline !== undefined && flag !== undefined && PATH_FLAGS.has(flag)) return `${flag}=${expandHome(inline, home)}`;
		return PATH_FLAGS.has(agent.args[index - 1] ?? "") ? expandHome(arg, home) : arg;
	});
	const geminiDir = path.resolve(
		cwd,
		flagValue(args, GEMINI_DIR_FLAGS) ?? path.join(home ?? homedir(), DEFAULT_GEMINI_DIR),
	);
	return {
		args,
		geminiDir,
		profileDir: path.resolve(geminiDir, flagValue(args, APP_DATA_DIR_FLAGS) ?? DEFAULT_APP_DATA_DIR),
	};
}

/** The HOME an agy child gets: the entry's own value (a `{env:NAME}` reference read from this process), else none. */
function entryHome(agent: DelegationAgentConfig): string | undefined {
	const value = agent.env?.HOME;
	if (value === undefined) return undefined;
	const reference = /^\{env:([A-Z_][A-Z0-9_]*)\}$/u.exec(value);
	return reference === null ? value : process.env[reference[1] ?? ""];
}

/** The file agy writes when a Google sign-in completes, in the profile's app-data dir. */
const SIGN_IN_FILE = "antigravity-oauth-token";

/** Sign-in files agy keeps in `<gemini-dir>` and in its app-data dir; only their metadata is ever read. */
const GEMINI_DIR_AUTH_MARKERS = [
	"oauth_creds.json",
	"google_accounts.json",
	"jetski-standalone-oauth-token",
	"mcp_oauth_tokens.json",
];
const PROFILE_AUTH_MARKERS = [
	SIGN_IN_FILE,
	"oauth_creds.json",
	"google_accounts.json",
	"auth.json",
	"credentials.json",
	"state.vscdb",
	"user_settings.pb",
	"mcp_oauth_tokens.json",
];

/**
 * The command that signs a launch's profile in, for the operator to run once in a terminal: the launch's own profile
 * flags (`~` already expanded by `antigravityProfile`), then `--login`.
 */
export function antigravityLoginCommand(command: string, launchArgs: ReadonlyArray<string>): string {
	const profile: string[] = [];
	for (let index = 0; index < launchArgs.length; index++) {
		const arg = launchArgs[index] ?? "";
		if (!PATH_FLAGS.has(arg.split("=", 1)[0] ?? "")) continue;
		if (arg.includes("=")) profile.push(arg);
		else if (index + 1 < launchArgs.length) profile.push(arg, launchArgs[++index] ?? "");
	}
	return shellJoin([command, "acp", ...profile, "--login"]);
}

/** A launch's sign-in as doctor reports it without starting agy: whether its file is there, and the command that makes it. */
export function antigravitySignIn(
	agent: DelegationAgentConfig,
	cwd: string,
): { present: boolean; loginCommand: string } {
	const launchCwd = agent.cwd === undefined ? cwd : path.resolve(cwd, agent.cwd);
	const { args, profileDir } = antigravityProfile(agent, entryHome(agent), launchCwd);
	return {
		present: statSync(path.join(profileDir, SIGN_IN_FILE), { throwIfNoEntry: false })?.isFile() === true,
		loginCommand: antigravityLoginCommand(agent.command, args),
	};
}

const POOLED = "an Antigravity login serves only the person it belongs to (Antigravity terms section 6(c))";

/**
 * The entry at `target` and what it resolves to, or null only when nothing is there. An entry that exists but does
 * not resolve (a symlink loop, a dangling link, a target this user cannot reach) is refused, not taken as absent.
 */
function resolvedStat(target: string): { link: Stats; real: string; stat: Stats } | null {
	try {
		const link = lstatSync(target, { throwIfNoEntry: false });
		if (link === undefined) return null;
		const real = realpathSync(target);
		return { link, real, stat: statSync(real) };
	} catch (err) {
		throw new Error(
			`Antigravity profile entry ${target} exists but does not resolve (${err instanceof Error ? err.message : String(err)}); ${POOLED}, so PanCode launches agy only on a profile it can confirm is this user's own`,
		);
	}
}

/**
 * Refuses an agy launch whose login is not this OS account's own (no sharing or pooling one person's entitlement).
 * The profile dirs the launch would use, and every sign-in file present in them, must resolve through any symlink to
 * entries this process's user owns that no group or other user can write. A profile not created yet holds no login,
 * and agy itself then answers that a sign-in is needed. Only metadata is read, never a file's contents. Where the
 * platform has no uid (Windows) ownership cannot be checked.
 */
export function assertOwnerBoundAntigravity(agent: DelegationAgentConfig, cwd: string): void {
	// agy starts in the entry's own cwd when it names one, and resolves a relative profile flag there.
	const launchCwd = agent.cwd === undefined ? cwd : path.resolve(cwd, agent.cwd);
	const { geminiDir, profileDir } = antigravityProfile(agent, entryHome(agent), launchCwd);
	const uid = process.getuid?.();
	const entries: Array<{ path: string; directory: boolean }> = [
		{ path: geminiDir, directory: true },
		{ path: profileDir, directory: true },
		...GEMINI_DIR_AUTH_MARKERS.map((name) => ({ path: path.join(geminiDir, name), directory: false })),
		...PROFILE_AUTH_MARKERS.map((name) => ({ path: path.join(profileDir, name), directory: false })),
	];
	for (const entry of entries) {
		const resolved = resolvedStat(entry.path);
		if (resolved === null) continue;
		const { link, real, stat } = resolved;
		if (entry.directory && !stat.isDirectory()) throw new Error(`Antigravity profile ${entry.path} is not a directory`);
		if (uid === undefined) continue;
		const shown = real === entry.path ? entry.path : `${entry.path} (${real})`;
		// The link itself and what it points at must both be this user's.
		const owner = link.uid !== uid ? link.uid : stat.uid;
		if (owner !== uid)
			throw new Error(
				`Antigravity profile entry ${shown} belongs to another account (uid ${owner}, this process runs as uid ${uid}); ${POOLED}, so PanCode launches agy only on a profile this user owns`,
			);
		if ((stat.mode & 0o022) !== 0)
			throw new Error(
				`Antigravity profile entry ${shown} is writable by other users (mode ${(stat.mode & 0o777).toString(8)}); ${POOLED}, so make it private (chmod go-w) before PanCode launches agy on it`,
			);
	}
}
