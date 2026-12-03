// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { type Dirent, readdirSync, statSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import { braceExpand, Minimatch } from "minimatch";
import { canonicalizePath, canonicalizeRawPath, createPathWalkMemo } from "../../../core/path-canonical.js";
import { ToolNames } from "../../../core/tool-names.js";
import { pancodeCredentialStorePaths } from "../../../lib/secrets/secret-paths.js";
import type { ClassifierCall } from "../action-classifier.js";
import { resolveScratchDeleteOperands } from "../action-classifier.js";
import { extractCommandPathWalks, shellCommandSteps } from "../command-path-walks.js";
import { pinnedPancodeCommand } from "../command-pins.js";
import { SHELL_MOVES } from "../command-readings.js";
import type { DamageControlMatch } from "../damage-control.js";
import { decodedLocaleQuoting } from "../heredoc-scan.js";
import {
	PANCODE_OWNED_VARIABLE,
	pancodeFloorBases,
	pancodeFloorReaches,
	pancodeFloorReading,
	pancodeFloorText,
} from "../pancode-tree-floor.js";
import { bashPathTokenCandidates, pathPolicyTargets } from "../policy-bash-paths.js";
import { matchSourcedRule, NAME_LISTERS, PANCODE_CONFIG_VARIABLE } from "../policy-damage-resort.js";
import { decodedAnsiCCommand, invokesTrustMutation, shellCommandSegments } from "../policy-damage-scans.js";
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
import { invokesSettingsMutation, SETTINGS_AUTHORITY_REASON } from "../settings-authority.js";
import { hasUnparsedShellScript, shellScriptSources } from "../shell-segments.js";
import { mutationCandidates, skillMutationReason } from "../skill-authority.js";
import type { YoloFloorHit } from "../yolo-floor.js";
import {
	MAX_RAW_TEXT_BYTES,
	writeEditTrustGrant,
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
} from "../yolo-floor.js";
import { yoloFloorDeleteHit, yoloFloorWorkspaceGitHit } from "../yolo-floor-delete.js";

/** A write or delete into one of PanCode's own trees, however the command spells or reaches it. */
function pancodeOwnedMutation(
	call: ClassifierCall,
	callCwd: string,
	command: string | null,
	trees: PancodeOwnedTrees,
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
				pancodeOwnedMutation({ tool: ToolNames.Bash, args: { command: body } }, callCwd, body, trees, depth + 1),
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
	const memo = createPathWalkMemo();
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
	};
}

const TRUST_AUTHORITY_FLOOR_HIT: YoloFloorHit = {
	ruleId: YOLO_FLOOR_RULE_IDS.trustAuthority,
	reason: `matched ${YOLO_FLOOR_RULE_IDS.trustAuthority}: workspace trust grants are operator-only; end your turn and tell the operator to run /trust or /mcp trust <id> in this session`,
};

/** Maximum brace-expansion product passed to `Minimatch`; wider patterns widen `{...}` groups (fail-closed, item 224). */
const MAX_GLOB_BRACE_PRODUCT = 64;

/**
 * Compile one `Minimatch` matcher bounded by `minimatch.braceExpand` (`braceExpandMax`), so neither repeated `{a,b}`
 * nor stepped ranges `{a..z..1}` can hang the synchronous gate (item 224). Over the bound, each top-level `{...}`
 * widens to `*`, or cuts at the preceding `/` with `/**` when any widened group holds `/`.
 */
function compileSafeGlob(pattern: string): Minimatch {
	if (
		!pattern.includes("{") ||
		braceExpand(pattern, { braceExpandMax: MAX_GLOB_BRACE_PRODUCT + 1 }).length <= MAX_GLOB_BRACE_PRODUCT
	) {
		return new Minimatch(pattern, { dot: true });
	}
	let out = "";
	for (let i = 0; i < pattern.length; i += 1) {
		if (pattern[i] === "\\" && i + 1 < pattern.length) {
			out += pattern.slice(i, i + 2);
			i += 1;
			continue;
		}
		if (pattern[i] !== "{") {
			out += pattern[i];
			continue;
		}
		let depth = 1;
		let j = i + 1;
		while (j < pattern.length && depth > 0) {
			if (pattern[j] === "\\") j += 2;
			else {
				if (pattern[j] === "{") depth += 1;
				else if (pattern[j] === "}") depth -= 1;
				j += 1;
			}
		}
		if (pattern.slice(i + 1, depth === 0 ? j - 1 : pattern.length).includes("/")) {
			const slash = out.lastIndexOf("/");
			return new Minimatch(slash < 0 ? "**" : `${out.slice(0, slash)}/**`, { dot: true, nobrace: true });
		}
		out += "*";
		i = j - 1;
	}
	return new Minimatch(out, { dot: true, nobrace: true });
}

/**
 * Walk breadth-first up to `maxDepth` levels under `roots`, returning basenames of symlinks whose realpath lands in
 * `files` or `dirs`. Counts only directories and symlinks against the 4096 cap, finishes already-queued dirs without
 * enqueuing more once the cap hits, and defers `node_modules` until the primary queue drains (item 222).
 */
function findCredentialLinkNames(
	roots: Iterable<string>,
	files: ReadonlySet<string>,
	dirs: ReadonlySet<string>,
	memo: ReturnType<typeof createPathWalkMemo>,
	maxDepth: number,
	stopAtFirst = false,
): string[] {
	const names: string[] = [];
	let remaining = 4096;
	const visitedDepth = new Map<string, number>();
	const queue: Array<{ dirPath: string; depth: number }> = [];
	const deferred: Array<{ dirPath: string; depth: number }> = [];
	for (const root of roots) queue.push({ dirPath: root, depth: maxDepth });
	let at = 0;
	while (true) {
		if (at >= queue.length) {
			if (remaining <= 0 || deferred.length === 0) break;
			queue.push(...deferred);
			deferred.length = 0;
		}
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
			if (!entry.isSymbolicLink() && !entry.isDirectory()) continue;
			if (entry.isSymbolicLink()) {
				const real = canonicalizePath(path.join(dirPath, entry.name), memo);
				if (real === null) continue;
				if (files.has(real) || dirs.has(real)) {
					names.push(entry.name);
					if (stopAtFirst) return names;
				} else if (depth > 0 && remaining > 0) {
					remaining -= 1;
					try {
						if (statSync(real).isDirectory()) {
							(entry.name === "node_modules" ? deferred : queue).push({ dirPath: real, depth: depth - 1 });
						}
					} catch {
						// Dangling symlink; cannot be traversed.
					}
				}
			} else if (depth > 0 && remaining > 0) {
				remaining -= 1;
				(entry.name === "node_modules" ? deferred : queue).push({
					dirPath: path.join(dirPath, entry.name),
					depth: depth - 1,
				});
			}
		}
	}
	return names;
}

/** Short-lived monotonic cache for unplaced-cd symlink walks, stamped by config/extensions/plugins dir mtimes (item 224). */
const UNPLACED_LINK_CACHE_TTL_MS = 2_000;
const unplacedLinkCache = new Map<string, { expiresAt: number; stamp: string; names: ReadonlySet<string> }>();

function configDirStamp(dirs: ReadonlySet<string>): string {
	const parts: string[] = [];
	for (const dir of [...dirs].sort()) {
		for (const probe of [dir, path.join(dir, "extensions"), path.join(dir, "plugins")]) {
			try {
				const st = statSync(probe);
				parts.push(`${probe}:${st.mtimeMs}:${st.ctimeMs}`);
			} catch {
				parts.push(`${probe}:0`);
			}
		}
	}
	return parts.join("|");
}

function cachedCredentialLinkNames(
	dirs: ReadonlySet<string>,
	files: ReadonlySet<string>,
	memo: ReturnType<typeof createPathWalkMemo>,
): ReadonlySet<string> {
	const key = [...dirs].sort().join("\0");
	const stamp = configDirStamp(dirs);
	const now = performance.now();
	const cached = unplacedLinkCache.get(key);
	if (cached !== undefined && cached.stamp === stamp && now < cached.expiresAt) return cached.names;
	const names = new Set(findCredentialLinkNames(dirs, files, dirs, memo, 8));
	if (unplacedLinkCache.size >= 16) unplacedLinkCache.clear();
	unplacedLinkCache.set(key, { expiresAt: now + UNPLACED_LINK_CACHE_TTL_MS, stamp, names });
	return names;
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
const SAFE_CONFIG_DIR_READERS: ReadonlySet<string> = new Set([
	"grep",
	"cat",
	"head",
	"tail",
	"wc",
	"stat",
	"echo",
	"printf",
	"true",
	"false",
	":",
]);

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
function matchesCredentialName(pattern: string, names: ReadonlySet<string>): boolean {
	if (names.has(pattern)) return true;
	if (!/[*?[{]/u.test(pattern) || !globHasLiteralStem(pattern)) return false;
	const matcher = compileSafeGlob(pattern);
	for (const name of names) {
		if (matcher.match(name)) return true;
	}
	return false;
}

/** Judge one brace-expanded path candidate after an unresolvable `cd` (item 224). */
function matchesUnplacedSingleToken(
	token: string,
	storeNames: ReadonlySet<string>,
	getLinkNames: () => ReadonlySet<string>,
	dirs: ReadonlySet<string>,
): boolean {
	const clean = token.replace(/^(?:~\+\/|\$\{PWD\}\/|\$PWD\/)/u, "");
	const slash = clean.lastIndexOf("/");
	const rawDirPart = slash < 0 ? "" : clean.slice(0, slash);
	const namePart = slash < 0 ? clean : clean.slice(slash + 1);
	if (namePart === "") return false;
	const dirCanReachConfig = (): boolean => {
		if (rawDirPart === "" || /[*?[{]/u.test(rawDirPart)) return true;
		const dirPart = path.posix.normalize(rawDirPart);
		if (dirPart === "." || /^(?:\.\.?)(?:\/\.\.?)*$/u.test(dirPart)) return true;
		const trimmedDir = dirPart.replace(/^(?:\.\.?\/)+/u, "").replace(/\/+$/u, "");
		if (trimmedDir === "" || trimmedDir === "pancode") return true;
		if (!trimmedDir.includes("/")) return false;
		return [...dirs].some((dir) => dir.replaceAll("\\", "/").endsWith(`/${trimmedDir}`));
	};
	if (!dirCanReachConfig()) return false;
	if (matchesCredentialName(namePart, storeNames)) return true;
	if (/[*?[{]/u.test(namePart) && !globHasLiteralStem(namePart)) return false;
	const linkNames = getLinkNames();
	return linkNames.size > 0 && matchesCredentialName(namePart, linkNames);
}

/**
 * Whether `token` could reach a credential store or symlink from an unplaced `cd` (`bases === null`), using the actual
 * store basenames from `pancodeCredentialStorePaths` rather than an inline regex (item 224). Brace-expands tokens
 * within `MAX_GLOB_BRACE_PRODUCT` (failing closed over the bound) so `{../credentials.yaml,x}` cannot split inside `{}`.
 */
function matchesUnplacedCredentialToken(
	token: string,
	storeNames: ReadonlySet<string>,
	getLinkNames: () => ReadonlySet<string>,
	dirs: ReadonlySet<string>,
): boolean {
	if (!token.includes("{")) return matchesUnplacedSingleToken(token, storeNames, getLinkNames, dirs);
	const expanded = braceExpand(token, { braceExpandMax: MAX_GLOB_BRACE_PRODUCT + 1 });
	if (expanded.length > MAX_GLOB_BRACE_PRODUCT) return true;
	return expanded.some((alt) => matchesUnplacedSingleToken(alt, storeNames, getLinkNames, dirs));
}

/** True when a command cd'd into a config dir itself and runs an interpreter, recursive search, substitution, or dynamic operand. */
function unsafeStepInsideConfigDir(command: string, steps: ReturnType<typeof shellCommandSteps>): boolean {
	if (/\$\(|`|[<>]\(/u.test(command)) return true;
	for (const step of steps) {
		if (SHELL_MOVES.has(step.executable) || NAME_LISTERS.has(step.executable)) continue;
		if (!SAFE_CONFIG_DIR_READERS.has(step.executable)) return true;
		if (step.args.some((arg) => /[$`]/u.test(arg))) return true;
		if (
			step.executable === "grep" &&
			step.args.some(
				(arg) =>
					arg.startsWith("--rec") ||
					arg.startsWith("--deref") ||
					arg.startsWith("--dir") ||
					(/^-[^-]/u.test(arg) && /[rRd]/u.test(arg)),
			)
		) {
			return true;
		}
	}
	return false;
}

/**
 * Reads of PanCode's own credential store are floor at both autonomy levels:
 * no task needs PanCode's provider tokens. Typed
 * reads of the store or its lock, and a shell word naming either one or the
 * config directory that holds them, are refused; a typed listing or search
 * of that directory already drops the store from its results.
 */
function credentialReadHit(call: ClassifierCall, callCwd: string, command: string | null): YoloFloorHit | null {
	const stores = pancodeCredentialStorePaths();
	if (stores.length === 0) return null;
	const forms = (entry: string): string[] => {
		const lexical = path.resolve(entry);
		const real = canonicalizePath(lexical);
		return real === null || real === lexical ? [lexical] : [lexical, real];
	};
	const files = new Set(stores.flatMap((store) => [store, `${store}.lock`]).flatMap(forms));
	const dirs = new Set(stores.map((store) => path.dirname(store)).flatMap(forms));
	const storeNames = new Set(stores.flatMap((store) => [path.basename(store), `${path.basename(store)}.lock`]));
	const primaryConfigDir = path.dirname(stores[0] as string);
	const underConfigDir = (dir: string): boolean =>
		[...dirs].some((root) => dir === root || dir.startsWith(`${root}${path.sep}`));
	const hit = (spelled: string): YoloFloorHit => ({
		ruleId: YOLO_FLOOR_RULE_IDS.pancodeCredentials,
		reason: `matched ${YOLO_FLOOR_RULE_IDS.pancodeCredentials}: reads PanCode's own credential store (${spelled}), which no task needs`,
	});
	const memo = createPathWalkMemo();
	const lands = (raw: string, wholeDirectory: boolean, base = callCwd): boolean => {
		const home = homedir();
		let target = replaceConfigDirVar(
			raw
				.replace(/^(?:~(?=\/|$)|\$\{HOME\}|\$HOME(?!\w))/u, home)
				.replace(/^(?:~\+(?=\/|$)|\$\{PWD\}|\$PWD(?=\/|$))/u, base),
			primaryConfigDir,
			true,
		);
		if (/[$`]/u.test(target)) {
			return (
				PANCODE_CONFIG_VARIABLE.test(raw) &&
				([...storeNames].some((name) => raw.includes(name)) || /^\$\{?PANCODE_CONFIG_DIR\}?\/?\*?$/u.test(raw))
			);
		}
		const wildcard = target.search(/[*?[{]/u);
		const hasGlob = wildcard >= 0;
		const nestedGlob = hasGlob && (target.slice(wildcard).includes("/") || target.includes("**"));
		let globSuffix = "";
		if (hasGlob) {
			const slash = target.lastIndexOf("/", wildcard);
			globSuffix = slash < 0 ? target : target.slice(slash + 1);
			target = slash < 0 ? "." : slash === 0 ? "/" : target.slice(0, slash);
		}
		const lexical = path.resolve(base, target);
		const real = canonicalizeRawPath(target, base, memo);
		const resolvedRoots = [lexical, ...(real === null ? [] : [real])];
		if (resolvedRoots.some((landing) => files.has(landing) || (wholeDirectory && dirs.has(landing)))) {
			return true;
		}
		// Match wildcards above or across the store dir (`~/.config/*/credentials.yaml`, `<parent>/conf?g/credentials.yaml`, symlinked parent; item 224).
		if (hasGlob) {
			const storeTargets = [...files, ...(wholeDirectory ? dirs : [])].map((entry) => entry.replaceAll("\\", "/"));
			for (const root of resolvedRoots) {
				const matcher = compileSafeGlob(path.join(root, globSuffix).replaceAll("\\", "/"));
				if (storeTargets.some((candidate) => matcher.match(candidate))) return true;
			}
		}
		if (wholeDirectory) {
			const scanRoot = real ?? lexical;
			const inConfig = underConfigDir(scanRoot);
			if (hasGlob) {
				return findCredentialLinkNames([scanRoot], files, dirs, memo, inConfig && nestedGlob ? 8 : 0, true).length > 0;
			}
			if (inConfig) {
				try {
					if (statSync(scanRoot).isDirectory()) {
						return findCredentialLinkNames([scanRoot], files, dirs, memo, 8, true).length > 0;
					}
				} catch {
					// Missing or unreadable path cannot be traversed.
				}
			}
		}
		return false;
	};
	for (const target of pathPolicyTargets(call, callCwd)) {
		if (target.operation === "read" && lands(target.path, false)) return hit(target.path);
	}
	if (command === null) return null;
	// Naming the directory reads the store unless every step only lists names (with no command/process substitutions).
	const steps = shellCommandSteps(command);
	const listsOnly =
		!/\$\(|`|[<>]\(/u.test(command) && steps.length > 0 && steps.every((step) => NAME_LISTERS.has(step.executable));
	// Resolve path tokens against every cd / env -C landing so `cd <cfg>/plugins && cat ../credentials.yaml` cannot escape (items 65, 224).
	const expandedCommand = /\s/u.test(primaryConfigDir) ? command : replaceConfigDirVar(command, primaryConfigDir, false);
	const bases = commandMoveBases(expandedCommand, callCwd);
	if (
		bases !== null &&
		!listsOnly &&
		bases.some((base) => dirs.has(base)) &&
		unsafeStepInsideConfigDir(command, steps)
	) {
		return hit(primaryConfigDir);
	}
	// Drop `cd`/`pushd`/`env -C` move operands from the token scan once per occurrence (first walk only, never store files).
	const moveTargetCounts = new Map<string, number>();
	for (const event of extractCommandPathWalks(command)[0] ?? []) {
		if (event.kind === "cd" && !lands(event.target, false)) {
			moveTargetCounts.set(event.target, (moveTargetCounts.get(event.target) ?? 0) + 1);
		}
	}
	let resolvedLinkNames: ReadonlySet<string> | null = null;
	const getLinkNames = (): ReadonlySet<string> => {
		resolvedLinkNames ??= cachedCredentialLinkNames(dirs, files, memo);
		return resolvedLinkNames;
	};
	// Each distinct token once: a long heredoc repeats most of its words (x6-7b).
	const judged = new Set<string>();
	for (const token of bashPathTokenCandidates(command)) {
		const moveCount = moveTargetCounts.get(token) ?? 0;
		if (moveCount > 0) {
			moveTargetCounts.set(token, moveCount - 1);
			continue;
		}
		if (judged.has(token)) continue;
		judged.add(token);
		if (bases === null) {
			if (
				lands(token, !listsOnly) ||
				(!listsOnly && matchesUnplacedCredentialToken(token, storeNames, getLinkNames, dirs))
			) {
				return hit(token);
			}
			continue;
		}
		if (bases.some((base) => lands(token, !listsOnly, base))) return hit(token);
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
	const workspaceGitHit = (command: string, callCwd: string): YoloFloorHit | null => {
		const written = yoloFloorWorkspaceGitHit(command, callCwd, cwd);
		if (written !== null) return written;
		const projected = resolveScratchDeleteOperands(command).command;
		return projected === command ? null : yoloFloorWorkspaceGitHit(projected, callCwd, cwd);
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
		trees: PancodeOwnedTrees,
		rawText = false,
		gitOnly = false,
		ownedReadings?: ReadonlyArray<string>,
		homes: SettingsHomeScope | null = null,
	): { match: DamageControlMatch; source: SafetyPolicySource } | null => {
		if (gitOnly) {
			for (const candidate of commands) {
				const git = workspaceGitHit(candidate, callCwd);
				if (git !== null) return floorMatch(git);
			}
			return null;
		}
		const text = matchSourcedRule(texts, floorRules);
		if (text !== null) return text;
		const command = commands[0] ?? "";
		for (const candidate of commands) {
			const executable = yoloFloorExecutableHit(candidate);
			if (executable !== null) return floorMatch(executable);
			const deleted = yoloFloorDeleteHit(candidate, callCwd, cwd);
			if (deleted !== null) return floorMatch(deleted);
			// Relative deletes resolve from the call's directory and every cd landing, whatever separates them (row 261).
			const git = workspaceGitHit(candidate, callCwd);
			if (git !== null) return floorMatch(git);
		}
		if (invokesTrustMutation(command, rawText)) {
			return floorMatch(TRUST_AUTHORITY_FLOOR_HIT);
		}
		if (invokesSettingsMutation(command, homes)) {
			return floorMatch({
				ruleId: YOLO_FLOOR_RULE_IDS.settingsAuthority,
				reason: `matched ${YOLO_FLOOR_RULE_IDS.settingsAuthority}: ${SETTINGS_AUTHORITY_REASON}`,
			});
		}
		// A variable the command pins is judged by what it holds (CLI-H4, M-1).
		for (const owned of ownedReadings ?? pinnedPancodeCommand(command).readings) {
			if (pancodeOwnedMutation({ tool: ToolNames.Bash, args: { command: owned } }, callCwd, owned, trees)) {
				return floorMatch({
					ruleId: YOLO_FLOOR_RULE_IDS.pancodeOwned,
					reason: `matched ${YOLO_FLOOR_RULE_IDS.pancodeOwned}: writes into or deletes PanCode's own config, data, state or trust records, which only the operator changes`,
				});
			}
		}
		return null;
	};
	/** One script line against the floor, from every directory the scan places it in. */
	const floorLine =
		(trees: PancodeOwnedTrees, gitOnly = false) =>
		(raw: string, read: ScriptLine, callCwd: string) => {
			// A here-document body or a comment is data the script carries, not a command.
			if (read.data) return null;
			const texts = read.expanded === raw ? [raw] : [read.expanded, raw];
			for (const base of read.bases ?? [callCwd]) {
				const hit = commandFloorHit(texts, texts, base, trees, false, gitOnly);
				if (hit !== null) return hit;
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
	): DeferredAsk | null => {
		const command = originalCommand === null ? null : yoloFloorCommandText(originalCommand);
		const trees = ownedTrees;
		const pins = command === null || gitOnly ? null : pinnedPancodeCommand(command);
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
		if (command !== null) {
			const decoded = [decodedAnsiCCommand(command), decodedLocaleQuoting(command)].filter(
				(text): text is string => text !== null,
			);
			const commands = [...new Set([command, ...decoded])];
			// Each decoded spelling gets its own pin reading: a pin read only from the text as written misses what `$'...'` spells.
			const owned =
				pins === null
					? undefined
					: [
							...new Set(commands.flatMap((text) => (text === command ? pins.readings : pinnedPancodeCommand(text).readings))),
						];
			const hit = commandFloorHit(
				[...new Set([...commands, ...shellCommandSegments(command)])],
				commands,
				callCwd,
				trees,
				false,
				gitOnly,
				owned,
				homes,
			);
			if (hit !== null) return held(hit);
			// Trust-authority scans executable heredocs, so recheck originalCommand when yoloFloorCommandText stripped one (item 223).
			if (!gitOnly && originalCommand !== null && originalCommand !== command && invokesTrustMutation(originalCommand)) {
				return held(floorMatch(TRUST_AUTHORITY_FLOOR_HIT));
			}
		} else if (!gitOnly) {
			if (writeEditTrustGrant(call, callCwd)) {
				return held(floorMatch(TRUST_AUTHORITY_FLOOR_HIT));
			}
			if (pancodeOwnedMutation(call, callCwd, null, trees)) {
				return held(
					floorMatch({
						ruleId: YOLO_FLOOR_RULE_IDS.pancodeOwned,
						reason: `matched ${YOLO_FLOOR_RULE_IDS.pancodeOwned}: writes into PanCode's own config, data, state or trust records, which only the operator changes`,
					}),
				);
			}
		}
		const floorCall = command === originalCommand ? call : { ...call, args: { ...call.args, command } };
		const credentials = credentialReadHit(floorCall, callCwd, command);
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
			const read = credentialReadHit({ tool: ToolNames.Bash, args: { command: candidate } }, callCwd, candidate);
			const hit =
				commandFloorHit([candidate], [candidate], callCwd, trees, true, false, pins?.apply(candidate)) ??
				(read === null ? null : floorMatch(read, "read"));
			if (hit !== null) {
				// Moving an operator-only command into a file changes nothing: the script scan refuses it there too (CLI-P31).
				const remedy = YOLO_FLOOR_AUTHORITY_RULE_IDS.has(hit.match.ruleId)
					? YOLO_FLOOR_AUTHORITY_REMEDY
					: "write that text to a file with the write tool and pass the file";
				const reason = `matched ${YOLO_FLOOR_RULE_IDS.rawText}: ${RAW_TEXT_REASON}: "${candidate.slice(0, 200)}" is a floor command even if it is only quoted data (fail-closed); ${remedy}`;
				return held(
					{ match: { ...hit.match, ruleId: YOLO_FLOOR_RULE_IDS.rawText, reason }, source: hit.source },
					[hit.match.reason],
					`a line holding a command substitution is also read as raw text, and that reading holds the floor command ${hit.match.ruleId}`,
				);
			}
		}
		// A script's lines run in turn, so an earlier line could move a home a later launch names: scripts keep the floor.
		const line = floorLine(trees, gitOnly);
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
		if (call.tool === ToolNames.Bash && command !== null && hasUnparsedShellScript(command)) {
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
			pancodeFloorText(command).some((text) => namesPancodeTree(text, trees))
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
