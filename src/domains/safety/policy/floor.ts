// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import type { Dirent } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import { braceExpand, Minimatch } from "minimatch";
import {
	canonicalizePath,
	canonicalizeRawPath,
	createPathWalkMemo,
	type PathWalkMemo,
} from "../../../core/path-canonical.js";
import { ToolNames } from "../../../core/tool-names.js";
import { pancodeCredentialStorePaths } from "../../../lib/secrets/secret-paths.js";
import type { ClassifierCall } from "../action-classifier.js";
import { resolveScratchDeleteOperands } from "../action-classifier.js";
import { extractCommandPathWalks } from "../command-path-walks.js";
import { expandsOnlyParameters, pinnedPancodeCommand } from "../command-pins.js";
import { type CommandStepReading, readCommand } from "../command-reading.js";
import { SHELL_MOVES } from "../command-readings.js";
import { type ReadWord, recursiveReadTargets } from "../credential-recursive-read.js";
import type { DamageControlMatch } from "../damage-control.js";
import { decodedLocaleQuoting } from "../heredoc-scan.js";
import { readdirSync, statSync } from "../judged-files.js";
import {
	PANCODE_OWNED_VARIABLE,
	pancodeFloorBases,
	pancodeFloorReaches,
	pancodeFloorReading,
	pancodeFloorText,
} from "../pancode-tree-floor.js";
import { bashPathTokenCandidates, pathPolicyTargets } from "../policy-bash-paths.js";
import { matchSourcedRule, NAME_LISTERS, PANCODE_CONFIG_VARIABLE } from "../policy-damage-resort.js";
import { decodedAnsiCCommand, shellCommandSegments } from "../policy-damage-scans.js";
import type { DeferredAsk, SafetyPolicySource, SourcedRule } from "../policy-engine.js";
import type { ScriptBudget, ScriptHit } from "../policy-floor-scripts.js";
import {
	commandMayChangeHome,
	commandWrittenPaths,
	LOGIN_PATH_PENDING_REASON,
	LOGIN_PATH_PENDING_RULE_ID,
	newScriptBudget,
	newWrittenPaths,
	RAW_TEXT_REASON,
	recordUnplaced,
	runsUnderShell,
	SCRIPT_UNPLACEABLE_RULE_ID,
	scanCommandScript,
	scanNamedScript,
	scriptPath,
	scriptUnplaceableReason,
} from "../policy-floor-scripts.js";
import type { PancodeOwnedTrees } from "../policy-pancode-trees.js";
import {
	accountHomeExpanded,
	assignedSpellings,
	namesPancodeTree,
	sameCommandWriteTargets,
	writesThroughPancodeVariable,
} from "../policy-pancode-trees.js";
import type { ScriptLine } from "../script-shell.js";
import { commandMoveBases } from "../script-shell.js";
import type { SettingsHomeScope } from "../settings-authority.js";
import { SETTINGS_AUTHORITY_REASON, settingsMutationMatch } from "../settings-authority.js";
import { shellScriptSources } from "../shell-segments.js";
import { mutationCandidates, skillMutationReason } from "../skill-authority.js";
import type { YoloFloorHit } from "../yolo-floor.js";
import {
	MAX_RAW_TEXT_BYTES,
	writeEditTrustGrant,
	YOLO_FLOOR_AUTHORITY_DATA_REMEDY,
	YOLO_FLOOR_AUTHORITY_REMEDY,
	YOLO_FLOOR_AUTHORITY_RULE_IDS,
	YOLO_FLOOR_PACK_RULE_IDS,
	YOLO_FLOOR_REASON_PREFIX,
	YOLO_FLOOR_RULE_IDS,
	YOLO_FLOOR_TEXT_RULES,
	yoloFloorCommandText,
	yoloFloorExecutableHit,
	yoloFloorRawCandidates,
	yoloFloorScriptRuns,
	yoloFloorTrustGrant,
} from "../yolo-floor.js";
import { yoloFloorDeleteHit, yoloFloorWorkspaceGitHit } from "../yolo-floor-delete.js";

/** A write or delete into one of PanCode's own trees, however the command spells or reaches it. */
function pancodeOwnedMutation(
	call: ClassifierCall,
	callCwd: string,
	command: string | null,
	trees: PancodeOwnedTrees,
	memo: PathWalkMemo,
	depth = 0,
): boolean {
	const scanned = pathPolicyTargets(call, callCwd)
		.filter((target) => target.operation !== "read")
		.map((target) => ({ ...target, path: accountHomeExpanded(target.path) }));
	// Row 314: what bash makes of the words, and the writers, deleters and aliases the general scan does not read.
	const reading = command === null ? null : pancodeFloorReading(command);
	if (reading !== null && command !== null) {
		// `xargs rm` removes names from input no scanner places: any such command naming a PanCode tree holds.
		if (reading.fromInput && pancodeFloorText(command).some((text) => namesPancodeTree(text, trees))) return true;
		if (
			depth < 2 &&
			reading.aliases.some((body) =>
				pancodeOwnedMutation({ tool: ToolNames.Bash, args: { command: body } }, callCwd, body, trees, memo, depth + 1),
			)
		)
			return true;
	}
	const written =
		command === null || reading === null
			? scanned
			: [...scanned, ...sameCommandWriteTargets(command, callCwd, trees.roots), ...reading.targets];
	if (written.length === 0) return false;
	// Each target also as the command's own assignments spell it, so a path split over them is judged whole.
	const targets =
		command === null
			? written
			: [
					...written,
					...written.flatMap((target) =>
						assignedSpellings(command, target.path).map((spelling) => ({
							...target,
							path: accountHomeExpanded(spelling),
						})),
					),
				];
	const spelled = targets.some(
		(target) =>
			PANCODE_OWNED_VARIABLE.test(target.path) ||
			trees.spellings.some((spelling) => target.path === spelling || target.path.startsWith(`${spelling}/`)),
	);
	if (spelled || (command !== null && writesThroughPancodeVariable(command, targets, trees))) return true;
	if (skillMutationReason(trees.roots, mutationCandidates(targets, callCwd, command, memo), memo) !== null) return true;
	return (
		command !== null &&
		pancodeFloorReaches(targets, pancodeFloorBases(command, callCwd, trees.roots, memo), trees.roots, memo)
	);
}

function floorMatch(hit: YoloFloorHit, actionClass = "system_modify") {
	return {
		match: { ruleId: hit.ruleId, reason: hit.reason, actionClass, block: true } satisfies DamageControlMatch,
		source: "builtin-classifier" as const,
		...(hit.offset !== undefined ? { offset: hit.offset } : {}),
	};
}

const TRUST_AUTHORITY_FLOOR_HIT: YoloFloorHit = {
	ruleId: YOLO_FLOOR_RULE_IDS.trustAuthority,
	reason: `matched ${YOLO_FLOOR_RULE_IDS.trustAuthority}: workspace trust grants are operator-only; end your turn and tell the operator to run /trust or /mcp trust <id> in this session`,
};

/** Maximum brace-expansion product passed to `Minimatch`; wider patterns widen at the first `{` (fail-closed, item 224). */
const MAX_GLOB_BRACE_PRODUCT = 64;
/** `minimatch` throws `TypeError: pattern is too long` above 65,536 characters; longer patterns fail closed (item 275). */
const MAX_GLOB_PATTERN_LENGTH = 65_536;

function restoreQuotedBraceSentinels(text: string): string {
	return text
		.replaceAll("\ue001", "\r")
		.replaceAll("\ue002", "\n")
		.replaceAll("\ue003", "{")
		.replaceAll("\ue004", "}")
		.replaceAll("\ue005", ",");
}

function expandBracesPreservingNewlines(text: string): string[] {
	if (!/[\r\n\ue003-\ue005]/u.test(text)) return braceExpand(text, { braceExpandMax: MAX_GLOB_BRACE_PRODUCT + 1 });
	const encoded = text.replaceAll("\r", "\ue001").replaceAll("\n", "\ue002");
	return braceExpand(encoded, { braceExpandMax: MAX_GLOB_BRACE_PRODUCT + 1 }).map(restoreQuotedBraceSentinels);
}

// Evidence for the refusal text only. A non-deciding path probe omits it.
interface CredentialMatchEvidence {
	budgetHit: boolean;
}

function noteBudgetHit(evidence?: CredentialMatchEvidence): true {
	if (evidence) evidence.budgetHit = true;
	return true;
}

/** Widened by a budget: record uncertainty only if this matcher actually hits. */
function budgetGlob(pattern: string, evidence?: CredentialMatchEvidence) {
	const matcher = new Minimatch(pattern, { dot: true, nobrace: true });
	return { match: (candidate: string) => matcher.match(candidate) && noteBudgetHit(evidence) };
}

/**
 * Compile one `Minimatch` matcher bounded by `minimatch.braceExpand` (`braceExpandMax`), using `optimizationLevel: 2`
 * so dot segments inside brace groups match (item 224). Over the bound, cuts at the last `/` before the first `{` and
 * appends `/**`, or matches everything when the suffix from that `/` holds a `.` or `..` segment.
 */
function compileSafeGlob(
	pattern: string,
	allowBrace: boolean,
	evidence?: CredentialMatchEvidence,
): { match(candidate: string): boolean } {
	if (pattern.length > MAX_GLOB_PATTERN_LENGTH) {
		return budgetGlob("**", evidence);
	}
	const braceAt = allowBrace ? pattern.indexOf("{") : -1;
	if (braceAt < 0) return new Minimatch(pattern, { dot: true, nobrace: true, optimizationLevel: 2 });
	const expanded = expandBracesPreservingNewlines(pattern);
	if (expanded.length <= MAX_GLOB_BRACE_PRODUCT) {
		if (!/[\r\n\ue003-\ue005]/u.test(pattern)) return new Minimatch(pattern, { dot: true, optimizationLevel: 2 });
		// Minimatch's brace expander skips CR/LF and flattens quoted braces; match each restored arm directly with nobrace.
		const matchers = expanded.map((arm) => compileSafeGlob(arm, false, evidence));
		return { match: (candidate) => matchers.some((matcher) => matcher.match(candidate)) };
	}
	const slash = pattern.lastIndexOf("/", braceAt);
	if (/(?:^|[/{},])\.\.?(?:[/{},]|$)/u.test(pattern.slice(Math.max(0, slash)))) {
		return budgetGlob("**", evidence);
	}
	return budgetGlob(slash < 0 ? "**" : `${pattern.slice(0, slash)}/**`, evidence);
}

/** Encode literal brace syntax in `root` when `allowBrace` is active and compile `${root}/${suffix}` via {@link compileSafeGlob}. */
function compileRootGlob(
	root: string,
	suffix: string,
	allowBrace: boolean,
	evidence?: CredentialMatchEvidence,
): { match(candidate: string): boolean } {
	const clean = root.replaceAll("\\", "/").replace(/\/+$/u, "");
	const encoded = allowBrace
		? clean.replaceAll("{", "\ue003").replaceAll("}", "\ue004").replaceAll(",", "\ue005")
		: clean;
	return compileSafeGlob(`${encoded}/${suffix}`, allowBrace, evidence);
}

/**
 * Walk breadth-first up to `maxDepth` levels under `roots`, returning symlinks (full path and canonical target) whose
 * realpath lands in `files`, `dirs`, or an ancestor of `dirs`. Counts only directories and symlinks against the cap,
 * finishes already-queued dirs without enqueuing more once the cap hits, and skips `node_modules` so large bundled
 * dependency trees stay under the 50 ms bar (items 222, 224, 267, 267f).
 */
function findCredentialLinks(
	roots: Iterable<string>,
	files: ReadonlySet<string>,
	dirs: ReadonlySet<string>,
	memo: ReturnType<typeof createPathWalkMemo>,
	maxDepth: number,
	stopAtFirst = false,
	maxDirs = 4096,
): Array<{ full: string; real: string }> {
	const links: Array<{ full: string; real: string }> = [];
	let remaining = maxDirs;
	const visitedDepth = new Map<string, number>();
	const queue: Array<{ dirPath: string; depth: number }> = [];
	const enqueue = (dirPath: string, depth: number): void => {
		if (depth <= 0 || remaining <= 0) return;
		remaining -= 1;
		queue.push({ dirPath, depth: depth - 1 });
	};
	for (const root of roots) queue.push({ dirPath: root, depth: maxDepth });
	let at = 0;
	while (at < queue.length) {
		const next = queue[at++];
		if (next === undefined) break;
		const { dirPath, depth } = next;
		const canonicalDir = canonicalizePath(dirPath, memo) ?? path.resolve(dirPath);
		const prev = visitedDepth.get(canonicalDir);
		if (prev !== undefined && prev >= depth) continue;
		visitedDepth.set(canonicalDir, depth);
		let entries: Dirent[];
		try {
			entries = readdirSync(dirPath, { withFileTypes: true });
		} catch {
			continue;
		}
		for (const entry of entries) {
			if ((!entry.isSymbolicLink() && !entry.isDirectory()) || entry.name === "node_modules") continue;
			const full = path.join(dirPath, entry.name);
			if (entry.isSymbolicLink()) {
				const real = canonicalizePath(full, memo);
				if (real === null) continue;
				const prefix = real.endsWith(path.sep) ? real : `${real}${path.sep}`;
				const isAncestor = [...dirs].some((dir) => dir.startsWith(prefix));
				if (files.has(real) || dirs.has(real) || isAncestor) {
					links.push({ full, real });
					if (stopAtFirst) return links;
				} else {
					try {
						if (statSync(real).isDirectory()) enqueue(real, depth);
					} catch {
						// Dangling symlink; cannot be traversed.
					}
				}
			} else {
				enqueue(full, depth);
			}
		}
	}
	return links;
}

/** `/proc/<id>/root` resolves to `/`. */
const PROC_ROOT_PREFIX = /^\/proc\/(?:self|thread-self|\$\$|\$\{\$\}|\$BASHPID|\$\{BASHPID\}|\d+)\/root(?=\/|\$|$)/u;

/** Paths under `/proc`, `/dev/fd`, `/dev/stdin`, or `/dev/std*` that alias cwd/root/open descriptors. */
const UNSAFE_CONFIG_CD_PREFIX = /^\/(?:proc|dev\/(?:fd|stdin|std[^/]*))(?:\/|$)/u;

const normalizeProcPath = (raw: string): string =>
	raw.startsWith("/") ? path.posix.normalize(raw) : raw.replace(/\/{2,}/gu, "/").replace(/\/\.(?=\/|$)/gu, "");

/** A leading `~`, `$HOME` or `${HOME}`, which the shell expands to the home directory. */
const HOME_PREFIX = /^(?:~(?=\/|$)|\$\{HOME\}|\$HOME(?!\w))/u;

/** True when a normalized `/proc/` token uses a glob/brace to reach a `cwd` or `root` segment. */
function isDangerousProcGlob(normalized: string): boolean {
	return (
		/^\/proc\/.*[*?[{].*\/(?:cwd|root)(?=\/|\$|$)/u.test(normalized) ||
		/^\/proc\/(?:self|thread-self|\d+)\/(?:task\/[^/]+\/)?[^/]*[*?[{][^/]*\//u.test(normalized)
	);
}

/**
 * True when a step only lists names or symlink targets, or prints its own words (never reads file contents, e.g. rejects
 * `du --files0-from` / `--f` / `--exclude-` / `-X`). A command named by path (`./ls`, `./echo`) is a file that may do
 * anything.
 */
function isSafeListerStep(step: {
	executable: string;
	args: ReadonlyArray<string>;
	commandPath?: string | undefined;
}): boolean {
	if (step.commandPath !== undefined) return false;
	if (step.executable === "du") return !step.args.some((arg) => /^(?:--f|--exclude-|-[^-]*X)/u.test(arg));
	return NAME_LISTERS.has(step.executable) || NON_FILE_READERS.has(step.executable) || step.executable === "readlink";
}

/** Expand `$PANCODE_CONFIG_DIR` / `${PANCODE_CONFIG_DIR}` in a token (anchored) or full command (unanchored). */
function replaceConfigDirVar(text: string, configDir: string, anchored: boolean): string {
	return text.replace(
		anchored
			? /^(?:\$\{PANCODE_CONFIG_DIR\}|\$PANCODE_CONFIG_DIR(?=\/|$))/u
			: /\$\{PANCODE_CONFIG_DIR\}|\$PANCODE_CONFIG_DIR(?=\/|$|\s|["'])/gu,
		configDir,
	);
}

/** Plain non-recursive file readers safe to run from inside a config dir when every operand stays off the store. */
const SAFE_CONFIG_DIR_READERS: ReadonlySet<string> = new Set(["grep", "cat", "head", "tail", "wc", "stat"]);

/** Builtins that print their words or nothing, and read no file or input. */
const NON_FILE_READERS: ReadonlySet<string> = new Set(["echo", "printf", "true", "false", ":"]);

/**
 * True when a glob pattern carries literal stem characters (so `cred*`, `*cred*`, `c*s.yaml`, `credentials.*` match,
 * while bare `*`, `*.yaml`, `*.txt`, and `[a-z]*` do not). After an unresolvable `cd`, bare wildcards keep v097's
 * verdict (residual bare-`*` inside a config dir requires a `cd` landing there, which literal `cd` rules catch; item 224).
 */
function globHasLiteralStem(pattern: string): boolean {
	const stem = pattern.replace(/\.[A-Za-z0-9*?[\]{}]+$/u, (ext) => (/[*?[{]/u.test(ext) ? ext : ""));
	const literal = stem.replace(/\[[^\]]*\]/gu, "").replace(/[*?{}]/gu, "");
	return /[A-Za-z0-9_-]/u.test(literal);
}

/** Whether a filename or shell glob pattern could match any name in `names` (item 224). */
function matchesCredentialName(
	pattern: string,
	names: ReadonlySet<string>,
	evidence: CredentialMatchEvidence,
): boolean {
	if (names.has(pattern)) return true;
	if (!/[*?[]/u.test(pattern) || !globHasLiteralStem(pattern)) return false;
	const matcher = compileSafeGlob(pattern, false, evidence);
	for (const name of names) {
		if (matcher.match(name)) return true;
	}
	return false;
}

/**
 * Whether `token` could reach a credential store or symlink from an unplaced `cd` (`bases === null`), using the actual
 * store basenames from `pancodeCredentialStorePaths` rather than an inline regex (item 224). Brace-expands tokens
 * carrying an unquoted `{` within `MAX_GLOB_BRACE_PRODUCT` (failing closed over the bound) so `{../credentials.yaml,x}`
 * cannot split inside `{}` while quoted JS/code braces never trigger false positives.
 */
function matchesUnplacedCredentialToken(
	token: string,
	storeNames: ReadonlySet<string>,
	getLinkNames: () => ReadonlySet<string>,
	dirs: ReadonlySet<string>,
	allowBrace: boolean,
	evidence: CredentialMatchEvidence,
	braceToken?: string,
): boolean {
	const globRe = allowBrace ? /[*?[{]/u : /[*?[]/u;
	const expandSource = braceToken ?? token;
	if (token.length > MAX_GLOB_PATTERN_LENGTH && globRe.test(expandSource)) return noteBudgetHit(evidence);
	const candidates = allowBrace && expandSource.includes("{") ? expandBracesPreservingNewlines(expandSource) : [token];
	if (candidates.length > MAX_GLOB_BRACE_PRODUCT) return noteBudgetHit(evidence);
	for (const candidate of candidates) {
		const clean = candidate.replace(/^(?:~\+\/|\$\{PWD\}\/|\$PWD\/)/u, "");
		const slash = clean.lastIndexOf("/");
		const rawDirPart = slash < 0 ? "" : clean.slice(0, slash);
		const namePart = slash < 0 ? clean : clean.slice(slash + 1);
		if (namePart === "") continue;
		// Active braces are already expanded above; keep remaining `{` literal so quoted filename braces never re-expand.
		if (rawDirPart !== "" && !/[*?[]/u.test(rawDirPart)) {
			const trimmed = path.posix
				.normalize(rawDirPart)
				.replace(/^(?:\.\.?\/)+/u, "")
				.replace(/\/+$/u, "");
			const reachesConfig =
				trimmed === "" ||
				trimmed === "." ||
				trimmed === ".." ||
				trimmed === "pancode" ||
				(trimmed.includes("/") && [...dirs].some((dir) => dir.replaceAll("\\", "/").endsWith(`/${trimmed}`)));
			if (!reachesConfig) continue;
		}
		if (matchesCredentialName(namePart, storeNames, evidence)) return true;
		if (/[*?[]/u.test(namePart) && !globHasLiteralStem(namePart)) continue;
		const linkNames = getLinkNames();
		if (linkNames.size > 0 && matchesCredentialName(namePart, linkNames, evidence)) return true;
	}
	return false;
}

/**
 * Fail-closed gate once a command's `cd` lands in a config dir: every `cd` target (other than the config dir itself)
 * and every file-reader operand must be a literal absolute path outside the config dir and outside `/proc`, `/dev/fd`,
 * `/dev/stdin`, and `/dev/std*`. Anything else is a hit.
 */
function unsafeStepInsideConfigDir(
	command: string,
	steps: ReadonlyArray<CommandStepReading>,
	isConfigDirTarget: (arg: string) => boolean,
	isSafeOutsideConfigOperand: (arg: string) => boolean,
): boolean {
	if (/</u.test(command) || !expandsOnlyParameters(command)) return true;
	const allowedMoveTarget = (target: string): boolean => isConfigDirTarget(target) || isSafeOutsideConfigOperand(target);
	for (const rawStep of steps) {
		let { executable, args, commandPath } = rawStep;
		// Unwrap `env [-C DIR ...] [NAME=VAL ...] <cmd> <args...>` so the wrapped command is checked too.
		while (executable === "env") {
			let i = 0;
			for (; i < args.length; i += 1) {
				const arg = args[i] ?? "";
				if (arg === "--") {
					i += 1;
					break;
				}
				const chdir =
					arg === "-C" || arg === "--chdir"
						? (args[++i] ?? "")
						: arg.startsWith("--chdir=")
							? arg.slice("--chdir=".length)
							: arg.startsWith("-C") && arg.length > 2
								? arg.slice(2)
								: null;
				if (chdir !== null) {
					if (!allowedMoveTarget(chdir)) return true;
					continue;
				}
				if (arg === "-S" || arg.startsWith("--split-string")) return true;
				if (arg === "-u" || arg === "--unset") {
					i += 1;
					continue;
				}
				if (arg.startsWith("-") || /^[A-Za-z_]\w*=/u.test(arg)) continue;
				break;
			}
			const next = args[i];
			if (next === undefined) {
				executable = "";
				args = [];
				break;
			}
			executable = path.posix.basename(next);
			commandPath = next.includes("/") ? next : undefined;
			args = args.slice(i + 1);
		}
		if (executable === "") continue;
		if (SHELL_MOVES.has(executable)) {
			if (executable === "popd") return true;
			let afterEnd = false;
			for (const arg of args) {
				if (!afterEnd && arg === "--") {
					afterEnd = true;
					continue;
				}
				if (!afterEnd && arg.startsWith("-") && arg !== "-") continue;
				if (!allowedMoveTarget(arg)) return true;
			}
			continue;
		}
		if (isSafeListerStep({ executable, args, commandPath })) continue;
		if (!SAFE_CONFIG_DIR_READERS.has(executable)) return true;
		if (args.some((arg) => /[$`]/u.test(arg))) return true;
		const operands: string[] = [];
		let afterEnd = false;
		let hasExplicitPattern = false;
		for (let i = 0; i < args.length; i += 1) {
			const arg = args[i] ?? "";
			if (!afterEnd && arg === "--") {
				afterEnd = true;
				continue;
			}
			if (!afterEnd && arg.startsWith("-") && arg !== "-") {
				if (executable === "grep") {
					if (
						arg.startsWith("--rec") ||
						arg.startsWith("--deref") ||
						arg.startsWith("--dir") ||
						arg.startsWith("--file") ||
						(/^-[^-]/u.test(arg) && /[rRdf]/u.test(arg))
					) {
						return true;
					}
					if (arg === "-e" || arg === "--regexp" || arg === "-m" || arg === "--max-count") {
						if (arg === "-e" || arg === "--regexp") hasExplicitPattern = true;
						i += 1;
					} else if (arg.startsWith("-e") || arg.startsWith("--regexp=")) {
						hasExplicitPattern = true;
					}
				} else if (executable === "wc" && arg.startsWith("--f")) {
					return true;
				} else if ((executable === "head" || executable === "tail") && (arg === "-n" || arg === "-c")) {
					i += 1;
				}
				continue;
			}
			operands.push(arg);
		}
		const fileOperands = executable === "grep" && !hasExplicitPattern ? operands.slice(1) : operands;
		if (fileOperands.length === 0 || fileOperands.some((operand) => !isSafeOutsideConfigOperand(operand))) return true;
	}
	return false;
}

// A glob carrying only `/` and wildcard characters (no identifying literal segment).
function isBareWildcardGlob(token: string): boolean {
	return /^[/*?]+$/u.test(token) && /[*?]/u.test(token);
}

/** Quote-aware expansion of one word from lexer spans: expands only plain tilde/globs/braces and non-literal vars. */
function expandReadWord(word: ReadWord, base: string, home: string, cfgDir: string) {
	const vars: Record<string, string> = {
		HOME: home,
		PWD: base,
		PANCODE_CONFIG_DIR: cfgDir,
		XDG_CONFIG_HOME: process.env.XDG_CONFIG_HOME || path.join(home, ".config"),
		...(process.env.PANCODE_HOME ? { PANCODE_HOME: process.env.PANCODE_HOME } : {}),
	};
	let out = "";
	let glob = "";
	let hasGlob = false;
	let allowBrace = false;
	let hasDynamic = false;
	let dynamicCfg = false;
	const lit = (s: string) => {
		out += s;
		glob += s.replace(/[*?[\]{},\\]/gu, (c) =>
			c === "{" ? "\ue003" : c === "}" ? "\ue004" : c === "," ? "\ue005" : `\\${c}`,
		);
	};
	for (const [spanIdx, { text, kind }] of word.spans.entries()) {
		if (kind === "literal") {
			lit(text);
			continue;
		}
		let i = 0;
		if (spanIdx === 0 && kind === "plain" && text.startsWith("~")) {
			const head = text.split("/", 1)[0] ?? "";
			const exp = head === "~" ? home : head === "~+" ? base : accountHomeExpanded(head);
			if (exp !== head) {
				lit(exp);
				i = head.length;
			}
		}
		for (; i < text.length; i += 1) {
			const ch = text[i] ?? "";
			if (ch === "$" || ch === "`") {
				const m = ch === "$" ? /^\$(?:\{([A-Za-z_]\w*)\}|([A-Za-z_]\w*))/u.exec(text.slice(i)) : null;
				const v = m ? vars[m[1] ?? m[2] ?? ""] : undefined;
				if (m && v !== undefined) {
					lit(v);
					i += m[0].length - 1;
				} else {
					hasDynamic = true;
					dynamicCfg ||= m !== null && PANCODE_CONFIG_VARIABLE.test(m[0]);
					lit(ch);
				}
			} else if (kind === "plain") {
				if (ch === "{") allowBrace = true;
				else if ("*?[".includes(ch)) hasGlob = true;
				out += ch;
				glob += ch;
			} else lit(ch);
		}
	}
	const norm = normalizeProcPath(out);
	const pr = PROC_ROOT_PREFIX.exec(norm);
	if (pr !== null) {
		out = norm.slice(pr[0].length) || "/";
		glob = glob.replace(PROC_ROOT_PREFIX, "") || "/";
	}
	return { out, glob, hasGlob: hasGlob || allowBrace, allowBrace, hasDynamic, dynamicCfg };
}

/**
 * Reads of PanCode's own credential store are floor at both autonomy levels:
 * no task needs PanCode's provider tokens. Typed
 * reads of the store or its lock, and a shell word naming either one or the
 * config directory that holds them, are refused; a typed listing or search
 * of that directory already drops the store from its results.
 */
function credentialReadHit(
	call: ClassifierCall,
	callCwd: string,
	command: string | null,
	memo: PathWalkMemo,
): YoloFloorHit | null {
	const stores = pancodeCredentialStorePaths();
	if (stores.length === 0) return null;
	const home = homedir();
	const forms = (entry: string): string[] => {
		const lexical = path.resolve(entry);
		const real = canonicalizePath(lexical, memo);
		return real === null || real === lexical ? [lexical] : [lexical, real];
	};
	const files = new Set(stores.flatMap((store) => [store, `${store}.lock`]).flatMap(forms));
	const dirs = new Set(stores.map((store) => path.dirname(store)).flatMap(forms));
	const storeNames = new Set(stores.flatMap((store) => [path.basename(store), `${path.basename(store)}.lock`]));
	const primaryConfigDir = path.dirname(stores[0] as string);
	const underConfigDir = (dir: string): boolean =>
		[...dirs].some((root) => dir === root || dir.startsWith(`${root}${path.sep}`));
	const ancestorDirs = new Set<string>();
	for (const dir of dirs) {
		for (
			let cur = path.dirname(dir), prev = dir;
			cur !== prev && !ancestorDirs.has(cur);
			prev = cur, cur = path.dirname(cur)
		) {
			ancestorDirs.add(cur);
		}
	}
	const linkCache = new Map<string, boolean>();
	const reachesStoreIn = (dir: string, follow: boolean): boolean => {
		if (dirs.has(dir)) return true;
		const inCfg = underConfigDir(dir);
		if (!inCfg && !follow) return false;
		const key = `${inCfg ? "c" : "f"}\0${dir}`;
		let cached = linkCache.get(key);
		if (cached === undefined) {
			cached = findCredentialLinks([dir], files, dirs, memo, inCfg ? 8 : 4, true, inCfg ? 4096 : 512).length > 0;
			linkCache.set(key, cached);
		}
		return cached;
	};
	const evidence: CredentialMatchEvidence = { budgetHit: false };
	const hit = (spelled: string, tokenStart?: number): YoloFloorHit => {
		const at = tokenStart !== undefined && command?.startsWith(spelled, tokenStart) === true ? tokenStart : undefined;
		return {
			ruleId: YOLO_FLOOR_RULE_IDS.pancodeCredentials,
			reason: evidence.budgetHit
				? `matched ${YOLO_FLOOR_RULE_IDS.pancodeCredentials}: command analysis exceeded its budget and could not rule out access to PanCode's credential store. Split the work into smaller steps for independent review.`
				: `matched ${YOLO_FLOOR_RULE_IDS.pancodeCredentials}: reads PanCode's own credential store (${spelled}), which no task needs`,
			...(at !== undefined ? { offset: at } : {}),
		};
	};
	const lands = (
		raw: string,
		wholeDirectory: boolean,
		matchEvidence?: CredentialMatchEvidence,
		base = callCwd,
		allowBrace = true,
		encodedBraces = false,
	): boolean => {
		const normalized = normalizeProcPath(raw);
		const procRoot = PROC_ROOT_PREFIX.exec(normalized);
		const rewritten = procRoot === null ? raw : normalized.slice(procRoot[0].length).replace(/^\/(?=\$)/u, "") || "/";
		let target = replaceConfigDirVar(
			rewritten.replace(HOME_PREFIX, home).replace(/^(?:~\+(?=\/|$)|\$\{PWD\}|\$PWD(?=\/|$))/u, base),
			primaryConfigDir,
			true,
		);
		if (process.platform === "win32") {
			// `//localhost/C$/x` and `//?/C:/x` hold a `$` and a `?` that are no variable and no wildcard.
			target = target
				.replace(/^[\\/]{2}[?.][\\/](?=[a-z]:)/iu, "")
				.replace(/^[\\/]{2}(?:[?.][\\/]UNC[\\/])?[^\\/]+[\\/]([a-z])\$(?=[\\/])/iu, "$1:");
			const named = canonicalizeRawPath(target, base, memo);
			// A path nobody can place is held by its text: its file's name, or a short name that could be it.
			if (named === null && /credential|~\d/iu.test(target)) return true;
			if (named !== null && (files.has(named) || (wholeDirectory && dirs.has(named)))) return true;
		}
		if (/[$`]/u.test(target)) {
			return (
				PANCODE_CONFIG_VARIABLE.test(rewritten) &&
				([...storeNames].some((name) => rewritten.includes(name)) ||
					/^\$\{?(?:PANCODE_CONFIG_DIR|PANCODE_HOME\}?\/config|XDG_CONFIG_HOME\}?\/pancode)\}?\/?\*?$/u.test(rewritten))
			);
		}
		const wildcard = target.search(allowBrace ? /[*?[{]/u : /[*?[]/u);
		const hasGlob = wildcard >= 0;
		const nestedGlob = hasGlob && (target.slice(wildcard).includes("/") || target.includes("**"));
		let globSuffix = "";
		if (hasGlob) {
			const slash = target.lastIndexOf("/", wildcard);
			globSuffix = slash < 0 ? target : target.slice(slash + 1);
			target = slash < 0 ? "." : slash === 0 ? "/" : target.slice(0, slash);
		}
		// Restore quoted brace sentinels only on scanner-encoded tokens so symlinked dirs holding `{` resolve on disk.
		if (encodedBraces) target = restoreQuotedBraceSentinels(target);
		const lexical = path.resolve(base, target);
		const real = canonicalizeRawPath(target, base, memo);
		const resolvedRoots = [lexical, ...(real === null ? [] : [real])];
		if (resolvedRoots.some((landing) => files.has(landing) || (wholeDirectory && dirs.has(landing)))) {
			return true;
		}
		let globMatchers: Array<{ match(candidate: string): boolean }> = [];
		let storeTargets: string[] = [];
		// Match wildcards above or across the store dir without path.join collapsing `{.,x}/..` (item 224).
		if (hasGlob) {
			storeTargets = [...files, ...(wholeDirectory ? dirs : [])].map((entry) => entry.replaceAll("\\", "/"));
			const suffix = globSuffix.replaceAll("\\", "/");
			globMatchers = resolvedRoots.map((root) => compileRootGlob(root, suffix, allowBrace, matchEvidence));
			if (globMatchers.some((matcher) => storeTargets.some((candidate) => matcher.match(candidate)))) return true;
		}
		if (wholeDirectory) {
			const scanRoot = real ?? lexical;
			const inConfig = underConfigDir(scanRoot);
			if (hasGlob) {
				let depth = 0;
				let maxDirs = 4096;
				if (nestedGlob) {
					if (inConfig) depth = 8;
					else if (scanRoot !== path.parse(scanRoot).root) {
						const segments = globSuffix.split("/").filter((segment) => segment.length > 0);
						depth = globSuffix.includes("**") ? 4 : Math.min(4, Math.max(0, segments.length - 1));
						maxDirs = 512;
					}
				}
				const links = findCredentialLinks([scanRoot], files, dirs, memo, depth, false, maxDirs);
				return links.some(({ full, real: targetReal }) => {
					const normalized = full.replaceAll("\\", "/");
					const normalizedReal = targetReal.replaceAll("\\", "/");
					const realPrefix = normalizedReal.endsWith("/") ? normalizedReal : `${normalizedReal}/`;
					const candidates: string[] = [];
					for (const targetPath of storeTargets) {
						if (targetPath === normalizedReal) candidates.push(normalized);
						else if (targetPath.startsWith(realPrefix)) {
							candidates.push(`${normalized}/${targetPath.slice(realPrefix.length)}`);
						}
					}
					return globMatchers.some((matcher) => candidates.some((candidate) => matcher.match(candidate)));
				});
			}
			if (inConfig) {
				try {
					if (statSync(scanRoot).isDirectory()) {
						return findCredentialLinks([scanRoot], files, dirs, memo, 8, true).length > 0;
					}
				} catch {
					// Missing or unreadable path cannot be traversed.
				}
			}
		}
		return false;
	};
	for (const target of pathPolicyTargets(call, callCwd)) {
		if (target.operation === "read" && lands(target.path, false, evidence)) return hit(target.path);
	}
	if (command === null) return null;
	// Naming the directory reads the store unless every step only lists names/links or prints plain words.
	const steps = readCommand(command).steps();
	const listsOnly = steps.length > 0 && steps.every(isSafeListerStep) && expandsOnlyParameters(command);
	// Resolve path tokens against every cd / env -C landing so `cd <cfg>/plugins && cat ../credentials.yaml` cannot escape (items 65, 224).
	const expandedCommand = /\s/u.test(primaryConfigDir) ? command : replaceConfigDirVar(command, primaryConfigDir, false);
	const bases = commandMoveBases(expandedCommand, callCwd);
	const isConfigDirTarget = (raw: string): boolean => {
		const expanded = replaceConfigDirVar(raw.replace(HOME_PREFIX, home), primaryConfigDir, true);
		if (/[$`*?[{]/u.test(expanded)) return false;
		const resolved = path.resolve(callCwd, expanded);
		const real = canonicalizePath(resolved, memo);
		return dirs.has(resolved) || (real !== null && dirs.has(real));
	};
	const expandedWalk = extractCommandPathWalks(expandedCommand)[0] ?? [];
	const walkMoves = expandedWalk.filter((event) => event.kind === "cd");
	// Gate only on an actual cd/pushd/env -C landing in a config dir, never on the session's starting cwd.
	const entersConfigDir =
		walkMoves.length > 0 &&
		(bases !== null
			? bases.slice(1).some((base) => dirs.has(base))
			: walkMoves.some((event) => isConfigDirTarget(event.target)));
	const isSafeOutsideConfigOperand = (raw: string): boolean => {
		if (/[*?[{}$`~]/u.test(raw) || !raw.startsWith("/") || /(?:^|\/)\.\.(?:\/|$)/u.test(raw)) return false;
		const normalized = normalizeProcPath(raw);
		if (!normalized.startsWith("/") || UNSAFE_CONFIG_CD_PREFIX.test(normalized) || underConfigDir(normalized)) {
			return false;
		}
		const real = canonicalizePath(normalized, memo);
		return real === null || (!UNSAFE_CONFIG_CD_PREFIX.test(real) && !underConfigDir(real));
	};
	if (
		!listsOnly &&
		entersConfigDir &&
		unsafeStepInsideConfigDir(command, steps, isConfigDirTarget, isSafeOutsideConfigOperand)
	) {
		return hit(primaryConfigDir);
	}
	// Items 229 + 230: recursive reads whose root contains the credential store (or reaches it through a link) hit the floor.
	if (!listsOnly) {
		const resolveStepDir = (word: ReadWord, base: string, physical: boolean): string[] => {
			const exp = expandReadWord(word, base, home, primaryConfigDir);
			if (exp.hasDynamic || exp.hasGlob) return [];
			const lexical = path.resolve(base, exp.out);
			const real = physical ? canonicalizeRawPath(exp.out, base, memo) : null;
			return real !== null && real !== lexical ? [lexical, real] : [lexical];
		};
		const storeAndAncestors = [...dirs, ...ancestorDirs].map((e) => e.replaceAll("\\", "/"));
		for (const { word, base, followsRootLink, followsInteriorLinks } of recursiveReadTargets(
			command,
			callCwd,
			resolveStepDir,
		)) {
			const exp = expandReadWord(word, base, home, primaryConfigDir);
			if (exp.hasDynamic) {
				if (exp.dynamicCfg) return hit(word.value);
				continue;
			}
			const wildcard = exp.hasGlob ? exp.glob.search(exp.allowBrace ? /(?<!\\)[*?[{]/u : /(?<!\\)[*?[]/u) : -1;
			if (wildcard >= 0) {
				const slash = exp.glob.lastIndexOf("/", wildcard);
				const suffix = slash < 0 ? exp.glob : exp.glob.slice(slash + 1);
				const dirPart = restoreQuotedBraceSentinels(slash < 0 ? "." : slash === 0 ? "/" : exp.glob.slice(0, slash)).replace(
					/\\([*?[\]\\])/gu,
					"$1",
				);
				const lexical = path.resolve(base, dirPart);
				const real = canonicalizeRawPath(dirPart, base, memo);
				const matchers = [lexical, ...(real !== null && real !== lexical ? [real] : [])].map((r) =>
					compileRootGlob(r, suffix, exp.allowBrace, evidence),
				);
				if (matchers.some((m) => storeAndAncestors.some((c) => m.match(c)))) return hit(word.value);
				const scanRoot = real ?? lexical;
				const inCfg = underConfigDir(scanRoot);
				const depth = suffix.includes("/") || suffix.includes("**") || followsInteriorLinks || inCfg ? (inCfg ? 8 : 4) : 0;
				const prefixLen = scanRoot.replaceAll("\\", "/").replace(/\/+$/u, "").length;
				if (
					findCredentialLinks([scanRoot], files, dirs, memo, depth, false, inCfg ? 4096 : 512).some(({ full }) => {
						const norm = full.replaceAll("\\", "/");
						if ((followsRootLink || followsInteriorLinks || inCfg) && matchers.some((m) => m.match(norm))) return true;
						if (!followsInteriorLinks && !inCfg) return false;
						for (let cur = path.posix.dirname(norm); cur.length > prefixLen; cur = path.posix.dirname(cur))
							if (matchers.some((m) => m.match(cur))) return true;
						return false;
					})
				)
					return hit(word.value);
				continue;
			}
			const lexical = path.resolve(base, exp.out);
			const parentReal = followsRootLink || exp.out.endsWith("/") ? null : canonicalizePath(path.dirname(lexical), memo);
			const real =
				followsRootLink || exp.out.endsWith("/")
					? canonicalizeRawPath(exp.out, base, memo)
					: parentReal === null
						? null
						: path.join(parentReal, path.basename(lexical));
			if (
				[lexical, ...(real !== null && real !== lexical ? [real] : [])].some(
					(c) => dirs.has(c) || ancestorDirs.has(c) || reachesStoreIn(c, false),
				) ||
				(followsInteriorLinks && reachesStoreIn(real ?? lexical, true))
			)
				return hit(word.value);
		}
	}
	// Drop `cd`/`pushd`/`env -C` move operands from the token scan once per occurrence (first walk only, never store files).
	const moveTargetCounts = new Map<string, number>();
	for (const event of expandedCommand === command ? expandedWalk : (extractCommandPathWalks(command)[0] ?? [])) {
		if (event.kind === "cd" && !lands(event.target, false)) {
			moveTargetCounts.set(event.target, (moveTargetCounts.get(event.target) ?? 0) + 1);
		}
	}
	let resolvedLinkNames: ReadonlySet<string> | null = null;
	const getLinkNames = (): ReadonlySet<string> => {
		resolvedLinkNames ??= new Set(findCredentialLinks(dirs, files, dirs, memo, 8).map(({ full }) => path.basename(full)));
		return resolvedLinkNames;
	};
	// Each distinct token once: a long heredoc repeats most of its words (x6-7b).
	const judged = new Set<string>();
	for (const { token, unquotedBrace, braceToken, nodeEval, heredocBody, start } of bashPathTokenCandidates(command)) {
		if (heredocBody && isBareWildcardGlob(token)) continue;
		const moveCount =
			!unquotedBrace && !heredocBody && !isBareWildcardGlob(token) ? (moveTargetCounts.get(token) ?? 0) : 0;
		if (moveCount > 0) {
			moveTargetCounts.set(token, moveCount - 1);
			continue;
		}
		// Keep the legacy brace reading when another interpreter can reparse the word, or Node source visibly uses I/O.
		const legacyBraces =
			token.includes("{") &&
			(!nodeEval ||
				/\b(?:process|require|fs|child_process|worker_threads|eval|Function)\b/u.test(token) ||
				[...storeNames].some((name) => token.includes(name)));
		const allowBrace = unquotedBrace || legacyBraces;
		const key = `${token}\0${allowBrace ? "1" : "0"}\0${braceToken ?? ""}\0${legacyBraces ? "1" : "0"}`;
		if (judged.has(key)) continue;
		judged.add(key);
		const normalized = normalizeProcPath(token);
		if (!listsOnly && isDangerousProcGlob(normalized)) return hit(token, start);
		const readings = legacyBraces && braceToken !== undefined ? [braceToken, undefined] : [braceToken];
		for (const encoded of readings) {
			const input = encoded ?? token;
			if (bases === null) {
				if (
					lands(input, !listsOnly, evidence, callCwd, allowBrace, encoded !== undefined) ||
					(!listsOnly &&
						matchesUnplacedCredentialToken(token, storeNames, getLinkNames, dirs, allowBrace, evidence, encoded))
				)
					return hit(token, start);
			} else if (bases.some((base) => lands(input, !listsOnly, evidence, base, allowBrace, encoded !== undefined))) {
				return hit(token, start);
			}
		}
		if (
			bases !== null &&
			/^\/proc\/.*\/root(?=\/|\$)/u.test(normalized) &&
			storeNames.has(path.posix.basename(normalized.replace(/\/+$/u, "")))
		)
			return hit(token, start);
	}
	return null;
}

export function createEngineFloor(
	cwd: string,
	ownedTrees: PancodeOwnedTrees,
	sourcedRules: ReadonlyArray<SourcedRule>,
) {
	// The yolo floor's text rules: the pack rules it keeps by id, then its own.
	const floorRules: SourcedRule[] = [
		...sourcedRules.filter((entry) => YOLO_FLOOR_PACK_RULE_IDS.has(entry.rule.id)),
		...YOLO_FLOOR_TEXT_RULES.map((rule) => ({ rule, source: "damage-control:base" as const })),
	];
	/**
	 * The workspace `.git` floor over a command as written, then over its scratch projection (`$TMPDIR` spelled out),
	 * which only adds placeable paths: a hit in either reading holds (row 261).
	 */
	const workspaceGitHit = (command: string, callCwd: string, memo: PathWalkMemo): YoloFloorHit | null => {
		const written = yoloFloorWorkspaceGitHit(command, callCwd, cwd, memo);
		if (written !== null) return written;
		const projected = resolveScratchDeleteOperands(command).command;
		return projected === command ? null : yoloFloorWorkspaceGitHit(projected, callCwd, cwd, memo);
	};
	/**
	 * The floor a command meets: the text rules over every scan, then mkfs and
	 * wipefs, deletes by target, trust grants and PanCode's trees over the whole
	 * command. The parsers follow its cds, substitutions and `sh -c` scripts
	 * themselves, so a segment read alone would lose a cd and misplace a delete.
	 */
	const commandFloorHit = (
		texts: ReadonlyArray<string>,
		commands: ReadonlyArray<string>,
		callCwd: string,
		memo: PathWalkMemo,
		rawText = false,
		gitOnly = false,
		ownedReadings?: ReadonlyArray<string>,
		homes: SettingsHomeScope | null = null,
	): { match: DamageControlMatch; source: SafetyPolicySource; offset?: number } | null => {
		if (gitOnly) {
			for (const candidate of commands) {
				const git = workspaceGitHit(candidate, callCwd, memo);
				if (git !== null) return floorMatch(git);
			}
			return null;
		}
		const text = matchSourcedRule(texts, floorRules);
		if (text !== null) return text;
		const command = commands[0] ?? "";
		for (const candidate of commands) {
			// Relative deletes resolve from the call's directory and every cd landing, whatever separates them (row 261).
			const hit =
				yoloFloorExecutableHit(candidate) ??
				yoloFloorDeleteHit(candidate, callCwd, cwd, memo) ??
				workspaceGitHit(candidate, callCwd, memo);
			if (hit !== null) return floorMatch(hit);
		}
		if (yoloFloorTrustGrant(command, rawText)) {
			return floorMatch(TRUST_AUTHORITY_FLOOR_HIT);
		}
		const settingsHit = settingsMutationMatch(command, homes);
		if (settingsHit !== null) {
			return floorMatch({
				ruleId: YOLO_FLOOR_RULE_IDS.settingsAuthority,
				reason: `matched ${YOLO_FLOOR_RULE_IDS.settingsAuthority}: ${SETTINGS_AUTHORITY_REASON}`,
				...(settingsHit.offset !== undefined ? { offset: settingsHit.offset } : {}),
			});
		}
		// A variable the command pins is judged by what it holds (CLI-H4, M-1).
		for (const owned of ownedReadings ?? pinnedPancodeCommand(command).readings) {
			if (pancodeOwnedMutation({ tool: ToolNames.Bash, args: { command: owned } }, callCwd, owned, ownedTrees, memo)) {
				return floorMatch({
					ruleId: YOLO_FLOOR_RULE_IDS.pancodeOwned,
					reason: `matched ${YOLO_FLOOR_RULE_IDS.pancodeOwned}: writes into or deletes PanCode's own config, data, state or trust records, which only the operator changes`,
				});
			}
		}
		return null;
	};
	/**
	 * The floor for one call (#407), at yolo and at the operator's default: the
	 * command's own text and targets, reads of PanCode's credential store, then
	 * each shell script the call runs by literal path, read line by line. A
	 * script the scan cannot read through runs. `gitOnly` reads the command and its scripts for the workspace `.git`
	 * rule alone, for a call judged without the operator's scope, and leaves what it cannot read to the caller.
	 */
	const floorBlock = (
		call: ClassifierCall,
		callCwd: string,
		originalCommand: string | null,
		gitOnly = false,
		homes: SettingsHomeScope | null = null,
		memo: PathWalkMemo = createPathWalkMemo(),
	): DeferredAsk | null => {
		const command = originalCommand === null ? null : yoloFloorCommandText(originalCommand);
		// Compute pins even when gitOnly is true (worker yolo) so credentialReadHit below judges pinned scratch homes consistently.
		const pins = command === null ? null : pinnedPancodeCommand(command);
		const held = (
			hit: { match: DamageControlMatch; source: SafetyPolicySource },
			reasons: string[] = [],
			floorBasis?: string,
		) => ({
			ruleId: hit.match.ruleId,
			reasonCode: `${YOLO_FLOOR_REASON_PREFIX}${hit.match.ruleId}`,
			reasons: [
				...reasons,
				hit.match.reason,
				...(YOLO_FLOOR_AUTHORITY_RULE_IDS.has(hit.match.ruleId) ? [YOLO_FLOOR_AUTHORITY_REMEDY] : []),
				"the yolo floor holds at every autonomy level",
			],
			match: hit.match,
			policySource: hit.source,
			...(floorBasis !== undefined ? { floorBasis } : {}),
		});
		let ownedReadings: string[] | undefined;
		if (command !== null) {
			const decoded = [decodedAnsiCCommand(command), decodedLocaleQuoting(command)].filter(
				(text): text is string => text !== null,
			);
			const commands = [...new Set([command, ...decoded])];
			// Each decoded spelling gets its own pin reading: a pin read only from the text as written misses what `$'...'` spells.
			ownedReadings =
				pins === null
					? undefined
					: [
							...new Set(commands.flatMap((text) => (text === command ? pins.readings : pinnedPancodeCommand(text).readings))),
						];
			const hit = commandFloorHit(
				[...new Set([...commands, ...shellCommandSegments(command)])],
				commands,
				callCwd,
				memo,
				false,
				gitOnly,
				ownedReadings,
				homes,
			);
			if (hit !== null) return held(hit);
			// Trust-authority scans executable heredocs, so recheck originalCommand when yoloFloorCommandText stripped one (item 223).
			if (!gitOnly && originalCommand !== null && originalCommand !== command && yoloFloorTrustGrant(originalCommand)) {
				return held(floorMatch(TRUST_AUTHORITY_FLOOR_HIT));
			}
		} else if (!gitOnly) {
			if (writeEditTrustGrant(call, callCwd)) {
				return held(floorMatch(TRUST_AUTHORITY_FLOOR_HIT));
			}
			if (pancodeOwnedMutation(call, callCwd, null, ownedTrees, memo)) {
				return held(
					floorMatch({
						ruleId: YOLO_FLOOR_RULE_IDS.pancodeOwned,
						reason: `matched ${YOLO_FLOOR_RULE_IDS.pancodeOwned}: writes into PanCode's own config, data, state or trust records, which only the operator changes`,
					}),
				);
			}
		}
		const credentialHitFor = (readings: ReadonlyArray<string>, baseCall: ClassifierCall): YoloFloorHit | null => {
			for (const reading of readings) {
				const floorCall =
					reading === originalCommand ? baseCall : { ...baseCall, args: { ...baseCall.args, command: reading } };
				const hit = credentialReadHit(floorCall, callCwd, reading, memo);
				if (hit !== null) {
					return reading === baseCall.args?.command ? hit : { ruleId: hit.ruleId, reason: hit.reason };
				}
			}
			return null;
		};
		const credentials =
			command === null ? credentialReadHit(call, callCwd, null, memo) : credentialHitFor(ownedReadings ?? [command], call);
		if (credentials !== null) return held(floorMatch(credentials, "read"));
		const raw = command === null || gitOnly ? null : yoloFloorRawCandidates(command);
		if (raw?.overflow === true) {
			return held(
				floorMatch({
					ruleId: YOLO_FLOOR_RULE_IDS.rawText,
					reason: `matched ${YOLO_FLOOR_RULE_IDS.rawText}: ${RAW_TEXT_REASON}, and this one is too large to read that way; split it, or write its text to a file with the write tool and pass the file`,
				}),
				[],
				`a line holding a command substitution is also read as raw text, and this one's reading passes the floor's ${MAX_RAW_TEXT_BYTES}-byte raw-text budget`,
			);
		}
		for (const candidate of raw?.candidates ?? []) {
			const candidateReadings = pins?.apply(candidate) ?? [candidate];
			const read = credentialHitFor(candidateReadings, { tool: ToolNames.Bash, args: { command: candidate } });
			const hit =
				commandFloorHit([candidate], [candidate], callCwd, memo, true, false, candidateReadings) ??
				(read === null ? null : floorMatch(read, "read"));
			if (hit !== null) {
				// Moving an operator-only command into a file changes nothing: the script scan refuses it there too (CLI-P31).
				const remedy = YOLO_FLOOR_AUTHORITY_RULE_IDS.has(hit.match.ruleId)
					? YOLO_FLOOR_AUTHORITY_DATA_REMEDY
					: "write that text to a file with the write tool and pass the file";
				const anchor =
					hit.offset !== undefined && hit.offset < candidate.length
						? hit.offset
						: candidate.search(
								hit.match.ruleId === YOLO_FLOOR_RULE_IDS.pancodeCredentials
									? /credentials(?:\.yaml)?/iu
									: /\b(?:trust|config)\b/iu,
							);
				let from = Math.max(0, anchor - 30);
				if (from > 0 && candidate.charCodeAt(from) >= 0xdc00 && candidate.charCodeAt(from) <= 0xdfff) from += 1;
				let to = Math.min(candidate.length, from + 120);
				if (to < candidate.length && candidate.charCodeAt(to - 1) >= 0xd800 && candidate.charCodeAt(to - 1) <= 0xdbff)
					to -= 1;
				const excerpt = `${from > 0 ? "..." : ""}${Buffer.from(candidate.slice(from, to), "utf8").toString("utf8")}${to < candidate.length ? "..." : ""}`;
				const reason = `matched ${YOLO_FLOOR_RULE_IDS.rawText}: ${RAW_TEXT_REASON}: "${excerpt}" is a floor command even if it is only quoted data (fail-closed); ${remedy}`;
				return held(
					{ match: { ...hit.match, ruleId: YOLO_FLOOR_RULE_IDS.rawText, reason }, source: hit.source },
					[hit.match.reason],
					`a line holding a command substitution is also read as raw text, and that reading holds the floor command ${hit.match.ruleId}`,
				);
			}
		}
		// A script's lines run in turn, so an earlier line could move a home a later launch names: scripts keep the floor.
		// One line is read from every directory the scan places it in; a here-document body or a comment is data, not a command.
		const line = (raw: string, read: ScriptLine, lineCwd: string) => {
			if (read.data) return null;
			const texts = read.expanded === raw ? [raw] : [read.expanded, raw];
			for (const base of read.bases ?? [lineCwd]) {
				const hit = commandFloorHit(texts, texts, base, memo, false, gitOnly);
				if (hit !== null) return hit;
			}
			return null;
		};
		const scriptHit = (scan: ScriptHit | null) =>
			scan === null ? null : held(scan, [`script ${scan.file} line ${scan.line}: ${scan.text.slice(0, 200)}`]);
		const budgets: ScriptBudget[] = [];
		const budgetFor = (): ScriptBudget => {
			const budget = newScriptBudget();
			budgets.push(budget);
			return budget;
		};
		if (call.tool === ToolNames.RunScript && runsUnderShell(call.args)) {
			const script = typeof call.args?.script === "string" ? call.args.script.trim() : "";
			const file = script === "" ? null : scriptPath(script, cwd);
			const hit = scriptHit(
				file === null ? null : scanNamedScript(file, line, callCwd, [callCwd], budgetFor(), { zero: file, source: file }),
			);
			if (hit !== null) return hit;
		}
		// A leading `~`, `$HOME` or `${HOME}` is the operator's home only while nothing before it may set HOME (row 215).
		const homeKnown = command === null || !commandMayChangeHome(command);
		const runs = call.tool === ToolNames.Bash && command !== null ? yoloFloorScriptRuns(command, "~") : [];
		if (call.tool === ToolNames.Bash && command !== null && readCommand(command).unparsed) {
			const cwds = commandMoveBases(command, callCwd);
			const written = commandWrittenPaths(command, cwds ?? [callCwd], newWrittenPaths());
			const budget = budgetFor();
			const scripts = shellScriptSources(command, "~");
			// A script piped in, fed as a here-document or here-string, read through `-s` or a startup file, or nested past
			// the parse is never read; the scripts the command names beside it still are (row 215).
			if (scripts.unnamed) recordUnplaced(budget, "a script the command runs without naming it");
			// A file the command sources may set HOME before a shell runs a named script.
			const shellHome = homeKnown && !runs.some((run) => run.sourced);
			for (const script of scripts.sources) {
				const hit = scriptHit(scanCommandScript(script, line, callCwd, cwds, written, budget, false, shellHome));
				if (hit !== null) return hit;
			}
		}
		// `./x.sh` and `source x.sh` run a file as `bash x.sh` does, so the floor reads it the same way (CLI-P31). A file
		// the scan cannot place or read goes to the safety judge (row 215).
		if (command !== null && runs.length > 0) {
			const cwds = commandMoveBases(command, callCwd);
			const written = commandWrittenPaths(command, cwds ?? [callCwd], newWrittenPaths());
			const budget = budgetFor();
			let home = homeKnown;
			for (const run of runs) {
				const source = { path: run.path, program: !run.sourced, sourced: run.sourced, stdin: false };
				const hit = scriptHit(scanCommandScript(source, line, callCwd, cwds, written, budget, !run.sourced, home));
				if (hit !== null) return hit;
				// A sourced file may set HOME for every script after it.
				if (run.sourced) home = false;
			}
		}
		if (gitOnly) return null;
		// No copy the scan could read refuses, but a sourced name was looked up before the bash tool's PATH was known.
		if (budgets.some((budget) => budget.pathPending)) {
			return {
				ruleId: LOGIN_PATH_PENDING_RULE_ID,
				reasonCode: LOGIN_PATH_PENDING_RULE_ID,
				reasons: [LOGIN_PATH_PENDING_REASON],
				policySource: "builtin-classifier",
			};
		}
		// No script the scan read refuses, but one it runs could not be placed or read: the judge decides it (row 215).
		const unplaced = budgets.flatMap((budget) => budget.unplaced);
		// Row 314: a script the floor cannot read, in a command naming one of PanCode's trees, may write there: it holds.
		if (
			unplaced.length > 0 &&
			command !== null &&
			pancodeFloorText(command).some((text) => namesPancodeTree(text, ownedTrees))
		) {
			return held(
				floorMatch({
					ruleId: YOLO_FLOOR_RULE_IDS.pancodeOwned,
					reason: `matched ${YOLO_FLOOR_RULE_IDS.pancodeOwned}: runs a script the floor cannot read in a command naming PanCode's own config, data, state or trust records, which only the operator changes; write the script to a file with the write tool and run that file`,
				}),
				[scriptUnplaceableReason(unplaced)],
			);
		}
		if (unplaced.length > 0) {
			return {
				ruleId: SCRIPT_UNPLACEABLE_RULE_ID,
				reasonCode: SCRIPT_UNPLACEABLE_RULE_ID,
				reasons: [scriptUnplaceableReason(unplaced)],
				policySource: "builtin-classifier",
			};
		}
		return null;
	};
	return { floorBlock };
}
