// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { readdirSync, rmSync } from "node:fs";
import { sha256Hex } from "../../core/hash.js";
import type { InternalGitOperation, InternalGitPolicy } from "../../core/internal-git.js";
import { makeDirectorySync } from "../../core/make-directory.js";
import { isSameOrDescendant } from "../../core/path-containment.js";
import {
	createGitHooksFingerprinter,
	type GitHookChange,
	type GitHookFile,
	gitHookEntryId,
	UNLISTED_GIT_CONFIG_KEY,
} from "../../core/sandbox/git-hooks-fingerprint.js";
import type { AutonomyLevel } from "../../lib/autonomy/autonomy.js";
import {
	createGitHookDriftGuard,
	describeGitHookChange,
	type GitHookDriftGuard,
	type GitHookDriftReport,
	realOrResolved,
} from "./hook-drift.js";

/**
 * The commands `git lfs install --local` writes, which run git-lfs from PATH
 * rather than anything the repository names, by the hash a config entry
 * carries: the whole value, so one with a second line never matches.
 */
const STOCK_LFS_FILTER = new Map(
	Object.entries({
		"filter.lfs.clean": "git-lfs clean -- %f",
		"filter.lfs.smudge": "git-lfs smudge -- %f",
		"filter.lfs.process": "git-lfs filter-process",
	}).map(([key, value]) => [key, sha256Hex(value)]),
);

/**
 * A filter driver set in the repository's own config, local or worktree scope, other than stock git-lfs, a git-lfs
 * extension command, which that filter runs, or config git could not list, which may set either.
 */
function repositoryFilter(entry: GitHookFile): boolean {
	if (entry.key === UNLISTED_GIT_CONFIG_KEY) return true;
	if (entry.key === undefined || !(entry.key.startsWith("filter.") || entry.key.startsWith("lfs."))) return false;
	if (entry.scope !== "local" && entry.scope !== "worktree") return false;
	return STOCK_LFS_FILTER.get(entry.key) !== entry.hash;
}

/**
 * How git that PanCode runs itself (src/core/internal-git.ts) meets hook drift.
 * A task worktree's `git worktree add`, the merge that lands a worker's
 * result and the ref updates around them run in PanCode's own process, outside
 * any sandbox, so a hook or an executable config value planted during the
 * session would run with the operator's privileges on PanCode's next internal
 * operation, without any tool call for the drift guard's ask to stop.
 *
 * Such an operation never runs a repository hook: `internalGitArgv` pins
 * core.hooksPath to /dev/null on every one. Before it the policy checks the
 * session's drift guard, and for a repository outside the workspace a guard
 * of its own whose baseline is the first operation there. Without drift the
 * operation runs as the repository configures it, hooks apart. After drift at
 * autonomy `default` it also runs with core.hooksPath at an empty directory
 * and every changed executable config key set to a value that runs nothing,
 * and the transcript and the exit summary name the operation and the changes.
 * At `yolo` changed config runs as configured and the exit summary still
 * records the drift.
 */

/**
 * How an internal operation ran after drift: a mutation with hooks off and
 * the changed config overridden, a read with the changed config overridden,
 * an operation skipped because a changed key cannot be overridden, or a mutation
 * under yolo, as configured.
 */
type InternalGitOutcome = "hooks-off" | "overridden" | "skipped" | "yolo";

/** The operation label of PanCode's read-only git (status, diff, ls-files, hash-object) after config drift. */
const INTERNAL_GIT_READS = "read-only git";

/** What one internal operation met: reported once per operation and set of changes. */
export interface InternalGitDriftRecord {
	operation: string;
	repository: string;
	/** True unless it ran as configured under yolo. */
	hardened: boolean;
	outcome: InternalGitOutcome;
	changes: ReadonlyArray<GitHookChange>;
	/** Changed config keys no command-line value turns off. */
	unneutralized: ReadonlyArray<string>;
	/**
	 * True for the first operation that met this set of changes, the one the
	 * transcript announces; later operations only join the exit summary.
	 */
	announce: boolean;
	message: string;
}

interface InternalGitPolicyDeps {
	/** The workspace the session guard fingerprints. */
	workspace: string;
	guard: Pick<GitHookDriftGuard, "check" | "configDrift" | "executableConfig">;
	autonomy: () => AutonomyLevel;
	/** Directory kept empty for core.hooksPath, under PanCode's own state directory. */
	emptyHooksDir: string;
	onDrift?: (record: InternalGitDriftRecord) => void;
}

/** Repositories outside the workspace that get a guard of their own. */
const OUTSIDE_GUARDS_KEPT = 8;
/** Changes a notice names before it says how many more there are. */
const NOTICE_MAX_CHANGES = 5;

/** Hooks off without the policy's directory: git looks for each hook under a path that cannot hold one. */
const UNREACHABLE_HOOKS_DIR = "/dev/null";

const GPG_DEFAULT_PROGRAMS: Readonly<Record<string, string>> = {
	openpgp: "gpg",
	x509: "gpgsm",
	ssh: "ssh-keygen",
};

function configWord(key: string, value: string): string[] {
	return ["-c", `${key}=${value}`];
}

/**
 * Pure: the `-c` words that make git run nothing for a changed executable
 * config `key`, an empty list when no operation PanCode runs itself reads it,
 * or null when no command-line value turns it off. `-c` splits at the first
 * `=`, so a key whose subsection holds one cannot be named.
 */
function neutralizingConfig(key: string): string[] | null {
	if (key.includes("=")) return null;
	const first = key.indexOf(".");
	const last = key.lastIndexOf(".");
	if (first <= 0) return null;
	const section = key.slice(0, first);
	const name = key.slice(last + 1);
	const sub = first === last ? null : key.slice(first + 1, last);
	switch (section) {
		case "core":
			switch (name) {
				case "fsmonitor":
					return configWord(key, "false");
				case "sshcommand":
					return configWord(key, "ssh");
				case "pager":
					return configWord(key, "cat");
				case "editor":
					// The shell's no-op: git never waits on an editor.
					return configWord(key, ":");
				case "askpass":
				case "alternaterefscommand":
					return configWord(key, "");
				case "hookspath":
					// Hooks are already off.
					return [];
				default:
					return null;
			}
		case "sequence":
			return configWord(key, ":");
		case "filter":
			// An empty driver command is skipped, and a required filter that no longer runs must not fail the operation.
			return sub === null ? null : [...configWord(key, ""), ...configWord(`filter.${sub}.required`, "false")];
		case "merge":
			// A driver that always fails leaves a conflict, which PanCode aborts, rather than a silent merge.
			return configWord(key, "false");
		case "credential":
			// An empty helper resets the helper list.
			return configWord(key, "");
		case "gpg": {
			const program = name === "program" ? (sub === null ? "gpg" : GPG_DEFAULT_PROGRAMS[sub]) : undefined;
			return [
				...(program !== undefined ? configWord(key, program) : []),
				...configWord("commit.gpgSign", "false"),
				...configWord("tag.gpgSign", "false"),
			];
		}
		case "pager":
			return configWord(key, "false");
		case "remote":
			if (name === "uploadpack") return configWord(key, "git-upload-pack");
			if (name === "receivepack") return configWord(key, "git-receive-pack");
			return null;
		case "submodule":
			return configWord(key, "checkout");
		// Read only by commands PanCode never runs itself: aliases, patch output
		// (internal reads carry --no-ext-diff and --no-textconv), interactive
		// add, difftool, mergetool, web--browse, help, gui, send-email and
		// commit trailers.
		case "alias":
		case "diff":
		case "interactive":
		case "difftool":
		case "mergetool":
		case "browser":
		case "man":
		case "guitool":
		case "sendemail":
		case "trailer":
			return [];
		default:
			return null;
	}
}

/** The overrides for the changed config keys, and the keys no command-line value turns off. */
const neutralize = (changes: ReadonlyArray<{ key?: string }>): { overrides: string[]; unneutralized: string[] } => {
	const overrides: string[] = [];
	const unneutralized: string[] = [];
	for (const key of new Set(changes.flatMap((change) => (change.key === undefined ? [] : [change.key])))) {
		const words = neutralizingConfig(key);
		if (words === null) unneutralized.push(key);
		else overrides.push(...words);
	}
	return { overrides, unneutralized };
};

/** A worker has no session baseline, but its inspection still cannot trust repository filters. */
export function standaloneGitRead({ repository }: InternalGitOperation): string[] | null {
	const config = createGitHooksFingerprinter(repository).config(repository);
	const { overrides, unneutralized } = neutralize([...config.values()].filter(repositoryFilter));
	return unneutralized.length === 0 ? overrides : null;
}

/** Impure: `dir`, created and emptied, or null when it cannot be. */
function emptyDirectory(dir: string): string | null {
	try {
		makeDirectorySync(dir, 0o700);
		if (readdirSync(dir).length > 0) {
			rmSync(dir, { recursive: true, force: true });
			makeDirectorySync(dir, 0o700);
		}
		return dir;
	} catch {
		return null;
	}
}

function noticeFor(record: Omit<InternalGitDriftRecord, "message" | "announce">, workspace: string): string {
	const named = record.changes.slice(0, NOTICE_MAX_CHANGES).map((change) => describeGitHookChange(change, workspace));
	const more =
		record.changes.length > NOTICE_MAX_CHANGES ? `; and ${record.changes.length - NOTICE_MAX_CHANGES} more` : "";
	const changed = `${named.join("; ")}${more}`;
	if (record.outcome === "yolo")
		return `[safety] PanCode ran ${record.operation} under yolo with git hooks or config you have not accepted: ${changed}.`;
	if (record.outcome === "skipped" && record.unneutralized.includes(UNLISTED_GIT_CONFIG_KEY))
		return `[safety] PanCode skipped ${record.operation} in ${record.repository} because git cannot list the repository's git config within its time and size bounds. A filter driver or hook could run unseen.`;
	if (record.outcome === "skipped" && record.operation !== INTERNAL_GIT_READS)
		return `[safety] PanCode skipped ${record.operation} in ${record.repository} because it cannot override changed executable git config: ${changed}.`;
	if (record.outcome === "skipped" && record.changes.length === 0)
		return `[safety] PanCode does not run its own status and diff probes in ${record.repository}, because the repository's own config sets a filter driver or git-lfs extension command whose key cannot be overridden from the command line: ${record.unneutralized.join(", ")}. They resume once it is removed or renamed.`;
	if (record.outcome === "skipped")
		return `[safety] PanCode stopped running its own status and diff probes in ${record.repository}, because executable git config changed during this session and cannot be overridden from the command line: ${changed}. They resume once the change is reverted or you approve it on the agent's next git command.`;
	if (record.outcome === "overridden")
		return `[safety] PanCode overrides executable git config that changed during this session for ${record.operation} in ${record.repository}: ${changed}.`;
	return `[safety] PanCode ran ${record.operation} with hooks off and git config you have not accepted overridden: ${changed}. Review them; the agent's next git command that could run them outside the sandbox asks you first.`;
}

/** Impure: the policy, holding the session guard and the guards it makes for outside repositories. */
export function createInternalGitPolicy(deps: InternalGitPolicyDeps): InternalGitPolicy {
	const workspace = realOrResolved(deps.workspace);
	const told = new Set<string>();
	const announced = new Set<string>();

	/** Guards for the repositories the session guard does not cover, each baselined the first time PanCode runs git there. */
	const outsideGuards = (make: (repository: string) => GitHookDriftGuard) => {
		const kept = new Map<string, GitHookDriftGuard>();
		return (repository: string): GitHookDriftGuard | null => {
			const real = realOrResolved(repository);
			// The session guard covers the repository holding the workspace and every one nested in it.
			if (isSameOrDescendant(real, workspace) || isSameOrDescendant(workspace, real)) return null;
			const guard = kept.get(real) ?? make(real);
			if (!kept.has(real) && kept.size >= OUTSIDE_GUARDS_KEPT) kept.delete([...kept.keys()][0] ?? "");
			kept.set(real, guard);
			return guard;
		};
	};
	const outsideGuard = outsideGuards((repository) => {
		const fingerprinter = createGitHooksFingerprinter(repository);
		return createGitHookDriftGuard({ workspace: repository, fingerprint: () => fingerprinter.fingerprint() });
	});
	/** For reads: config only, without a fingerprint walk. */
	const outsideConfigGuard = outsideGuards((repository) => {
		const { config } = createGitHooksFingerprinter(repository);
		const fingerprint = () => ({
			files: config(repository),
			nestedBare: new Set<string>(),
			repositories: new Set<string>(),
		});
		return createGitHookDriftGuard({ workspace: repository, fingerprint, config });
	});

	const unlistedConfig = (repository: string): boolean => {
		try {
			const guard = outsideConfigGuard(repository) ?? deps.guard;
			return guard.executableConfig(repository).some((entry) => entry.key === UNLISTED_GIT_CONFIG_KEY);
		} catch {
			return true;
		}
	};

	const hooksOff = (): string[] =>
		configWord("core.hooksPath", emptyDirectory(deps.emptyHooksDir) ?? UNREACHABLE_HOOKS_DIR);

	const report = (record: Omit<InternalGitDriftRecord, "message" | "announce">): void => {
		// A refusal with no drift is told apart by its repository and keys.
		const subject =
			record.changes.length > 0
				? record.changes.map((change) => `${gitHookEntryId(change)}\0${change.hash}`)
				: [record.repository, ...record.unneutralized];
		const changes = [record.outcome, ...subject].join("\n");
		const key = `${record.operation}\n${changes}`;
		if (told.has(key)) return;
		told.add(key);
		const announce = !announced.has(changes);
		announced.add(changes);
		try {
			deps.onDrift?.({ ...record, announce, message: noticeFor(record, deps.workspace) });
		} catch {
			// A notice sink failure never changes how the operation runs.
		}
	};

	return {
		harden(operation: InternalGitOperation) {
			let yolo = false;
			let reports: GitHookDriftReport[];
			try {
				yolo = deps.autonomy() === "yolo";
				// Yolo asks nothing, so its check neither notifies nor marks the drift reported.
				const runsIn = operation.repository;
				const outsideOwn = outsideGuard(runsIn);
				// Nothing a walk of the workspace left out runs in a repository outside it.
				const own = deps.guard.check({ silent: yolo, runsIn: outsideOwn === null ? runsIn : workspace });
				const theirs = outsideOwn?.check({ silent: true, runsIn }) ?? null;
				reports = [own, theirs].filter((entry): entry is GitHookDriftReport => entry !== null);
			} catch {
				// An incomplete check cannot rule out a configured program.
				return yolo ? [] : null;
			}
			const changes = [
				...new Map(reports.flatMap((entry) => entry.changes).map((change) => [gitHookEntryId(change), change])).values(),
			];
			if (yolo) {
				if (changes.length > 0) report({ ...operation, hardened: false, outcome: "yolo", changes, unneutralized: [] });
				return [];
			}
			const { overrides, unneutralized } = neutralize(changes);
			// Even a baseline listing failure can conceal a driver, including alongside unrelated drift.
			if (!unneutralized.includes(UNLISTED_GIT_CONFIG_KEY) && unlistedConfig(operation.repository))
				unneutralized.push(UNLISTED_GIT_CONFIG_KEY);
			if (unneutralized.length > 0) {
				report({ ...operation, hardened: true, outcome: "skipped", changes, unneutralized });
				return null;
			}
			if (changes.length === 0) return [];
			report({ ...operation, hardened: true, outcome: "hooks-off", changes, unneutralized });
			return [...hooksOff(), ...overrides];
		},
		read(operation: InternalGitOperation) {
			const yolo = deps.autonomy() === "yolo";
			if (operation.writes && yolo) return [];
			const guard = outsideConfigGuard(operation.repository) ?? deps.guard;
			// A status or diff passes any racily dirty file through its clean filter, so a driver the
			// repository's own config names, there before the session or not, never runs from PanCode's
			// probes, at any autonomy. A checkout PanCode writes still smudges through it, or a git-crypt or
			// git-annex file would land as ciphertext or a pointer.
			const local = guard
				.executableConfig(operation.repository)
				.filter((entry) => (operation.writes === true ? entry.key === UNLISTED_GIT_CONFIG_KEY : repositoryFilter(entry)));
			const filters = neutralize(local);
			const record = {
				repository: operation.repository,
				operation: operation.writes ? operation.operation : INTERNAL_GIT_READS,
				hardened: true,
			};
			if (filters.unneutralized.length > 0) {
				report({ ...record, outcome: "skipped", changes: [], unneutralized: filters.unneutralized });
				return null;
			}
			// Yolo trusts the run otherwise; its drift check is skipped outright, so the footer pays nothing more.
			if (yolo) return filters.overrides;
			const changes = guard.configDrift(operation.repository);
			if (changes.length === 0) return filters.overrides;
			const { overrides, unneutralized } = neutralize([...local, ...changes]);
			if (unneutralized.length > 0) {
				report({ ...record, changes, outcome: "skipped", unneutralized });
				return null;
			}
			report({ ...record, changes, outcome: "overridden", unneutralized: [] });
			return overrides;
		},
	};
}
