// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
/**
 * Where an Antigravity (`agy acp`) launch keeps its login, and whether that login is this OS account's own. Path and
 * stat only, so the launch, dispatch admission, the connection probe and doctor all read the same answer without
 * loading the ACP adapter.
 */
import { realpathSync, type Stats, statSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import type { DelegationAgentConfig } from "./defaults.js";

const PATH_FLAGS = new Set(["--gemini-dir", "--gemini_dir", "--app-data-dir", "--app_data_dir"]);
const GEMINI_DIR_FLAGS = new Set(["--gemini-dir", "--gemini_dir"]);
const APP_DATA_DIR_FLAGS = new Set(["--app-data-dir", "--app_data_dir"]);
/** agy's defaults for a launch that names no profile flag: `~/.gemini` and `antigravity-cli` inside it. */
const DEFAULT_GEMINI_DIR = ".gemini";
const DEFAULT_APP_DATA_DIR = "antigravity-cli";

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

export interface AntigravityProfile {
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

/** Sign-in files agy keeps in `<gemini-dir>` and in its app-data dir; only their metadata is ever read. */
const GEMINI_DIR_AUTH_MARKERS = ["oauth_creds.json", "google_accounts.json", "jetski-standalone-oauth-token"];
const PROFILE_AUTH_MARKERS = [
	"antigravity-oauth-token",
	"oauth_creds.json",
	"google_accounts.json",
	"auth.json",
	"credentials.json",
	"state.vscdb",
	"user_settings.pb",
];

const POOLED = "an Antigravity login serves only the person it belongs to (Antigravity terms section 6(c))";

/** Stat of `target` through every symlink, or null when nothing is there. */
function resolvedStat(target: string): { real: string; stat: Stats } | null {
	try {
		const real = realpathSync(target);
		return { real, stat: statSync(real) };
	} catch {
		// Absent: nothing of anyone's login is here to share.
		return null;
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
	const { geminiDir, profileDir } = antigravityProfile(agent, entryHome(agent), cwd);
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
		const { real, stat } = resolved;
		if (entry.directory && !stat.isDirectory()) throw new Error(`Antigravity profile ${entry.path} is not a directory`);
		if (uid === undefined) continue;
		const shown = real === entry.path ? entry.path : `${entry.path} (${real})`;
		if (stat.uid !== uid)
			throw new Error(
				`Antigravity profile entry ${shown} belongs to another account (uid ${stat.uid}, this process runs as uid ${uid}); ${POOLED}, so PanCode launches agy only on a profile this user owns`,
			);
		if ((stat.mode & 0o022) !== 0)
			throw new Error(
				`Antigravity profile entry ${shown} is writable by other users (mode ${(stat.mode & 0o777).toString(8)}); ${POOLED}, so make it private (chmod go-w) before PanCode launches agy on it`,
			);
	}
}
