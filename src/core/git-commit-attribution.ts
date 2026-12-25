// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import {
	accessSync,
	chmodSync,
	closeSync,
	existsSync,
	constants as fsConstants,
	lstatSync,
	openSync,
	readFileSync,
	readSync,
	statSync,
} from "node:fs";
import { homedir } from "node:os";
import { delimiter, dirname, join, resolve } from "node:path";
import { AI_AGENT_NAME } from "./agent-environment.js";
import {
	attributeCommitMessage,
	type CommitAttributionEvidence,
	decisionTrailerRefs,
	humanCoAuthorTrailer,
	PANCODE_COMMIT_EMAIL,
	PANCODE_COMMIT_NAME,
	PANCODE_COMMIT_TRAILERS,
	PANCODE_DECISION_TRAILER_KEY,
} from "./commit-attribution.js";
import type { GitCommitAuthorSetting } from "./defaults.js";
import { writeDiagnostic } from "./diagnostics.js";
import { GIT_GLOBAL_VALUE_OPTIONS } from "./internal-git.js";
import { gitExecFileSync } from "./internal-git-run.js";
import { makeDirectorySync } from "./make-directory.js";
import { safeResourceWrite } from "./safe-resource-write.js";
import { installWindowsLauncher, windowsLaunchFile } from "./windows-launcher.js";
import { pancodeStateDir } from "./xdg.js";

/** Effective `attribution.gitCommits` for child-process seams. Internal state, not an operator override. */
export const PANCODE_GIT_COMMITS_ENABLED_ENV = "PANCODE_GIT_COMMITS_ENABLED";
const ASSISTED_ENV = "PANCODE_COMMIT_ASSISTED";
const AUTHORED_ENV = "PANCODE_COMMIT_AUTHORED";
/** Space-separated decision refs the spawn was made under; each becomes one `PanCode-Decision:` trailer. */
const DECISIONS_ENV = "PANCODE_COMMIT_DECISIONS";
/** Effective `integrations.git.commitAuthor` for child-process seams. Internal state, not an operator override. */
const PANCODE_GIT_COMMIT_AUTHOR_ENV = "PANCODE_GIT_COMMIT_AUTHOR";
/** Present iff this environment's GIT_AUTHOR_NAME/EMAIL name PanCode because a PanCode seam set them, not the operator. */
const AUTHOR_MANAGED_ENV = "PANCODE_GIT_AUTHOR_MANAGED";
/** Present iff this environment carries PanCode's command-scope core.hooksPath pair; holds the count below it. */
const CONFIG_BASE_COUNT_ENV = "PANCODE_GIT_CONFIG_BASE_COUNT";
const DEFAULT_HOOKS_EQUIVALENT_ENV = "PANCODE_GIT_DEFAULT_HOOKS_EQUIVALENT";
const MANAGED_HOOK_VERSION = 13;
const DIAGNOSTIC_MAX_CHARS = 300;
const COUNT = /^(?:0|[1-9][0-9]*)$/u;
const reportedDiagnostics = new Set<string>();
/**
 * How long one answer of git is reused for the same cwd and Git environment without a look at what decides it.
 * Seams such as the verify tool's per-file `node --check` spawn in bursts.
 */
const PROBE_CACHE_TTL_MS = 10_000;
/**
 * How long the repository probe stands while its sources do. It costs two `git` processes, and each fork of a large
 * session blocks it for 3 ms. A `git init` or a `core.hooksPath` written during a session moves a source; a value in a
 * file another one includes is seen when this runs out, and the managed hook reads the declared path itself until then.
 */
const PROBE_UNCHANGED_TTL_MS = 300_000;
const PROBE_CACHE_MAX_ENTRIES = 32;

type RepositoryProbe = { commonDirectory: string | null } & (
	| { kind: "outside" }
	| { kind: "custom"; hooksPath: string }
	| { kind: "default"; declaredDefaultHooksPath: string | null }
);

const probeCache: GitLookupCache<RepositoryProbe> = new Map();
const committerCache: GitLookupCache<string | null> = new Map();

const PER_SPAWN_ENV_NAMES = [
	ASSISTED_ENV,
	AUTHORED_ENV,
	DECISIONS_ENV,
	CONFIG_BASE_COUNT_ENV,
	DEFAULT_HOOKS_EQUIVALENT_ENV,
	AUTHOR_MANAGED_ENV,
] as const;

let decisionRefsProvider: (() => ReadonlyArray<string>) | null = null;

/**
 * Register the live decision board's active refs for the session seam. Each
 * PanCode-spawned commit is then stamped with the decisions it was made under,
 * the same way `ASSISTED_ENV` carries assistance. Explicit `evidence.decisions`
 * on a spawn still wins over the provider.
 */
export function setCommitDecisionRefsProvider(provider: (() => ReadonlyArray<string>) | null): void {
	decisionRefsProvider = provider;
}

function providedDecisionRefs(): ReadonlyArray<string> {
	try {
		return decisionRefsProvider?.() ?? [];
	} catch {
		return [];
	}
}

/** Who authors a commit a seam's child process makes. */
type GitCommitAuthor = "pancode" | "human";

/**
 * PanCode as the author of one commit, with the human who still commits it.
 * Only {@link resolvePancodeCommitAuthorship} builds one, so the human is always
 * resolvable when PanCode authors.
 */
export interface PancodeCommitAuthorship {
	env: { GIT_AUTHOR_NAME: string; GIT_AUTHOR_EMAIL: string };
	/** The human committer's `Name <email>`, credited with one `Co-authored-by:` trailer. */
	human: string;
}

interface ManagedCommitAttributionOptions {
	cwd?: string;
	enabled?: boolean;
	evidence?: Readonly<CommitAttributionEvidence>;
	/**
	 * Who authors commits made under this environment. Omitted follows the
	 * process: PanCode while an autonomous process or scope is active and the
	 * setting is `auto`, the human otherwise. PanCode authors only through the
	 * managed hook, which credits the human, so a repository the hook cannot
	 * reach (its own core.hooksPath) keeps the human author with no PanCode
	 * trailer, and the managed git shim (`git`, and `git.cmd` on Windows) keeps
	 * the human author on every command that writes a commit without that hook.
	 */
	author?: GitCommitAuthor;
	/**
	 * A seam that writes the human's trailer into the message itself (a fleet
	 * commit step) passes the authorship it credited, and PanCode authors even
	 * where the managed hook cannot run.
	 */
	authorship?: PancodeCommitAuthorship;
}

interface ManagedCommitAttributionEnvironment {
	env: NodeJS.ProcessEnv;
	/** Bounded, nonfatal reason the managed hook could not be composed. */
	diagnostic: string | null;
}

/** Report a bounded fail-open reason once without changing child command output. */
export function reportCommitAttributionDiagnostic(diagnostic: string | null): void {
	if (diagnostic === null || reportedDiagnostics.has(diagnostic)) return;
	reportedDiagnostics.add(diagnostic);
	writeDiagnostic(`[pancode:attribution] ${diagnostic}\n`);
}

export function setGitCommitAttributionEnabled(enabled: boolean): void {
	process.env[PANCODE_GIT_COMMITS_ENABLED_ENV] = enabled ? "1" : "0";
}

export function gitCommitAttributionEnabled(source: NodeJS.ProcessEnv = process.env): boolean {
	return source[PANCODE_GIT_COMMITS_ENABLED_ENV] !== "0";
}

function setGitCommitAuthorSetting(setting: GitCommitAuthorSetting): void {
	process.env[PANCODE_GIT_COMMIT_AUTHOR_ENV] = setting;
}

export function gitCommitAuthorSetting(source: NodeJS.ProcessEnv = process.env): GitCommitAuthorSetting {
	return source[PANCODE_GIT_COMMIT_AUTHOR_ENV] === "human" ? "human" : "auto";
}

/** Apply `integrations.git` to this process's commit seams. */
export function configureGitCommitAttribution(git: {
	commitAttribution: boolean;
	commitAuthor: GitCommitAuthorSetting;
}): void {
	setGitCommitAttributionEnabled(git.commitAttribution);
	setGitCommitAuthorSetting(git.commitAuthor);
}

let autonomousProcess = false;
let autonomousScopes = 0;

/**
 * Mark this whole process as autonomous: a dispatched worker or a headless
 * `pancode run`. Interactive TUI, GUI and ACP sessions never are, at any
 * autonomy level. Process state, so a child process decides for itself.
 */
export function setAutonomousCommitProcess(autonomous: boolean): void {
	autonomousProcess = autonomous;
}

/**
 * Open an autonomous scope inside an interactive process, such as a scheduled
 * job's machine turn. Main-conversation turns are serial, so the scope covers
 * exactly that turn's tool calls. The returned release is idempotent.
 */
export function enterAutonomousCommitScope(): () => void {
	autonomousScopes += 1;
	let released = false;
	return () => {
		if (released) return;
		released = true;
		autonomousScopes = Math.max(0, autonomousScopes - 1);
	};
}

/**
 * Whether no person is driving the work that runs now: a headless or worker
 * process, or a scheduled job's machine turn. Independent of `commitAuthor`.
 */
function autonomousExecutionActive(): boolean {
	return autonomousProcess || autonomousScopes > 0;
}

/** Who authors commits a seam spawns now: PanCode for autonomous work under `auto`, else the human. */
function autonomousCommitAuthor(source: NodeJS.ProcessEnv = process.env): GitCommitAuthor {
	return autonomousExecutionActive() && gitCommitAuthorSetting(source) === "auto" ? "pancode" : "human";
}

/** Whether `env` names an author the operator or the command chose, which always wins over PanCode. */
function hasChosenAuthor(env: NodeJS.ProcessEnv): boolean {
	return (env.GIT_AUTHOR_NAME ?? "").length > 0 || (env.GIT_AUTHOR_EMAIL ?? "").length > 0;
}

function boundedDiagnostic(message: string): string {
	const folded = message.replace(/\s+/gu, " ").trim();
	return folded.length <= DIAGNOSTIC_MAX_CHARS ? folded : `${folded.slice(0, DIAGNOSTIC_MAX_CHARS - 3)}...`;
}

/**
 * Remove the command-scope config pair a parent PanCode process installed, so a
 * nested seam starts from the operator's own GIT_CONFIG_* entries.
 */
function withoutManagedGitConfig(source: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
	const env = { ...source };
	const baseRaw = env[CONFIG_BASE_COUNT_ENV];
	const currentRaw = env.GIT_CONFIG_COUNT;
	if (baseRaw !== undefined && COUNT.test(baseRaw) && currentRaw !== undefined && COUNT.test(currentRaw)) {
		const base = Number(baseRaw);
		for (let index = base; index < Number(currentRaw); index += 1) {
			Reflect.deleteProperty(env, `GIT_CONFIG_KEY_${index}`);
			Reflect.deleteProperty(env, `GIT_CONFIG_VALUE_${index}`);
		}
		if (base === 0) Reflect.deleteProperty(env, "GIT_CONFIG_COUNT");
		else env.GIT_CONFIG_COUNT = String(base);
	}
	// Only the author a PanCode seam set is PanCode's to remove; one the operator or
	// the model set afterwards is theirs and stays.
	stripManagedShimPath(env);
	if (env[AUTHOR_MANAGED_ENV] === "1") {
		if (env.GIT_AUTHOR_NAME === PANCODE_COMMIT_NAME) Reflect.deleteProperty(env, "GIT_AUTHOR_NAME");
		if (env.GIT_AUTHOR_EMAIL === PANCODE_COMMIT_EMAIL) Reflect.deleteProperty(env, "GIT_AUTHOR_EMAIL");
	}
	for (const name of PER_SPAWN_ENV_NAMES) Reflect.deleteProperty(env, name);
	return env;
}

function gitOutput(cwd: string, env: NodeJS.ProcessEnv, args: ReadonlyArray<string>): string | null {
	try {
		return gitExecFileSync(args, {
			cwd,
			env,
			encoding: "utf8",
			stdio: ["ignore", "pipe", "ignore"],
			timeout: 5_000,
		}).trim();
	} catch {
		return null;
	}
}

/**
 * Every hook name Git resolves through core.hooksPath. Pointing core.hooksPath
 * at the managed directory would otherwise silently disable each repository
 * hook that is not prepare-commit-msg, so each name gets a chaining wrapper.
 */
const MANAGED_HOOK_NAMES = [
	"applypatch-msg",
	"pre-applypatch",
	"post-applypatch",
	"pre-commit",
	"pre-merge-commit",
	"prepare-commit-msg",
	"commit-msg",
	"post-commit",
	"pre-rebase",
	"post-checkout",
	"post-merge",
	"pre-push",
	"pre-receive",
	"update",
	"proc-receive",
	"post-receive",
	"post-update",
	"reference-transaction",
	"push-to-checkout",
	"pre-auto-gc",
	"post-rewrite",
	"sendemail-validate",
	"post-index-change",
] as const;

/**
 * One script serves every hook name. It restores the Git configuration the
 * command would have had without PanCode, chains the repository's own hook of the
 * same name with the original exit status, and, for prepare-commit-msg only,
 * appends the assistance and authorship trailers this spawn was given. When
 * the commit's resolved author is PanCode (an autonomous commit), it instead
 * credits the human committer with one `Co-authored-by:` trailer.
 *
 * Testing, review, and receipt trailers never cross the environment. The fleet
 * seam writes them into the message in process from coordinator-owned facts;
 * an environment channel could be forged by exporting a variable before
 * `git commit`.
 */
const MANAGED_HOOK_SCRIPT = `#!/bin/sh
# PanCode managed Git hook v${MANAGED_HOOK_VERSION}. Selected only through
# command-scope configuration in PanCode child-process environments.

hook_name=$(basename "$0")

# Resolve the current repository's default hooks directory before interpreting
# the environment prepared for the originating repository. A command may have
# moved into a different repository in between; an explicit default path is
# composable only while it still names this same repository's default.
common_dir=$(git rev-parse --git-common-dir 2>/dev/null || true)
common_dir_absolute=$(cd "$common_dir" 2>/dev/null && pwd -P || true)
case "$common_dir_absolute" in
  '') default_hooks_directory=; default_hook= ;;
  *) default_hooks_directory=$common_dir_absolute/hooks; default_hook=$default_hooks_directory/$hook_name ;;
esac

if [ -z "\${${CONFIG_BASE_COUNT_ENV}+set}" ]; then
  if [ -n "$default_hook" ] && [ -x "$default_hook" ] && [ "$default_hook" != "$0" ]; then exec "$default_hook" "$@"; fi
  exit 0
fi
base_count=$${CONFIG_BASE_COUNT_ENV}
case "$base_count" in
  '' | *[!0-9]*)
    printf '%s\\n' '[pancode:attribution] invalid managed hook environment' >&2
    exit 0
    ;;
  0) unset GIT_CONFIG_COUNT ;;
  *)
    GIT_CONFIG_COUNT=$base_count
    export GIT_CONFIG_COUNT
    ;;
esac

lower() { printf '%s' "$1" | tr '[:upper:]' '[:lower:]'; }
# git commit exports the author it resolved, so --author and an amended
# commit's author are seen here; git merge and git revert inherit it from the
# environment. A cherry-pick does not export the picked commit's author, which
# is why the CHERRY_PICK_HEAD state below exits before this is trusted.
author_email=$(lower "$GIT_AUTHOR_EMAIL")
pancode_authored=
if [ "$author_email" = '${PANCODE_COMMIT_EMAIL.toLowerCase()}' ]; then pancode_authored=1; fi
# prepare-commit-msg adds every PanCode trailer. commit-msg runs after the editor
# and only credits the human on a PanCode-authored commit prepare-commit-msg left
# alone: an editor or template commit through a git the shim never saw (an
# absolute /usr/bin/git, git.exe found without PATHEXT, or a git library).
attributing=
case "$hook_name" in
  prepare-commit-msg) attributing=1 ;;
  commit-msg) [ -z "$pancode_authored" ] || attributing=1 ;;
esac

if git config --get core.hooksPath >/dev/null 2>&1 &&
   [ "$${DEFAULT_HOOKS_EQUIVALENT_ENV}" != "$default_hooks_directory" ]; then
	custom_hooks=$(git config --path --get core.hooksPath 2>/dev/null || true)
  case "$custom_hooks" in
    '') ;;
    /*) custom_hook=$custom_hooks/$hook_name ;;
    *) custom_hook=$PWD/$custom_hooks/$hook_name ;;
  esac
  # The operator's hooks own this repository: PanCode adds none of its own
  # trailers. A repository PanCode probed with its own core.hooksPath never gets
  # PanCode as author, but a command that moved into such a repository after the
  # probe still carries PanCode's author, and then the human committer is
  # credited after the operator's hook succeeds so the human is never dropped.
  if [ -z "$attributing" ] || [ -z "$pancode_authored" ]; then
    if [ -n "$custom_hooks" ] && [ -x "$custom_hook" ]; then exec "$custom_hook" "$@"; fi
    exit 0
  fi
  if [ -n "$custom_hooks" ] && [ -x "$custom_hook" ]; then "$custom_hook" "$@" || exit $?; fi
  operator_hooks=1
else
  operator_hooks=
  if [ -z "$attributing" ]; then
    if [ -n "$default_hook" ] && [ -x "$default_hook" ]; then exec "$default_hook" "$@"; fi
    exit 0
  fi
  if [ -n "$default_hook" ] && [ -x "$default_hook" ]; then
    "$default_hook" "$@" || exit $?
  fi
fi

message_file=$1
message_source=$2

# The repository's own hook semantics are settled. Everything below is
# fail-open and applies only to PanCode-spawned commits with attribution enabled.
if [ "$AI_AGENT" != '${AI_AGENT_NAME}' ] || [ "$${PANCODE_GIT_COMMITS_ENABLED_ENV}" != '1' ]; then exit 0; fi
git_path() { git rev-parse --git-path "$1" 2>/dev/null || true; }

trailer_comment_char=
if [ "$hook_name" = commit-msg ]; then
  for marker in CHERRY_PICK_HEAD rebase-apply rebase-merge; do
    marker_path=$(git_path "$marker")
    if [ -n "$marker_path" ] && [ -e "$marker_path" ]; then exit 0; fi
  done
  # Git strips comment lines after this hook, and a message with nothing
  # else aborts the commit; a trailer added to it would commit an abandoned
  # editor. With core.commentChar=auto, git commented with the first of
  # '#;@!$%^&|:' that started no line of the message it prepared, so above
  # any scissors line every earlier candidate on a line is message text and
  # the latest one that starts a line is the comment character. Lines of any other candidate stay
  # content, so a message git would commit is never mistaken for comments.
  comment_char=$(git config --get core.commentChar 2>/dev/null || true)
  case "$comment_char" in
    '') comment_char='#' ;;
    auto)
      # A scissors line (git commit -v) names git's choice outright, and the
      # diff below it must not be scanned: its @@ lines would win.
      comment_char=$(awk '
        BEGIN { candidates = "#;@!$%^&|:" }
        {
          for (i = 1; i <= length(candidates); i++) {
            c = substr(candidates, i, 1)
            if ($0 == c " ------------------------ >8 ------------------------") { print c; done = 1; exit }
          }
          at = index(candidates, substr($0, 1, 1)); if (substr($0, 1, 1) != "" && at > last) last = at
        }
        END { if (!done) print (last ? substr(candidates, last, 1) : "#") }' "$message_file")
      trailer_comment_char=$comment_char
      ;;
  esac
  awk -v c="$comment_char" '
    $0 == c " ------------------------ >8 ------------------------" { exit }
    index($0, c) != 1 && $0 ~ /[^[:space:]]/ { found = 1; exit }
    END { exit found ? 0 : 1 }' "$message_file" || exit 0
fi

# Only a message supplied up front (-m, -F, or a merge) is attributed. --amend,
# -c/-C, squash, and template sources reuse or lack a real message, and an
# editor session starts from an all-comment template where added trailers
# would turn an abandoned editor into a commit whose whole message is trailers.
# PanCode's managed git shim keeps PanCode as author only for invocations that reach
# these sources, so an editor commit stays the human's.
if [ "$hook_name" = prepare-commit-msg ]; then
  case "$message_source" in message|merge) ;; *) exit 0 ;; esac
fi
# A cherry-pick or rebase commits someone else's change under that commit's
# author: no trailer of PanCode's belongs on it.
for marker in CHERRY_PICK_HEAD rebase-apply rebase-merge; do
  marker_path=$(git_path "$marker")
  if [ -n "$marker_path" ] && [ -e "$marker_path" ]; then exit 0; fi
done
# A revert is authored by the current identity, so when that is PanCode the human
# committer must still be credited: on a stopped revert (REVERT_HEAD) and on
# each commit of a revert range, whose sequencer todo starts with "revert".
reverting=
marker_path=$(git_path REVERT_HEAD)
if [ -n "$marker_path" ] && [ -e "$marker_path" ]; then reverting=1; fi
marker_path=$(git_path sequencer)
if [ -n "$marker_path" ] && [ -e "$marker_path" ]; then
  case "$(sed -n '1s/[[:space:]].*//p' "$marker_path/todo" 2>/dev/null)" in
    revert) reverting=1 ;;
    *) exit 0 ;;
  esac
fi
if [ -n "$reverting" ] && [ -z "$pancode_authored" ]; then exit 0; fi

# Case-insensitive presence check on the whole message, so a human-written
# variant of a PanCode trailer is respected rather than duplicated.
has_trailer() {
  awk -v wanted="$(printf '%s' "$1" | tr '[:upper:]' '[:lower:]')" '
    { line=$0; gsub(/[ \\t]+/, " ", line); sub(/ $/, "", line); if (tolower(line) == wanted) found=1 }
    END { exit found ? 0 : 1 }' "$message_file"
}

# git merge -m writes its message without a final newline, and
# interpret-trailers then glues the first trailer under the subject.
if [ -s "$message_file" ] && [ -n "$(tail -c 1 "$message_file")" ]; then
  printf '\\n' >> "$message_file"
fi

# interpret-trailers reads core.commentChar=auto as '#', so commit-msg passes
# the character it resolved to keep the trailer above the comment block.
append_trailer() {
  if has_trailer "$1"; then return 0; fi
  if [ -n "$trailer_comment_char" ]; then
    set -- "$1" -c "core.commentChar=$trailer_comment_char"
  else
    set -- "$1"
  fi
  trailer=$1
  shift
  git "$@" interpret-trailers --in-place --if-exists=addIfDifferent --trailer "$trailer" "$message_file" ||
    printf '%s\\n' '[pancode:attribution] git interpret-trailers failed; commit left as written' >&2
}

if [ -n "$pancode_authored" ]; then
  # PanCode authored this commit: its own Assisted-by and Co-authored-by would be
  # redundant, and the human committer is credited instead. An unconfigured
  # identity is never guessed into a trailer.
  human=$(git -c user.useConfigOnly=true var GIT_COMMITTER_IDENT 2>/dev/null |
    sed 's/ [0-9][0-9]* [-+][0-9][0-9]*$//')
  human_email=$(lower "$(printf '%s' "$human" | sed -n 's/^.*<\\([^<>]*\\)>$/\\1/p')")
  case "$human_email" in
    '' | '${PANCODE_COMMIT_EMAIL.toLowerCase()}') ;;
    *) append_trailer "Co-authored-by: $human" ;;
  esac
  # Under the operator's own hooks, in a revert, or from commit-msg, the
  # credit is all PanCode adds.
  if [ -n "$operator_hooks" ] || [ -n "$reverting" ] || [ "$hook_name" = commit-msg ]; then exit 0; fi
else
  if [ "$${ASSISTED_ENV}" = '1' ] || [ "$${AUTHORED_ENV}" = '1' ]; then
    append_trailer '${PANCODE_COMMIT_TRAILERS.assisted}'
  fi
  if [ "$${AUTHORED_ENV}" = '1' ]; then append_trailer '${PANCODE_COMMIT_TRAILERS.coAuthored}'; fi
fi
# Decision refs are validated again here: only <id>/<key> shapes become
# trailers, so a stray value cannot inject a second line into the message.
for decision_ref in $${DECISIONS_ENV}; do
  case "$decision_ref" in
    *[!A-Za-z0-9:._/-]* | */*/* | /* | */ | *-*-) continue ;;
    */*) append_trailer "${PANCODE_DECISION_TRAILER_KEY}: $decision_ref" ;;
  esac
done
exit 0
`;

/**
 * A `git` found first on PATH wherever a PanCode seam made PanCode the author
 * through the environment. Git applies GIT_AUTHOR_* to every command that
 * writes a commit, but the managed hook can credit the human only where
 * prepare-commit-msg runs with a message given up front: `git commit -m/-F`,
 * `git merge` (also under `git pull`) and `git revert`. Every other
 * invocation (`commit-tree`, `stash`, `notes`, an editor or template
 * `git commit`, an alias) runs with PanCode's author removed, so the human stays
 * author and is never dropped. Cherry-pick, rebase and am keep the original
 * commits' authors either way. An author the operator or the model chose
 * (any other GIT_AUTHOR_* value) passes through untouched.
 */
const MANAGED_GIT_SHIM_SCRIPT = `#!/bin/sh
# PanCode managed git shim v${MANAGED_HOOK_VERSION}. On PATH only in PanCode
# child-process environments where PanCode is the commit author.

shim_directory=\${0%/*}
real_git=
saved_ifs=$IFS
set -f
IFS=:
for directory in $PATH; do
  # Skip this shim under any name (a symlink to it elsewhere on PATH) and
  # every managed shim generation, so two shims never exec each other.
  case "$directory" in '' | "$shim_directory" | */git-hooks/v*-shim) continue ;; esac
  candidate=$directory/git
  [ "$candidate" -ef "$0" ] && continue
  if [ -f "$candidate" ] && [ -x "$candidate" ]; then real_git=$candidate; break; fi
done
IFS=$saved_ifs
set +f
if [ -z "$real_git" ]; then
  printf '%s\\n' 'pancode: git was not found on PATH' >&2
  exit 127
fi

if [ "$${AUTHOR_MANAGED_ENV}" = '1' ] && [ "$GIT_AUTHOR_NAME" = '${PANCODE_COMMIT_NAME}' ] &&
   [ "$GIT_AUTHOR_EMAIL" = '${PANCODE_COMMIT_EMAIL}' ]; then
  subcommand=
  takes_value=
  message=
  unsure=
  for argument do
    if [ -z "$subcommand" ]; then
      if [ -n "$takes_value" ]; then takes_value=; continue; fi
      case "$argument" in
        -C | -c | --git-dir | --work-tree | --namespace | --super-prefix | --config-env | --attr-source) takes_value=1 ;;
        -*) ;;
        *) subcommand=$argument ;;
      esac
      continue
    fi
    [ "$subcommand" = commit ] || break
    # Consume every option value, so a value spelled like -m is never read
    # as a message flag. Anything that may start the editor or a template,
    # or that cannot be parsed for sure, leaves the human author.
    if [ -n "$takes_value" ]; then takes_value=; continue; fi
    case "$argument" in
      --) break ;;
      --message=* | --file=*) message=1 ;;
      --message | --file) message=1; takes_value=1 ;;
      --author | --date | --cleanup | --trailer | --pathspec-from-file) takes_value=1 ;;
      --author=* | --date=* | --cleanup=* | --trailer=* | --pathspec-from-file=* | --untracked-files=* | --gpg-sign=*) ;;
      --template | --template=* | --reuse-message | --reuse-message=* | --reedit-message | --reedit-message=* | \
        --fixup | --fixup=* | --squash | --squash=* | --edit) unsure=1; break ;;
      --all | --quiet | --verbose | --amend | --no-edit | --no-verify | --verify | --allow-empty | \
        --allow-empty-message | --signoff | --no-signoff | --reset-author | --include | --only | \
        --no-post-rewrite | --status | --no-status | --untracked-files | --gpg-sign | --no-gpg-sign | \
        --pathspec-file-nul) ;;
      # Anything else, such as --no-message or an abbreviation git expands,
      # may cancel the message or start the editor.
      --*) unsure=1; break ;;
      -?*)
        cluster=\${argument#-}
        while [ -n "$cluster" ]; do
          rest=\${cluster#?}
          case "\${cluster%"$rest"}" in
            m | F) message=1; [ -n "$rest" ] || takes_value=1; break ;;
            C | c | t | e) unsure=1; break 2 ;;
            S | u) break ;;
            [a-zA-Z0-9]) ;;
            *) unsure=1; break 2 ;;
          esac
          cluster=$rest
        done
        ;;
    esac
  done
  [ -z "$takes_value" ] || unsure=1
  case "$subcommand" in
    merge | pull | revert) ;;
    commit) [ -n "$message" ] && [ -z "$unsure" ] || unset GIT_AUTHOR_NAME GIT_AUTHOR_EMAIL ${AUTHOR_MANAGED_ENV} ;;
    *) unset GIT_AUTHOR_NAME GIT_AUTHOR_EMAIL ${AUTHOR_MANAGED_ENV} ;;
  esac
fi
exec "$real_git" "$@"
`;

/** The Node half of the Windows wrapper, beside the POSIX shim in the same directory. */
const MANAGED_GIT_SHIM_NODE_NAME = "git-shim.cjs";

/**
 * The shim's decision and git lookup in JavaScript, for Windows. cmd.exe,
 * PowerShell, any `shell: true` spawn and a plain CreateProcess of `git` find
 * the native launcher `git.exe` in the shim directory before the real git
 * (`src/core/windows-launcher.ts`); Git Bash runs the POSIX `git` beside it.
 * The launcher passes the caller's command line unchanged to Node, which
 * splits it with the same MSVCRT rules `git.exe` uses and re-quotes it for
 * `git.exe` the same way. Where the launcher is missing, `git.cmd` forwards
 * `%*` instead, which cmd.exe has already expanded `%NAME%` in. The argument
 * rules mirror {@link MANAGED_GIT_SHIM_SCRIPT} exactly.
 * Loaded with `require`, it exports its pure parts for tests.
 */
const MANAGED_GIT_SHIM_NODE_SCRIPT = String.raw`"use strict";
// PanCode managed git shim v${MANAGED_HOOK_VERSION} (Node half of git.exe and git.cmd). On PATH only
// in PanCode child-process environments where PanCode is the commit author.
const childProcess = require("node:child_process");
const fs = require("node:fs");
const nodePath = require("node:path");

const SHIM_DIRECTORY = /[\\/]git-hooks[\\/]v\d+-shim[\\/]?$/i;
const GLOBAL_VALUE_OPTIONS = new Set(${JSON.stringify([...GIT_GLOBAL_VALUE_OPTIONS])});
const COMMIT_VALUE_OPTIONS = new Set(["--author", "--date", "--cleanup", "--trailer", "--pathspec-from-file"]);
const COMMIT_ATTACHED_VALUE = /^--(?:author|date|cleanup|trailer|pathspec-from-file|untracked-files|gpg-sign)=/;
const COMMIT_UNSURE = /^--(?:template|reuse-message|reedit-message|fixup|squash)(?:=|$)|^--edit$/;
const COMMIT_FLAGS = new Set(["--all", "--quiet", "--verbose", "--amend", "--no-edit", "--no-verify", "--verify",
  "--allow-empty", "--allow-empty-message", "--signoff", "--no-signoff", "--reset-author", "--include", "--only",
  "--no-post-rewrite", "--status", "--no-status", "--untracked-files", "--gpg-sign", "--no-gpg-sign",
  "--pathspec-file-nul"]);

/** Whether PanCode stays the author of this git invocation: true only where the managed hook credits the human. */
function keepsPancodeAuthor(args) {
  let subcommand = "";
  let takesValue = false;
  let message = false;
  let unsure = false;
  let index = 0;
  for (; index < args.length && subcommand === ""; index += 1) {
    const argument = args[index];
    if (takesValue) takesValue = false;
    else if (GLOBAL_VALUE_OPTIONS.has(argument)) takesValue = true;
    else if (!argument.startsWith("-")) subcommand = argument;
  }
  if (subcommand === "commit") {
    scan: for (; index < args.length; index += 1) {
      const argument = args[index];
      if (takesValue) {
        takesValue = false;
        continue;
      }
      if (argument === "--") break;
      if (argument.startsWith("--message=") || argument.startsWith("--file=")) message = true;
      else if (argument === "--message" || argument === "--file") {
        message = true;
        takesValue = true;
      } else if (COMMIT_VALUE_OPTIONS.has(argument)) takesValue = true;
      else if (COMMIT_ATTACHED_VALUE.test(argument)) continue;
      else if (COMMIT_UNSURE.test(argument)) {
        unsure = true;
        break;
      } else if (COMMIT_FLAGS.has(argument)) continue;
      else if (argument.startsWith("--")) {
        unsure = true;
        break;
      } else if (argument.length > 1 && argument.startsWith("-")) {
        const cluster = argument.slice(1);
        for (let at = 0; at < cluster.length; at += 1) {
          const flag = cluster[at];
          if (flag === "m" || flag === "F") {
            message = true;
            if (at === cluster.length - 1) takesValue = true;
            break;
          }
          if (flag === "C" || flag === "c" || flag === "t" || flag === "e") {
            unsure = true;
            break scan;
          }
          if (flag === "S" || flag === "u") break;
          if (!/^[a-zA-Z0-9]$/.test(flag)) {
            unsure = true;
            break scan;
          }
        }
      }
    }
  }
  if (takesValue) unsure = true;
  if (subcommand === "merge" || subcommand === "pull" || subcommand === "revert") return true;
  return subcommand === "commit" && message && !unsure;
}

/** The environment key that holds the search path; Windows keeps whatever case it was given. */
function pathKey(env, platform) {
  if (platform !== "win32") return "PATH";
  return Object.keys(env).find((key) => key.toUpperCase() === "PATH") || "Path";
}

/**
 * The git this shim stands in front of: the first one on the search path
 * outside every managed shim directory and other than this file or the
 * launcher beside it (a link to either elsewhere on PATH). On Windows
 * only an executable counts, in PATHEXT order; a batch git could not receive
 * the forwarded arguments intact, so it is passed over.
 */
function findRealGit(host) {
  const windows = host.platform === "win32";
  const paths = windows ? nodePath.win32 : nodePath.posix;
  const fold = (value) => (windows ? paths.resolve(value).toLowerCase() : paths.resolve(value));
  const ownDirectory = fold(paths.dirname(host.shimFile));
  const launcher = paths.join(paths.dirname(host.shimFile), "git.exe");
  const names = windows
    ? (host.env.PATHEXT || ".COM;.EXE;.BAT;.CMD")
        .split(";")
        .map((extension) => extension.trim().toLowerCase())
        .filter((extension) => extension === ".exe" || extension === ".com")
        .map((extension) => "git" + extension)
    : ["git"];
  for (const entry of (host.env[pathKey(host.env, host.platform)] || "").split(windows ? ";" : ":")) {
    const directory = windows ? entry.trim().replace(/^"(.*)"$/, "$1") : entry;
    if (directory === "" || SHIM_DIRECTORY.test(directory) || fold(directory) === ownDirectory) continue;
    for (const name of names) {
      const candidate = paths.join(directory, name);
      if (host.isExecutableFile(candidate) && !host.sameFile(candidate, host.shimFile) && !host.sameFile(candidate, launcher)) {
        return candidate;
      }
    }
  }
  return null;
}

function isExecutableFile(candidate) {
  try {
    if (!fs.statSync(candidate).isFile()) return false;
    if (process.platform !== "win32") fs.accessSync(candidate, fs.constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

function sameFile(left, right) {
  try {
    const fold = (value) => (process.platform === "win32" ? value.toLowerCase() : value);
    return fold(fs.realpathSync.native(left)) === fold(fs.realpathSync.native(right));
  } catch {
    return false;
  }
}

function main() {
  const args = process.argv.slice(2);
  const realGit = findRealGit({ platform: process.platform, env: process.env, shimFile: __filename, isExecutableFile, sameFile });
  if (realGit === null) {
    process.stderr.write("pancode: git was not found on PATH\n");
    process.exit(127);
  }
  const env = { ...process.env };
  if (env.${AUTHOR_MANAGED_ENV} === "1" && env.GIT_AUTHOR_NAME === "${PANCODE_COMMIT_NAME}" &&
      env.GIT_AUTHOR_EMAIL === "${PANCODE_COMMIT_EMAIL}" && !keepsPancodeAuthor(args)) {
    delete env.GIT_AUTHOR_NAME;
    delete env.GIT_AUTHOR_EMAIL;
    delete env.${AUTHOR_MANAGED_ENV};
  }
  // The console delivers Ctrl+C to git as well; git decides, this waits.
  for (const signal of ["SIGINT", "SIGBREAK", "SIGTERM", "SIGHUP"]) process.on(signal, () => {});
  const child = childProcess.spawn(realGit, args, { env, stdio: "inherit", windowsHide: false });
  child.on("error", (error) => {
    process.stderr.write("pancode: " + error.message + "\n");
    process.exit(127);
  });
  child.on("exit", (code, signal) => {
    if (signal !== null) {
      process.removeAllListeners(signal);
      process.kill(process.pid, signal);
    }
    process.exit(code === null ? 1 : code);
  });
}

if (require.main === module) main();
else module.exports = { keepsPancodeAuthor, findRealGit, pathKey };
`;

/**
 * `git.cmd`: the Windows entry when the native launcher is missing. Node and
 * the shim are named by absolute path, so neither `%~dp0` nor a second PATH
 * search is involved; `%` is doubled because cmd.exe expands it even inside
 * quotes. `%*` is the caller's command line after cmd.exe expanded any set
 * `%NAME%` in it, which Node splits as `git.exe` would.
 */
function managedGitCmdScript(nodeExecutable: string, shimScript: string): string {
	const quoted = (value: string) => `"${value.replace(/%/gu, "%%")}"`;
	return [
		"@echo off",
		`rem PanCode managed git wrapper v${MANAGED_HOOK_VERSION}. On PATH only in PanCode`,
		"rem child-process environments where PanCode is the commit author.",
		`${quoted(nodeExecutable)} ${quoted(shimScript)} %*`,
		"exit /b %ERRORLEVEL%",
		"",
	].join("\r\n");
}

/** The environment key holding the search path: `PATH`, or on Windows whichever case the source used. */
export function pathEnvKey(env: NodeJS.ProcessEnv): string {
	if (process.platform !== "win32") return "PATH";
	return Object.keys(env).find((key) => key.toUpperCase() === "PATH") ?? "Path";
}

function installManagedScript(path: string, script: string): void {
	try {
		if (existsSync(path) && readFileSync(path, "utf8") === script) {
			chmodSync(path, 0o755);
			return;
		}
	} catch {
		// Unreadable content is replaced below; the path is PanCode-owned.
	}
	// Managed hooks and shims are deterministic static scripts regenerated whenever
	// missing or stale; atomic rename avoids torn reads without per-file fsyncs.
	safeResourceWrite(path, script, { encoding: "utf8", mode: 0o755, durable: false });
}

/** The stat identity each managed script had when it last read as written, by path. */
const intactScripts = new Map<string, string>();
/** A file changed this recently could change again without its times moving, so it is read each time until it settles. */
const SCRIPT_SETTLED_MS = 1_000;

/** Whether `path` holds exactly `script`. Every command asks for every script, so a file that did not move is not read again. */
function holdsScript(path: string, script: string): boolean {
	const { dev, ino, size, mode, mtimeNs, ctimeNs, ctimeMs } = statSync(path, { bigint: true });
	const identity = [dev, ino, size, mode, mtimeNs, ctimeNs].join(":");
	if (intactScripts.get(path) === identity) return true;
	if (readFileSync(path, "utf8") !== script) return false;
	if (Date.now() - Number(ctimeMs) > SCRIPT_SETTLED_MS) intactScripts.set(path, identity);
	return true;
}

function managedHooksDirectoryIsIntact(directory: string): boolean {
	try {
		for (const name of MANAGED_HOOK_NAMES) {
			const hook = join(directory, name);
			if (!holdsScript(hook, MANAGED_HOOK_SCRIPT)) return false;
			accessSync(hook, fsConstants.X_OK);
		}
		return true;
	} catch {
		return false;
	}
}

/** The installed hooks directory, installed on first use. */
function managedHooksDirectory(): string {
	const directory = join(pancodeStateDir(), "git-hooks", `v${MANAGED_HOOK_VERSION}`);
	// Intact hooks are used as found: an isolated worker sees them read-only, where even a chmod fails.
	if (managedHooksDirectoryIsIntact(directory)) return directory;
	makeDirectorySync(directory, 0o700);
	for (const name of MANAGED_HOOK_NAMES) installManagedScript(join(directory, name), MANAGED_HOOK_SCRIPT);
	return directory;
}

/**
 * Install the managed hooks and git shim ahead of a launch that sees them read-only (an isolated worker), whose own
 * install would fail. Best effort: a failure leaves the in-sandbox attribution to report it.
 */
export function prepareManagedGitAttribution(): string {
	const root = join(pancodeStateDir(), "git-hooks");
	try {
		managedHooksDirectory();
		managedGitShimDirectory();
	} catch {
		// Reported by withManagedGitCommitAttributionEnvironment where the commit runs.
	}
	return root;
}

/** Where the managed git shim lives: a sibling of the hooks directory, so Git never reads it as a hook. */
const MANAGED_SHIM_DIRECTORY_PATTERN = /[\\/]git-hooks[\\/]v\d+-shim[\\/]?$/iu;
/** The header atop the POSIX `git` launcher PanCode writes into every shim directory, of any hook version. */
const MANAGED_SHIM_HEADER = /^#!\/bin\/sh\n# PanCode managed git shim v\d+\. /u;

/**
 * The installed git shim's directory, installed or repaired on use. Every
 * platform gets the same three files: `git` for POSIX shells and Git Bash,
 * and `git.cmd` with its Node half for Windows PATHEXT lookup. Windows also
 * gets the native `git.exe` launcher in front of `git.cmd`; `launcherIssue`
 * says why it is missing, and the shim still works through `git.cmd`.
 */
function managedGitShimDirectory(): { directory: string; launcherIssue: string | null } {
	const directory = join(pancodeStateDir(), "git-hooks", `v${MANAGED_HOOK_VERSION}-shim`);
	const nodeShim = join(directory, MANAGED_GIT_SHIM_NODE_NAME);
	const files: Array<[string, string]> = [
		[join(directory, "git"), MANAGED_GIT_SHIM_SCRIPT],
		[nodeShim, MANAGED_GIT_SHIM_NODE_SCRIPT],
		[join(directory, "git.cmd"), managedGitCmdScript(process.execPath, nodeShim)],
	];
	const withLauncher = () => ({
		directory,
		launcherIssue:
			process.platform === "win32"
				? installWindowsLauncher(directory, "git", windowsLaunchFile(process.execPath, [nodeShim]))
				: null,
	});
	try {
		for (const [path, script] of files) if (!holdsScript(path, script)) throw new Error("stale");
		accessSync(join(directory, "git"), fsConstants.X_OK);
		return withLauncher();
	} catch {
		// Missing or damaged: installed below.
	}
	makeDirectorySync(directory, 0o700);
	for (const [path, script] of files) installManagedScript(path, script);
	return withLauncher();
}

/**
 * Drops every managed shim directory, of this or an earlier hook version, from
 * `env`'s search path under the key it already has (`Path` on Windows), never
 * adding a key. A directory counts by its shape and the header PanCode writes
 * atop its `git`, so an operator's directory of the same name stays; neither
 * check resolves (and so creates) the state directory. A symlink to the shim in
 * another directory is left on PATH: that directory is the operator's and holds
 * other programs, and the shim itself skips any candidate that is the same file,
 * so it never loops.
 */
export function stripManagedShimPath(env: NodeJS.ProcessEnv): void {
	const pathKey = pathEnvKey(env);
	const pathValue = env[pathKey];
	if (pathValue === undefined) return;
	env[pathKey] = pathValue
		.split(delimiter)
		.filter((entry) => !(MANAGED_SHIM_DIRECTORY_PATTERN.test(entry) && holdsManagedShim(entry)))
		.join(delimiter);
}

function holdsManagedShim(directory: string): boolean {
	const launcher = join(directory, "git");
	let fd: number | undefined;
	try {
		// Only a regular file counts: a symlink can point an operator's folder at PanCode's launcher, and a FIFO would block.
		// The open neither follows nor waits on what a swap after the lstat left, and only the header's bytes are read.
		if (!lstatSync(launcher).isFile()) return false;
		fd = openSync(launcher, fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW | fsConstants.O_NONBLOCK);
		const head = Buffer.alloc(64);
		return MANAGED_SHIM_HEADER.test(head.toString("utf8", 0, readSync(fd, head, 0, head.length, 0)));
	} catch {
		// No readable launcher: not a directory PanCode wrote.
		return false;
	} finally {
		if (fd !== undefined) closeSync(fd);
	}
}

/** The environment entries that change what `git` resolves for a cwd. */
function gitEnvironmentFingerprint(env: NodeJS.ProcessEnv): string {
	const parts: string[] = [];
	for (const key of Object.keys(env)) {
		if (key.startsWith("GIT_") || key === "HOME" || key === "XDG_CONFIG_HOME") parts.push(`${key}=${env[key] ?? ""}`);
	}
	return parts.sort().join("\0");
}

type GitLookupCache<T> = Map<string, { at: number; value: T; sources: string | null }>;

/**
 * The identity of what decides the probe's answer: the nearest `.git` at or above `cwd`, and the configuration files git
 * reads there. Null when a file changed since shortly before `since`, as git may have read it before that change.
 */
function probeSources(
	cwd: string,
	env: NodeJS.ProcessEnv,
	commonDirectory: string | null,
	since: number,
): string | null {
	const stat = (path: string) => statSync(path, { bigint: true, throwIfNoEntry: false });
	const home = env.HOME ?? homedir();
	const global = env.GIT_CONFIG_GLOBAL;
	const files = [
		env.GIT_CONFIG_SYSTEM ?? "/etc/gitconfig",
		...(global !== undefined
			? [global]
			: [join(home, ".gitconfig"), join(env.XDG_CONFIG_HOME || join(home, ".config"), "git", "config")]),
		...(commonDirectory !== null ? [join(commonDirectory, "config")] : []),
	];
	try {
		let directory = cwd;
		let repository = stat(join(directory, ".git"));
		while (repository === undefined && dirname(directory) !== directory) {
			directory = dirname(directory);
			repository = stat(join(directory, ".git"));
		}
		const found = files.map(stat);
		if (found.some((file) => file !== undefined && Number(file.ctimeMs) > since - SCRIPT_SETTLED_MS)) return null;
		const identities = found.map((file) => file && [file.dev, file.ino, file.size, file.mtimeNs, file.ctimeNs].join(":"));
		return [directory, repository?.dev, repository?.ino, ...identities].join("\0");
	} catch {
		// A source that cannot be looked at cannot vouch for the answer.
		return null;
	}
}

const gitLookupKey = (cwd: string, env: NodeJS.ProcessEnv): string => `${cwd}\0${gitEnvironmentFingerprint(env)}`;

function keepGitLookup<T>(cache: GitLookupCache<T>, key: string, at: number, value: T, sources: string | null): T {
	if (!cache.has(key) && cache.size >= PROBE_CACHE_MAX_ENTRIES) {
		const oldest = cache.keys().next().value;
		if (oldest !== undefined) cache.delete(oldest);
	}
	cache.delete(key);
	cache.set(key, { at, value, sources });
	return value;
}

/** Whether `cwd` is in a work tree, and where its declared hooks path points. */
function probeRepository(cwd: string, env: NodeJS.ProcessEnv): RepositoryProbe {
	const key = gitLookupKey(cwd, env);
	const at = Date.now();
	const kept = probeCache.get(key);
	const age = at - (kept?.at ?? 0);
	if (kept !== undefined && age >= 0) {
		const still = () => kept.sources === probeSources(cwd, env, kept.value.commonDirectory, kept.at);
		if (age < PROBE_CACHE_TTL_MS || (age < PROBE_UNCHANGED_TTL_MS && kept.sources !== null && still())) return kept.value;
	}
	const [inside, common] =
		gitOutput(cwd, env, ["rev-parse", "--is-inside-work-tree", "--git-common-dir"])?.split(/\r?\n/u) ?? [];
	const commonDirectory = common === undefined ? null : resolve(cwd, common);
	const probe = ((): RepositoryProbe => {
		if (inside !== "true" || commonDirectory === null) return { kind: "outside", commonDirectory };
		const hooksPath = gitOutput(cwd, env, ["config", "--path", "--get", "core.hooksPath"]);
		if (hooksPath === null) return { kind: "default", commonDirectory, declaredDefaultHooksPath: null };
		const defaultHooksPath = join(commonDirectory, "hooks");
		return hooksPath.length > 0 && resolve(cwd, hooksPath) === defaultHooksPath
			? { kind: "default", commonDirectory, declaredDefaultHooksPath: defaultHooksPath }
			: { kind: "custom", commonDirectory, hooksPath };
	})();
	return keepGitLookup(probeCache, key, at, probe, probeSources(cwd, env, commonDirectory, at));
}

function committerIdent(cwd: string, env: NodeJS.ProcessEnv): string | null {
	const key = gitLookupKey(cwd, env);
	const at = Date.now();
	const kept = committerCache.get(key);
	if (kept !== undefined && at - kept.at < PROBE_CACHE_TTL_MS && at >= kept.at) return kept.value;
	// Only an identity the operator configured counts; a guessed user@host is not a person to credit.
	const raw = gitOutput(cwd, env, ["-c", "user.useConfigOnly=true", "var", "GIT_COMMITTER_IDENT"]);
	const human = raw?.replace(/\s+\d+\s+[-+]\d{4}$/u, "") ?? "";
	return keepGitLookup(committerCache, key, at, humanCoAuthorTrailer(human) === null ? null : human, null);
}

/**
 * PanCode as the author of a commit in `cwd`, or null when the human must stay
 * the author: an author is already chosen in the environment, or no
 * configured committer identity resolves (PanCode never drops the human), or
 * the committer is PanCode itself. Does not consult the setting or the process
 * mode; see {@link landCommitAttribution}.
 */
export function resolvePancodeCommitAuthorship(
	cwd: string,
	source: NodeJS.ProcessEnv = process.env,
): PancodeCommitAuthorship | null {
	const env = withoutManagedGitConfig(source);
	if (hasChosenAuthor(env)) return null;
	const human = committerIdent(resolve(cwd), env);
	if (human === null) return null;
	return { env: { GIT_AUTHOR_NAME: PANCODE_COMMIT_NAME, GIT_AUTHOR_EMAIL: PANCODE_COMMIT_EMAIL }, human };
}

/**
 * Authorship and attributed message for an in-process land commit (which
 * bypasses the managed commit-msg hook). Autonomous runs under `auto` author as
 * PanCode with the human co-author; interactive or `human` landings keep the
 * operator as author and carry PanCode's Assisted-by and Co-authored-by
 * trailers when attribution is enabled.
 */
export function landCommitAttribution(
	cwd: string,
	message: string,
	options: { agentId?: string } = {},
): { authorship: PancodeCommitAuthorship | null; message: string } {
	const enabled = gitCommitAttributionEnabled();
	const authorship = enabled && autonomousCommitAuthor() === "pancode" ? resolvePancodeCommitAuthorship(cwd) : null;
	const agent = options.agentId === undefined ? {} : { agentId: options.agentId };
	return {
		authorship,
		message:
			authorship !== null
				? attributeCommitMessage(message, { materiallyAuthored: true, ...agent }, true, {
						pancodeAuthorFor: authorship.human,
					})
				: attributeCommitMessage(message, { materiallyAssisted: true, materiallyAuthored: true, ...agent }, enabled),
	};
}

function applyPancodeAuthor(env: NodeJS.ProcessEnv, authorship: PancodeCommitAuthorship): void {
	if (hasChosenAuthor(env)) return;
	env.GIT_AUTHOR_NAME = authorship.env.GIT_AUTHOR_NAME;
	env.GIT_AUTHOR_EMAIL = authorship.env.GIT_AUTHOR_EMAIL;
	env[AUTHOR_MANAGED_ENV] = "1";
}

/**
 * Build a child environment that selects PanCode's managed hooks directory through
 * command-scope Git configuration. Repository and user configuration are never
 * written. An effective core.hooksPath that is not the repository's default
 * hooks directory is left alone: attribution fails open with a diagnostic, and
 * the commit stays plainly the human's (human author and committer, no PanCode
 * trailer), because PanCode never runs its hook in place of the operator's.
 *
 * The repository probe behind this is cached per cwd and Git environment for
 * `PROBE_CACHE_TTL_MS`, and the managed hooks directory is installed once per
 * process, so a burst of spawns pays the git subprocesses once.
 */
export function withManagedGitCommitAttributionEnvironment(
	source: NodeJS.ProcessEnv,
	options: ManagedCommitAttributionOptions = {},
): ManagedCommitAttributionEnvironment {
	const env = withoutManagedGitConfig(source);
	env.AI_AGENT = AI_AGENT_NAME;
	const enabled = options.enabled ?? gitCommitAttributionEnabled(source);
	env[PANCODE_GIT_COMMITS_ENABLED_ENV] = enabled ? "1" : "0";
	if (!enabled) return { env, diagnostic: null };

	const evidence = options.evidence ?? { materiallyAssisted: true, materiallyAuthored: true };
	env[ASSISTED_ENV] = evidence.materiallyAssisted === true ? "1" : "0";
	env[AUTHORED_ENV] = evidence.materiallyAuthored === true ? "1" : "0";
	const decisions = decisionTrailerRefs(evidence.decisions ?? providedDecisionRefs());
	if (decisions.length > 0) env[DECISIONS_ENV] = decisions.join(" ");
	if (options.authorship !== undefined) applyPancodeAuthor(env, options.authorship);

	const countRaw = env.GIT_CONFIG_COUNT;
	const count = countRaw === undefined ? 0 : COUNT.test(countRaw) ? Number(countRaw) : Number.NaN;
	if (!Number.isSafeInteger(count) || count > 1_024) {
		return { env, diagnostic: boundedDiagnostic("GIT_CONFIG_COUNT is invalid; PanCode commit attribution skipped") };
	}
	const cwd = resolve(options.cwd ?? process.cwd());
	const probe = probeRepository(cwd, env);
	if (probe.kind === "outside") return { env, diagnostic: null };
	if (probe.kind === "custom") {
		return {
			env,
			diagnostic: boundedDiagnostic(`core.hooksPath is set to '${probe.hooksPath}'; PanCode commit attribution skipped`),
		};
	}
	if (probe.declaredDefaultHooksPath !== null) {
		env[DEFAULT_HOOKS_EQUIVALENT_ENV] = probe.declaredDefaultHooksPath;
	}

	try {
		const hooksDirectory = managedHooksDirectory();
		env[CONFIG_BASE_COUNT_ENV] = String(count);
		env.GIT_CONFIG_COUNT = String(count + 1);
		env[`GIT_CONFIG_KEY_${count}`] = "core.hooksPath";
		env[`GIT_CONFIG_VALUE_${count}`] = hooksDirectory;
	} catch (error) {
		const reason = error instanceof Error ? error.message : String(error);
		return {
			env,
			diagnostic: boundedDiagnostic(`managed hooks unavailable; PanCode commit attribution skipped (${reason})`),
		};
	}
	// PanCode authors through the environment only with the managed git shim in
	// front of PATH, which drops that author from every command the hook cannot
	// credit the human on. A git reached without the shim (an absolute path,
	// git.exe spawned without PATHEXT where the native launcher is missing, a
	// git library) still sees PanCode as author; the hook's commit-msg pass
	// credits the human on every commit it runs for, and only hookless
	// plumbing keeps PanCode with no trailer.
	if (options.authorship === undefined && (options.author ?? autonomousCommitAuthor(source)) === "pancode") {
		const authorship = resolvePancodeCommitAuthorship(cwd, env);
		if (authorship !== null) {
			try {
				const { directory: shimDirectory, launcherIssue } = managedGitShimDirectory();
				applyPancodeAuthor(env, authorship);
				const pathKey = pathEnvKey(env);
				const pathValue = env[pathKey];
				env[pathKey] =
					pathValue === undefined || pathValue.length === 0 ? shimDirectory : `${shimDirectory}${delimiter}${pathValue}`;
				if (launcherIssue !== null) {
					return {
						env,
						diagnostic: boundedDiagnostic(
							`native git launcher unavailable; git.cmd expands %NAME% in git arguments (${launcherIssue})`,
						),
					};
				}
			} catch (error) {
				const reason = error instanceof Error ? error.message : String(error);
				return {
					env,
					diagnostic: boundedDiagnostic(`managed git shim unavailable; the human stays commit author (${reason})`),
				};
			}
		}
	}
	return { env, diagnostic: null };
}
