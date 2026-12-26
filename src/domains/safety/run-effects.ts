// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { tmpdir } from "node:os";
import path from "node:path";
import type { ObservedProof } from "../../core/hoare.js";
import { gitExecFileAsync, gitExecFileSync } from "../../core/internal-git-run.js";
import { judgeByText, resolveOperand } from "../../core/path-canonical.js";
import { isSameOrDescendant } from "../../core/path-containment.js";
import { pancodeProjectRoot, projectLookupDirs } from "../../core/project-root.js";
import { shellJoin } from "../../core/shell-quote.js";
import { ToolNames } from "../../core/tool-names.js";
import { effectiveToolCall, gatewayChainReceipts } from "../../core/tool-surface.js";
import { effectiveScratchRoots } from "../../lib/scratch-roots/scratch-roots.js";
import { isRefusalToolResultError } from "../../tools/result-disposition.js";
import { captureProofSnapshot, readObservedProof } from "../../tools/verify/proof.js";
import { resolveVerifyCall, verifyResolutionArgv } from "../../tools/verify/resolve.js";
import { prepareVerifyArguments } from "../../tools/verify/surface.js";
import {
	type CallClassification,
	type CheckOutputReader,
	callVerdict,
	classifyCall,
	echoedCheckExit,
	settleCheckCall,
	validationCommandOf,
} from "./check-classifier.js";
import { finalListAfterPlainSteps, shellStatusMasked } from "./check-command-shape.js";
import { type CommandStepReading, readCommand, stepsOf } from "./command-reading.js";
import { declaredVerifierCommands } from "./declared-checks.js";
import type { SessionVerifier } from "./finish-contract.js";
import { statSync } from "./judged-files.js";
import { detectAllValidationCommands, observedValidationCommand } from "./protected-artifacts.js";
import { COMPOUND_COMMAND_WORDS } from "./shell-command-verdict.js";

/**
 * What a run's own tool calls show it did to the workspace.
 *
 * A mutation report claims paths and validations. Neither claim means anything
 * on its own: the run's tool calls are the only record of what it actually
 * touched and what it actually ran. This is the write-side counterpart of the
 * observed read spans that ground a Scout citation, recorded from the same tool
 * event stream so the worker's bounded repair round and the orchestrator's
 * sealed validation judge one set of facts.
 *
 * `mutatedPaths` is deliberately generous. Its only job is to answer "could
 * this run have produced this path", so a write channel it cannot enumerate (a
 * bash command that writes through a script) leaves the path absent from the
 * set and the validator falls back to the filesystem rather than to a failed
 * conformance.
 *
 * `writeRecordComplete` is the other half of that sentence, and it exists for
 * the reader that cannot fall back to the filesystem. The write boundary uses
 * this record the other way round, to decide that a path the run did *not*
 * write is somebody else's and must survive. Reading an under-reporting set as
 * a closed list would clear a step of a write it really made, so the recorder
 * says outright whether the set is closed.
 */
export interface RunEffects {
	/** Latest paired native proof results, rechecked against current declared inputs. */
	proofs: ReadonlyMap<string, ObservedProof>;
	/** Absolute paths the run's successful tool calls aimed a mutation at. */
	mutatedPaths: ReadonlySet<string>;
	/**
	 * Absolute paths whose only mutation attempt came back blocked or errored.
	 * Observed live (receipt 182h2ai478p5): a coder's edit was refused by the
	 * worker permission policy and the report still claimed the file as mutated.
	 * The file existed, so presence could not tell the claim from the truth; the
	 * run's own failed tool result can.
	 */
	failedMutationPaths: ReadonlySet<string>;
	/**
	 * Paths read cleanly by read-only file/search tools during the run, workspace-relative where inside
	 * `cwd` (#87). Kept bounded on read-only and council member run records.
	 */
	readPaths: ReadonlySet<string>;
	/**
	 * The checks the run ran to a clean exit since its last workspace mutation, each named as the receipt files it: a
	 * declared check under its id, else a bash check under its full command as the board files it, else its vocabulary
	 * label, else the classifier's name (S1, x8-2). A mutation clears
	 * them like `validationOutcomes`: a pass on the pre-change tree cannot verify the final one (bt-27b). The run's
	 * earlier checks stay visible as execution evidence in `verificationCommands` and `executedShellCommands`.
	 */
	validationCommands: ReadonlySet<string>;
	/**
	 * Outcomes observed since the run's last workspace mutation, keyed by `observedValidationCommand`; observed
	 * finishes, never report order. A mutation clears them all: a check run on the pre-change tree says nothing
	 * about the final one (bt-27).
	 */
	validationOutcomes: ReadonlyMap<string, boolean>;
	/**
	 * `validationOutcomes` joined, in finish order, by each `verify` call's outcome under its check id and under the
	 * command it resolved to. Only the result contract's claim judgement reads it, so a green claim against a red
	 * latest verify seals fail; typed facts keep reading `validationOutcomes`, since verify calls seal their own (bt-27).
	 */
	checkOutcomes: ReadonlyMap<string, boolean>;
	/**
	 * Bash checks that could not start and `verify` checks sealed could-not-run (`unresolved`), under the receipt's
	 * identities: its check id, the call as spelled (`<id> <args...>`, each argument one shell
	 * word), each of those as `verify ...`, and the command it resolved to. Nothing ran, so a worker's own `passed:false` for
	 * one is not a failed validation; a later settled run of the check retires every identity its refusals left (L10).
	 */
	notRunChecks: ReadonlySet<string>;
	/** A standing red's actual bash check, without preceding inspections or its status printer. */
	failedBashChecks?: ReadonlyMap<string, string>;
	/** Standing reds confirmed by the host on the base, keyed by receipt name with the replayed check as value. */
	baselineFailures?: ReadonlyMap<string, string>;
	/** True once a call counted as a workspace mutation ran, so no standing outcome predates every change. */
	mutationObserved: boolean;
	/** True only when every observed checking call has an authoritative blocked outcome. */
	checksAllBlocked?: boolean;
	/**
	 * The run's commands read under the wider `grounding` vocabulary, which adds
	 * read verification (`git diff`), ad-hoc checks (`node -e`) and the runners
	 * the strict set omits (`npx vitest`, `tsc --noEmit`). A verify call adds the
	 * command its check resolved to, read the same way.
	 *
	 * The two sets exist because their readers pay different prices for a match.
	 * `validationCommands` opens a gate: `result-contract.ts` reads
	 * `validationCommands.size > 0` as the difference between a mutation report
	 * sealing `pass` and sealing `unmeasured`, so only a call the classifier reads as a check enters it, and a run
	 * whose only command was `git diff` has asserted nothing about correctness. `verificationCommands`
	 * only decides whether a receipt prints `unmatched validation: ...`, where a
	 * miss and a false match both cost one line of noise, so it can afford the
	 * wider set. A bash check whose exit status is a later command's (`make test; echo done`) lands in
	 * `unattributableVerificationCommands` instead: it ran, but nothing observed says it passed (bt-9). One that printed
	 * its own status (`make test; echo EXIT=$?`, {@link echoedCheckExit}) is judged on that status.
	 */
	verificationCommands: ReadonlySet<string>;
	/** Checks read as `verificationCommands` reads them, from bash calls whose exit status was not the check's. */
	unattributableVerificationCommands: ReadonlySet<string>;
	/**
	 * False once the run made an allowed call (even one that failed) to a tool that can mutate a path
	 * its own arguments do not name. After such a call `mutatedPaths` is a lower
	 * bound rather than the whole list, so a reader that would treat an absent
	 * path as proof the run did not write it has to stop treating it that way.
	 *
	 * The downgrade covers the whole run rather than the one call, because an
	 * opaque call's effect is unbounded. A shell command, a project script, or a
	 * spawned worker can write anywhere the process can reach, so once one has
	 * run there is no path left in the checkout that the record can clear.
	 */
	writeRecordComplete: boolean;
	/**
	 * Allowed opaque calls (even failed ones) that made the write record incomplete. The call id
	 * and tool name are retained so a later write-boundary verdict can explain
	 * exactly why attribution was downgraded instead of exposing only a boolean.
	 */
	writeRecordDowngrades: ReadonlyArray<WriteRecordDowngrade>;
	/**
	 * Commands that ran to a clean exit, through bash (verbatim) or a verify check (its resolved argv joined by
	 * spaces), in run order. A verify call that resolves to no argv, such as a bare listing, records nothing.
	 */
	executedShellCommands?: ReadonlyArray<string>;
	/**
	 * Calls the check classifier could not read (`check-classifier.ts`, verdict `unknown`) that ran after the oldest
	 * check outcome still standing, in run order: a bash call's command, any other call's tool name. They neither
	 * settled nor cleared an outcome, so a receipt discloses them beside its verdict without changing it. A later
	 * outcome leaves them listed while an earlier one stands (x6-3). Empty while no outcome stands, except that a call
	 * that ran and failed is listed whether or not an outcome stands, until a change retires it (x8-2).
	 */
	unclassifiedAfterLastCheck?: ReadonlyArray<string>;
	/** The calls in `unclassifiedAfterLastCheck` that ran and failed, in run order, so a finish line can name them. */
	unclassifiedFailed?: ReadonlyArray<string>;
	/** Absolute paths whose last write or edit failed, a refusal aside, and which nothing has written since. */
	failedWrites?: ReadonlyArray<string>;
}

interface WriteRecordDowngrade {
	reason: "opaque_tool_ran";
	tool: string;
	toolCallId: string;
}

/**
 * Which checking calls judged the run's final tree: a call counts when it ran and no workspace mutation but its own
 * landed after it started (bt-27c). A check that ran before a later edit says nothing about the tree the run left.
 */
export interface CheckFreshness {
	/** False while no call counted as a workspace mutation, so every call ran on the final tree. */
	mutationObserved: boolean;
	/** `verify` call ids, a chain step as `<call id>:<step id>`, that ran on the final tree. */
	verifyCalls: ReadonlySet<string>;
	/** Tools whose latest executed call ran on the final tree. */
	tools: ReadonlySet<string>;
	/** Passing `verify` calls that ran on the final tree: the check id and the command it resolved to (bt-9). */
	verifyRuns: ReadonlyArray<{ check: string; command: string }>;
	/** Attributable verification commands that ran on the final tree (264b). */
	verificationCommands: ReadonlySet<string>;
	/** Passing `verify` calls invalidated by a later edit, with the paths edited after them (264). */
	staleVerifyRuns?: ReadonlyArray<{ check: string; command: string; editedAfter: ReadonlyArray<string> }>;
	/** Attributable verification commands invalidated by a later edit, with the paths edited after them (264b). */
	staleVerificationCommands?: ReadonlyArray<{ command: string; editedAfter: ReadonlyArray<string> }>;
	/** True once a workspace mutation retired a pass the run had recorded, so some check did run and pass (bt-c17a c). */
	passRetired?: boolean;
}

interface RunEffectsRecorderOptions {
	/** Fires once, when the first allowed opaque call (even one that failed) opens the record. */
	onWriteRecordDowngraded?(downgrade: WriteRecordDowngrade): void;
	/** The environment the run's commands inherit, whose `GIT_CONFIG_*` entries join the git config read. */
	env?: NodeJS.ProcessEnv;
	/** `safety.scratchRoots` from the operator's settings: a check logged under one changes no tree (x5-4). */
	scratchRoots?: ReadonlyArray<string>;
	/**
	 * Checks declared for this run only (`run --verify`). With the project catalog's, read when the recorder is made, a
	 * shell run of one is a check, as the finish contract credits it (x7-5).
	 */
	sessionVerifiers?: ReadonlyArray<SessionVerifier>;
	/**
	 * Fires once for each successful call, a chain step on its own, that changed the workspace as the exploration notes
	 * read it ({@link callChangesTree}), so a scratch write never fires it (X4).
	 */
	onWorkspaceChange?(toolCallId: string): void;
	/** Precomputed {@link gitRunsConfiguredHelpers} answer so async spawn never forks git synchronously (265c). */
	gitHelpers?: boolean;
}

export interface RunEffectsRecorder {
	started(toolCallId: string): boolean;
	/** Record a tool call's mutation targets and validation identity. */
	start(toolCallId: string, toolName: string, args: Record<string, unknown> | undefined): void;
	/** Commit a call's effects, or drop them when the call did not succeed. */
	finish(toolCallId: string, failed: boolean, result?: unknown): void;
	/** A check name that resolved to no check ran nothing, so `unresolved` settles and clears nothing, as a refusal (c16-C). */
	checkOutcome(toolCallId: string, outcome: "ok" | "error" | "blocked", unresolved?: boolean): void;
	snapshot(): RunEffects;
	checkFreshness(): CheckFreshness;
	/** The run's one {@link gitRunsConfiguredHelpers} answer at its `cwd`, for the run's other folds to reuse. */
	readonly gitHelpers: boolean;
}

interface PendingEffects {
	proofCheck: string | null;
	readPath: string | null;
	tool: string;
	args: Record<string, unknown> | undefined;
	toolCallId: string;
	reading: CallClassification;
	validationCommands: string[];
	validationName: string | null;
	mutationRevision: number;
	verificationCommand: string | null;
	/** The tool's own outcome, when the call reached it. Stays null when the engine answered instead. */
	outcome: "ok" | "error" | "blocked" | null;
	/** The admission's typed could-not-run marker, for a host whose engine drops an error result's details. */
	unresolved?: true;
	/** Pre-call stat fingerprints for opaque shell targets, so a failed shell drops refusal only if the file changed. */
	beforeStats?: Map<string, string | null>;
}

const READ_PATH_TOOLS: ReadonlySet<string> = new Set([
	ToolNames.Read,
	ToolNames.Grep,
	ToolNames.Find,
	ToolNames.Ls,
	ToolNames.CodeNav,
]);

function rawReadToolTarget(args: Record<string, unknown>): string | null {
	if (typeof args.path === "string") return args.path;
	if (typeof args.file_path === "string") return args.file_path;
	if (typeof args.file === "string") return args.file;
	return null;
}

function readToolTargetPath(toolName: string, args: Record<string, unknown> | undefined, cwd: string): string | null {
	if (!READ_PATH_TOOLS.has(toolName) || args === undefined) return null;
	const raw = rawReadToolTarget(args);
	if (raw === null) return null;
	const trimmed = raw.trim();
	if (trimmed.length === 0) return null;
	const resolved = path.resolve(cwd, trimmed);
	if (isSameOrDescendant(resolved, cwd)) {
		const rel = path.relative(cwd, resolved);
		return rel.length > 0 ? rel : ".";
	}
	return resolved;
}

/** Null for a file on another computer too: this is taken when the call starts, before the user was asked about it. */
function pathStatFingerprint(target: string): string | null {
	try {
		const stats = judgeByText(() => statSync(target));
		return `${stats.dev}:${stats.ino}:${stats.size}:${stats.mtimeMs}`;
	} catch {
		return null;
	}
}

/**
 * The names a receipt files a check call's pass under. The classifier's verdict alone says the call ran a check, as the
 * gate and the board read it, so every check names at least one (S1): each declared check it ran whole under its id,
 * then the vocabulary's label, else the classifier's own name for it. A bash check's label is its full command, the
 * name the board and a red file it under, so `pytest -q` is not `pytest` on the receipt alone (x8-2).
 */
function receiptValidationCommands(
	toolName: string,
	args: Record<string, unknown> | undefined,
	reading: CallClassification,
): string[] {
	if (reading.verdict !== "check") return [];
	const vocabulary = receiptValidationLabel(toolName, args, reading.base);
	const label = vocabulary !== null && toolName === ToolNames.Bash && reading.name !== null ? reading.name : vocabulary;
	const names = [...reading.declared, ...(label === null ? [] : [label])];
	return names.length > 0 || reading.name === null ? names : [reading.name];
}

/**
 * The vocabulary's label for a validation call. The canonical identity reads a script-family verify id such as
 * `test` as `npm run test`, but verify runs the project catalog's or the toolchain's check of that id first, so where
 * the workspace resolves it to anything but a package script the receipt names the argv that really ran. Grounding a
 * worker's claims keeps the canonical identity, which matches claims by check id.
 */
function receiptValidationLabel(
	toolName: string,
	args: Record<string, unknown> | undefined,
	base: string,
): string | null {
	const canonical = validationCommandOf(toolName, args, "finish-contract");
	if (canonical === null || toolName !== ToolNames.Verify || !canonical.startsWith("npm run ")) return canonical;
	try {
		const resolution = resolveVerifyCall(base, args ?? {});
		if (resolution.kind === "package" || resolution.kind === "unresolved") return canonical;
		return verifyResolutionArgv(resolution, args ?? {}, base)?.join(" ") ?? canonical;
	} catch {
		return canonical;
	}
}

const GIT_HELPER_KEYS = "^(core\\.fsmonitor|diff\\.external|diff\\..+\\.(command|textconv))$";

/** `core.fsmonitor` set to a boolean names git's own daemon or nothing, never a program of the repository's. */
const GIT_CONFIG_BOOLEAN = /^(?:true|false|yes|no|on|off|1|0|)$/iu;

function parseGitHelperListing(listing: string): boolean {
	const effective = new Map<string, string>();
	for (const line of listing.split("\n")) {
		if (line.length === 0) continue;
		const space = line.indexOf(" ");
		effective.set(space === -1 ? line : line.slice(0, space), space === -1 ? "true" : line.slice(space + 1));
	}
	return [...effective].some(([key, value]) =>
		key === "core.fsmonitor" ? !GIT_CONFIG_BOOLEAN.test(value) : value.length > 0,
	);
}

const GIT_HELPER_CONFIG_ARGV = ["config", "--get-regexp", GIT_HELPER_KEYS];

function isMissingOrNoMatch(error: unknown): boolean {
	const failure = error as { code?: unknown; status?: unknown };
	return failure.code === "ENOENT" || failure.code === 1 || failure.status === 1;
}

/**
 * Whether the effective git config at `cwd` names a program that `git status`, `git diff`, `git log` or
 * `git show` would run: a `core.fsmonitor` hook, `diff.external`, or a diff driver's `command` or `textconv`
 * (x1-3). Read once per run; planting such config later is a mutation of its own. No match, no git and no `cwd`
 * all answer false, because then no git command can run a helper there. Any other failure answers true.
 */
export function gitRunsConfiguredHelpers(cwd: string, env: NodeJS.ProcessEnv = process.env): boolean {
	try {
		return parseGitHelperListing(
			gitExecFileSync(GIT_HELPER_CONFIG_ARGV, {
				cwd,
				env,
				encoding: "utf8",
				stdio: ["ignore", "pipe", "ignore"],
				timeout: 5000,
			}),
		);
	} catch (error) {
		return !isMissingOrNoMatch(error);
	}
}

export async function gitRunsConfiguredHelpersAsync(
	cwd: string,
	env: NodeJS.ProcessEnv = process.env,
): Promise<boolean> {
	try {
		const { stdout } = await gitExecFileAsync(GIT_HELPER_CONFIG_ARGV, { cwd, env, encoding: "utf8", timeout: 5000 });
		return parseGitHelperListing(stdout);
	} catch (error) {
		return !isMissingOrNoMatch(error);
	}
}

/**
 * Where a check's output lands (x4-2): a `*.log`, outside the workspace, under the temp dir or a scratch root, or
 * git-ignored. `outside` asks only of any write whether it leaves `cwd` (x7-1): a temp dir or scratch root inside the
 * workspace holds output but is not outside it (x8-4). `$TMPDIR`, `$HOME` and `~` expand from the run's env first
 * (x5-4). A check log the call's check pipeline writes (`npm test > out.txt`) to a path git does not track and the run did not change is output too.
 * A tracked source path stays a change, and a target this cannot resolve is one too. So is an untracked file born before
 * `startedAt`, the run's start, which the log would clobber (bt-verify8b); a file system that keeps no birth time
 * cannot say, so there the log stays output. Shared by the recorder and the
 * task board's replay, so a check logged through `tee` keeps its outcome on both (x4-1).
 */
export function checkOutputReader(
	cwd: string,
	env: NodeJS.ProcessEnv = process.env,
	configuredScratchRoots: ReadonlyArray<string> = [],
	/** Git's ignore and tracking answers, shared by every reader of one run and never kept past it (x6-7). */
	gitAnswers = new Map<string, boolean>(),
	startedAt?: number,
): CheckOutputReader & { outsideOrScratch(base: string, countExternal?: boolean): (target: string) => boolean } {
	const git = (args: string[], target: string, answer: (status: number | null) => boolean): boolean => {
		const key = `${args[0]}\0${target}`;
		let known = gitAnswers.get(key);
		if (known === undefined) {
			try {
				gitExecFileSync([...args, "--", target], { cwd, env, stdio: "ignore", timeout: 5000 });
				known = answer(0);
			} catch (error) {
				const status = (error as { status?: unknown }).status;
				known = answer(typeof status === "number" ? status : null);
			}
			gitAnswers.set(key, known);
		}
		return known;
	};
	const gitIgnores = (target: string) => git(["check-ignore", "-q"], target, (status) => status === 0);
	// Exit 1 names a path git does not track; anything else (no repository, no git) proves nothing.
	const untracked = (target: string) => git(["ls-files", "--error-unmatch"], target, (status) => status === 1);
	let scratch: string[] | undefined;
	const changedByRun = new Set<string>();
	const predatesRun = (resolved: string): boolean => {
		if (startedAt === undefined) return false;
		try {
			const born = statSync(resolved).birthtimeMs;
			return born > 0 && born < startedAt;
		} catch {
			return false;
		}
	};
	const expand = (target: string): string | null => {
		const expanded = target
			.replace(/^~(?=\/|$)/u, "$HOME")
			.replace(/\$\{(TMPDIR|HOME)\}|\$(TMPDIR|HOME)(?![A-Za-z0-9_])/gu, (_, braced, bare) => env[braced ?? bare] || "\0");
		return /^~|[$`\0]/u.test(expanded) ? null : expanded;
	};
	const inScratch = (resolved: string): boolean => {
		// A checkout under a temp root is still a workspace; its siblings are still scratch.
		const inWorkspace = isSameOrDescendant(resolved, cwd);
		const contains = (root: string) =>
			isSameOrDescendant(resolved, root) && !(inWorkspace && isSameOrDescendant(cwd, root));
		if (contains(tmpdir())) return true;
		scratch ??= effectiveScratchRoots(configuredScratchRoots, cwd);
		return scratch.some(contains);
	};
	const reader = (base: string, logs?: ReadonlySet<string>) => (target: string) => {
		if (/\.log$/u.test(target)) return true;
		const expanded = expand(target);
		if (expanded === null) return false;
		const resolved = resolveOperand(base, expanded);
		if (!isSameOrDescendant(resolved, cwd) || inScratch(resolved)) return true;
		if (gitIgnores(resolved)) return true;
		return logs?.has(target) === true && !changedByRun.has(resolved) && untracked(resolved) && !predatesRun(resolved);
	};
	return Object.assign(reader, {
		changed(paths: Iterable<string>) {
			for (const target of paths) changedByRun.add(target);
		},
		outside(base: string) {
			return (target: string) => {
				const expanded = expand(target);
				return expanded !== null && !isSameOrDescendant(resolveOperand(base, expanded), cwd);
			};
		},
		outsideOrScratch(base: string, countExternal = false) {
			return (target: string) => {
				const expanded = expand(target);
				if (expanded === null) return false;
				const resolved = resolveOperand(base, expanded);
				return (!countExternal && !isSameOrDescendant(resolved, cwd)) || inScratch(resolved);
			};
		},
	});
}

/**
 * Progress for the exploration notes (X4). A direct edit can be the requested task even outside `cwd`.
 * Scratch output never counts, and a shell command still has to change the workspace.
 */
export function callChangesTree(
	toolName: string,
	args: Record<string, unknown> | undefined,
	cwd: string,
	options: { env?: NodeJS.ProcessEnv; scratchRoots?: ReadonlyArray<string>; gitHelpers?: boolean } = {},
): boolean {
	const outputTarget = workspaceOutputTarget(cwd, options, toolName === ToolNames.Edit || toolName === ToolNames.Write);
	return classifyCall(toolName, args, { cwd, outputTarget, gitHelpers: options.gitHelpers === true }).changesTree;
}

/** Where a check's log may land for a call in `cwd`: outside the tree or under a scratch root, as the recorder reads it. */
function workspaceOutputTarget(
	cwd: string,
	options: { env?: NodeJS.ProcessEnv; scratchRoots?: ReadonlyArray<string> } = {},
	countExternal = false,
): CheckOutputReader {
	const reader = checkOutputReader(cwd, options.env, options.scratchRoots);
	return Object.assign((base: string, logs?: ReadonlySet<string>) => reader(base, logs), {
		changed: reader.changed,
		outside: (base: string) => reader.outsideOrScratch(base, countExternal),
	});
}

/**
 * Whether a call that settled ok passed a check that speaks for it, as a completion consumer credits one (memory
 * design MD14). The check is one the vocabulary names, one behind a declared validation wrapper, or a declared project
 * check; a bash call also needs its shell receipt (success, exit 0). Its exit must be the check's own (no `|| true` or
 * `; echo done`), or the check printed its own zero status (`; echo EXIT=$?`); a clean exit speaks for a piped check, as {@link settleCheckCall} reads it. It ran in this workspace, and
 * nothing in the same command changes the tree after it; a log written outside the tree or to a scratch root is no
 * change. Declared checks are read only for a bash call the vocabulary does not already name.
 */
export function checkPassedForCall(
	toolName: string,
	args: Record<string, unknown> | undefined,
	details: Readonly<Record<string, unknown>> | undefined,
	cwd: string,
): boolean {
	if (details?.unresolved === true) return false;
	if (
		toolName === ToolNames.Monitor &&
		details?.mode === "collect-shell" &&
		details.complete === true &&
		details.shellCollected === true &&
		typeof details.command === "string"
	) {
		const shellFailed = details.shellFailed === true || details.shellTimedOut === true || details.shellAborted === true;
		return checkPassedForCall(
			ToolNames.Bash,
			{ command: details.command, ...(typeof details.cwd === "string" ? { cwd: details.cwd } : {}) },
			{
				kind: shellFailed ? "error" : "ok",
				outcome: shellFailed ? "error" : (details.outcome ?? "success"),
				...(details.exitCode !== undefined ? { exitCode: details.exitCode } : {}),
				...(details.checkExitCode !== undefined ? { checkExitCode: details.checkExitCode } : {}),
			},
			cwd,
		);
	}
	if (
		toolName === ToolNames.Bash &&
		!((details?.kind === undefined || details.kind === "ok") && details?.outcome === "success" && details.exitCode === 0)
	)
		return false;
	const echoed = echoedCheckExit(details);
	if (echoed !== null && echoed !== 0) return false;
	const named = callVerdict(toolName, args) === "check";
	if (!named && toolName !== ToolNames.Bash) return false;
	const declaredChecks = named ? [] : declaredVerifierCommands(cwd, undefined);
	if (!named && declaredChecks.length === 0) return false;
	const reading = classifyCall(toolName, args, { cwd, outputTarget: workspaceOutputTarget(cwd), declaredChecks });
	if (reading.verdict !== "check" || reading.shape === "mixed") return false;
	const shell = reading.shell;
	return shell === null || ((shell.statusAttributable || echoed === 0) && !shell.outsideCwd && !shell.outsideLockedEnv);
}

/**
 * The main session's {@link callChangesTree} for the read-streak rule: the operator's configured scratch roots, read
 * from `settings` at each call, count as scratch as a worker's do.
 */
export function sessionChangesTree(
	settings: () => { safety: { scratchRoots: ReadonlyArray<string> } },
): (toolName: string, args: Record<string, unknown> | undefined, cwd: string) => boolean {
	return (toolName, args, cwd) => callChangesTree(toolName, args, cwd, { scratchRoots: settings().safety.scratchRoots });
}

/**
 * The verify calls among {@link RunEffects.notRunChecks} whose latest receipt sealed could-not-run, each named as spelled
 * (`<id> <args...>`) when it carried arguments, so a bare id that one of its spellings already names is left out.
 */
export function notRunCheckIds(effects: Pick<RunEffects, "notRunChecks">): string[] {
	const prefix = `${ToolNames.Verify} `;
	const calls = [...effects.notRunChecks].flatMap((key) =>
		key.startsWith(prefix) && effects.notRunChecks.has(key.slice(prefix.length)) ? [key.slice(prefix.length)] : [],
	);
	return calls.filter((call) => !calls.some((other) => other.startsWith(`${call} `)));
}

/** A verify call as its caller spelled it, `<id> <args...>` with each argument one shell word, or null with no arguments. */
function verifyCallSpelling(check: string, args: Record<string, unknown> | undefined): string | null {
	const argv = prepareVerifyArguments(args ?? {}).args;
	if (!Array.isArray(argv) || argv.length === 0 || !argv.every((arg) => typeof arg === "string")) return null;
	return `${check} ${shellJoin(argv)}`;
}

const ERREXIT_ABORTING_BUILTINS: ReadonlySet<string> = new Set([
	"exit",
	"return",
	"exec",
	"trap",
	"eval",
	"source",
	".",
]);

function updateErrexit(argv: ReadonlyArray<string>, current: boolean, allowEnable: boolean): boolean {
	if (argv[0] !== "set") return current;
	let next = current;
	for (let i = 1; i < argv.length; i += 1) {
		const arg = argv[i] ?? "";
		if (arg === "--" || arg === "-") break;
		if (/^-[A-Za-z]+$/u.test(arg)) {
			if (arg.includes("e") && allowEnable) next = true;
			if (arg.includes("o")) {
				if (argv[i + 1] === "errexit" && allowEnable) next = true;
				i += 1;
			}
		} else if (/^\+[A-Za-z]+$/u.test(arg)) {
			if (arg.includes("e")) next = false;
			if (arg.includes("o")) {
				if (argv[i + 1] === "errexit") next = false;
				i += 1;
			}
		}
	}
	return next;
}

/**
 * Split a bash call's grounding checks into those attested by exit 0 (final unmasked `&&` chain or
 * standalone non-piped steps under `set -e`) vs. earlier or masked checks whose failure would not
 * end the script.
 */
function splitGroundingBashChecks(
	command: string,
	statusAttributable: boolean,
): { attributable: string[]; unattributable: string[] } {
	const all = detectAllValidationCommands(command, "grounding");
	if (all.length === 0) return { attributable: [], unattributable: [] };
	if (statusAttributable) return { attributable: all, unattributable: [] };
	if (shellStatusMasked(command)) return { attributable: [], unattributable: all };
	const tokens = readCommand(command).bodyless;
	if (tokens.at(-1)?.operator === true && tokens.at(-1)?.value === "&") {
		return { attributable: [], unattributable: all };
	}
	const steps = stepsOf(tokens);
	if (
		steps.length === 0 ||
		steps.some(
			(step) =>
				(step.opens ?? 0) > 0 ||
				(step.closes ?? 0) > 0 ||
				step.tokens.some((token) => token.hiddenContent === true || token.unterminated === true) ||
				step.argv.slice(0, (step.index ?? step.argv.length) + 1).some((word) => COMPOUND_COMMAND_WORDS.has(word)) ||
				(step.index !== null && ERREXIT_ABORTING_BUILTINS.has(step.argv[step.index] ?? "")),
		)
	) {
		return { attributable: [], unattributable: all };
	}
	const lists: CommandStepReading[][] = [];
	let current: CommandStepReading[] = [];
	for (const step of steps) {
		current.push(step);
		const joinedBy = step.joinedBy ?? null;
		if (joinedBy === ";" || joinedBy === null) {
			lists.push(current);
			current = [];
		}
	}
	if (current.length > 0) lists.push(current);
	let errexit = false;
	const attributable: string[] = [];
	for (let listIndex = 0; listIndex < lists.length; listIndex += 1) {
		const list = lists[listIndex] ?? [];
		const isFinalList = listIndex === lists.length - 1;
		// Under `set -e`, only a standalone command separated by `;` reliably exits on failure;
		// `&&`, `||`, `&` and non-final pipeline stages suppress errexit or mask the status.
		const attested = isFinalList
			? list.every((step, idx) => idx === list.length - 1 || step.joinedBy === "&&")
			: errexit && list.length === 1;
		if (attested) {
			for (const step of list) {
				const first = step.tokens[0];
				const last = step.tokens.at(-1);
				if (first === undefined || last === undefined) continue;
				for (const cmd of detectAllValidationCommands(command.slice(first.start, last.end), "grounding")) {
					if (!attributable.includes(cmd)) attributable.push(cmd);
				}
			}
		}
		for (const step of list) {
			const argv = step.index === null ? [] : step.argv.slice(step.index);
			errexit = updateErrexit(argv, errexit, list.length === 1);
		}
	}
	const attSet = new Set(attributable);
	return { attributable, unattributable: all.filter((cmd) => !attSet.has(cmd)) };
}

function resultDetails(result: unknown): Record<string, unknown> | undefined {
	const details = result !== null && typeof result === "object" && "details" in result ? result.details : undefined;
	return details !== null && typeof details === "object" ? (details as Record<string, unknown>) : undefined;
}

/**
 * The root that supplied a proof check's catalog and inputs: the root carried on the host-authored proof receipt when
 * it belongs to `cwd`'s project lookup chain, otherwise the enclosing catalog root for `cwd`.
 */
function proofSnapshotRoot(value: unknown, cwd: string): string | null {
	if (value !== null && typeof value === "object" && !Array.isArray(value) && "root" in value) {
		const rawRoot = (value as Record<string, unknown>).root;
		if (typeof rawRoot !== "string" || rawRoot.length === 0) return null;
		const candidate = path.resolve(rawRoot);
		return projectLookupDirs(cwd).includes(candidate) ? candidate : null;
	}
	return pancodeProjectRoot(cwd, "verifiers.yaml");
}

function collectedShellOutcome(details: Record<string, unknown>): {
	echoed: number | null;
	failed: boolean;
	outcome: "ok" | "error";
} {
	const echoed = echoedCheckExit(details);
	const shellFailed =
		details.shellFailed === true ||
		details.shellTimedOut === true ||
		details.shellAborted === true ||
		(typeof details.exitCode === "number" && details.exitCode !== 0) ||
		(details.exitCode === undefined && echoed === null && details.outcome !== "success");
	const failed = shellFailed || (echoed !== null && echoed !== 0);
	return { echoed, failed, outcome: failed ? "error" : "ok" };
}

function recordNotRunAliases(
	effects: PendingEffects,
	notRunAliases: Map<string, Set<string>>,
	notRunChecks: Set<string>,
): void {
	if (effects.tool === ToolNames.Bash && effects.validationName !== null) {
		const name = effects.validationName;
		const aliases = new Set([name]);
		const first = readCommand(name).checkSteps[0];
		if (first?.joinedBy === ";") aliases.add(name.slice(0, first.tokens.at(-1)?.end));
		notRunAliases.set(name, aliases);
		for (const alias of aliases) notRunChecks.add(alias);
		return;
	}
	if (effects.proofCheck === null || effects.proofCheck.length === 0) return;
	const spelling = verifyCallSpelling(effects.proofCheck, effects.args);
	const aliases = notRunAliases.get(effects.proofCheck) ?? new Set<string>();
	for (const key of [effects.proofCheck, ...(spelling !== null ? [spelling] : [])]) {
		aliases.add(key);
		aliases.add(`${ToolNames.Verify} ${key}`);
	}
	if (effects.reading.shellCommand !== null) aliases.add(observedValidationCommand(effects.reading.shellCommand));
	notRunAliases.set(effects.proofCheck, aliases);
	for (const alias of aliases) notRunChecks.add(alias);
}

/**
 * Fold a run's tool calls into its observed effects. A call's effects land only
 * when its result comes back clean: a blocked write and a red command are not
 * evidence that the workspace changed or that a check passed.
 */
export function createRunEffectsRecorder(cwd: string, options: RunEffectsRecorderOptions = {}): RunEffectsRecorder {
	const pending = new Map<string, PendingEffects>();
	const gitHelpers = options.gitHelpers ?? gitRunsConfiguredHelpers(cwd, options.env);
	const outputTarget = checkOutputReader(cwd, options.env, options.scratchRoots, undefined, Date.now());
	const declaredChecks = declaredVerifierCommands(cwd, options.sessionVerifiers);
	const mutatedPaths = new Set<string>();
	const readPaths = new Set<string>();
	const failedMutationPaths = new Set<string>();
	// Each failed write's target with its stat then: a script or worker that wrote the file since has moved it.
	const failedWrites = new Map<string, string | null>();
	const validationCommands = new Set<string>();
	const validationOutcomes = new Map<string, boolean>();
	const failedBashChecks = new Map<string, string>();
	const checkOutcomes = new Map<string, boolean>();
	const notRunChecks = new Set<string>();
	// Every identity each check's refusals filed in `notRunChecks`, so one settled run of the check retires them together.
	const notRunAliases = new Map<string, Set<string>>();
	let mutationRevision = 0;
	let passRetired = false;
	// Every call in flight, with the revision it started on, so finish can tell whether it ran on the final tree.
	const inFlight = new Map<
		string,
		{ tool: string; revision: number; outcome: "ok" | "error" | "blocked" | null; unresolved?: true }
	>();
	const backgroundedShells = new Map<string, PendingEffects>();
	const collectedShellIds = new Set<string>();
	const toolsRanAt = new Map<string, number>();
	const verifyCallsRanAt = new Map<string, number>();
	const passedVerifyRuns = new Map<string, { check: string; command: string; revision: number }>();
	const mutationPathsByRevision = new Map<number, string[]>();
	const verificationCommandRevisions = new Map<string, number>();
	const unattributableVerificationCommands = new Set<string>();
	const checkingCalls = new Map<string, "ok" | "error" | "blocked" | null>();
	const writeRecordDowngrades = new Map<string, WriteRecordDowngrade>();
	const executedShellCommands: string[] = [];
	// Each finished call's place in run order, so an unknown call is disclosed while any outcome older than it stands (x6-3).
	let sequence = 0;
	const outcomeSequence = new Map<string, number>();
	// The check each standing outcome ran, so a later run of it under another spelling replaces it (SF-2).
	const outcomeIdentity = new Map<string, string>();
	const unclassifiedCalls: Array<{ sequence: number; label: string; failed: boolean }> = [];
	const proofs = new Map<string, { observed: ObservedProof; root: string }>();
	const latestProofCalls = new Map<string, string>();
	const recordOpaqueDowngrade = (target: PendingEffects): void => {
		if (!target.reading.opaque || target.outcome === "blocked") return;
		const downgrade: WriteRecordDowngrade = {
			reason: "opaque_tool_ran",
			tool: target.tool,
			toolCallId: target.toolCallId,
		};
		const recordWasComplete = writeRecordDowngrades.size === 0;
		writeRecordDowngrades.set(target.toolCallId, downgrade);
		if (recordWasComplete) options.onWriteRecordDowngraded?.({ ...downgrade });
	};
	const settleCallEffects = (
		effects: PendingEffects,
		failed: boolean,
		settleOutcome: "ok" | "error" | "blocked" | null,
		echoed: number | null,
		callRevision: number | undefined,
		runToolCallId: string,
		result: unknown,
		settleRan: (ownMutation: boolean) => void,
	): void => {
		if (
			!failed &&
			effects.proofCheck !== null &&
			effects.outcome === "ok" &&
			latestProofCalls.get(effects.proofCheck) === runToolCallId
		) {
			const details = resultDetails(result);
			const value = details !== undefined && "proof" in details ? details.proof : undefined;
			const proof = readObservedProof(value, effects.proofCheck, runToolCallId);
			const proofRoot = proof === null ? null : proofSnapshotRoot(value, cwd);
			if (proof !== null && proofRoot !== null) proofs.set(effects.proofCheck, { observed: proof, root: proofRoot });
		}
		// An outcome before a later mutation judged a tree that is gone: a pass
		// cannot settle the final tree and a red baseline cannot fail it (bt-27).
		const { reading } = effects;
		// False when a bash call's exit status is only its last command's, so it settles nothing about the check.
		const statusAttributable = () => echoed !== null || reading.shell?.statusAttributable !== false;
		const { mutation, checkedAfterOwnMutation, fresh, settled } = settleCheckCall(
			reading,
			failed,
			settleOutcome,
			effects.mutationRevision === mutationRevision,
		);
		if (mutation) {
			outputTarget.changed(reading.changedPaths);
			if (validationCommands.size > 0 || [...checkOutcomes.values()].some(Boolean)) passRetired = true;
			mutationRevision += 1;
			mutationPathsByRevision.set(mutationRevision, [
				...(reading.changedPaths.length > 0 ? reading.changedPaths : reading.paths),
			]);
			validationOutcomes.clear();
			failedBashChecks.clear();
			notRunAliases.clear();
			notRunChecks.clear();
			checkOutcomes.clear();
			outcomeSequence.clear();
			outcomeIdentity.clear();
			// The calls were disclosed against outcomes the change just retired, so none is left to disclose (x6-6).
			unclassifiedCalls.length = 0;
			validationCommands.clear();
		}
		settleRan(checkedAfterOwnMutation);
		sequence += 1;
		// One run of a check settles every name it stands under: the outcomes earlier spellings of it left are re-filed, so a
		// green `npm test` settles a red `verify test` and a red `npm test` replaces `npm run test`'s green.
		const settleOutcomes = (keys: ReadonlyArray<string>) => {
			const identity = reading.identity ?? keys[0];
			const names = [...keys, ...[...outcomeIdentity].flatMap(([key, ran]) => (ran === identity ? [key] : []))];
			for (const [check, aliases] of notRunAliases) {
				if (!names.some((key) => aliases.has(key) || aliases.has(`${ToolNames.Verify} ${key}`))) continue;
				for (const alias of aliases) notRunChecks.delete(alias);
				notRunAliases.delete(check);
			}
			for (const key of names) {
				failedBashChecks.delete(key);
				checkOutcomes.set(key, !failed);
				outcomeSequence.set(key, sequence);
				if (validationOutcomes.has(key)) validationOutcomes.set(key, !failed);
				if (identity !== undefined) outcomeIdentity.set(key, identity);
			}
		};
		// `pytest; echo done` ran the check, but its status is echo's, so the outcome stays unknown either way.
		if (effects.validationName !== null && settled && statusAttributable()) {
			const name = effects.validationName;
			settleOutcomes([name]);
			validationOutcomes.set(name, !failed);
			if (
				failed &&
				fresh &&
				reading.shape === "pure" &&
				reading.base === cwd &&
				!reading.shell?.outsideCwd &&
				!reading.shell?.outsideLockedEnv
			) {
				const check =
					echoed === null
						? (finalListAfterPlainSteps(name) ?? name)
						: name.slice(0, readCommand(name).checkSteps[0]?.tokens.at(-1)?.end);
				failedBashChecks.set(name, observedValidationCommand(check));
			}
		}
		if (effects.proofCheck !== null && effects.proofCheck.length > 0 && settled)
			settleOutcomes([
				effects.proofCheck,
				...(reading.shellCommand !== null ? [observedValidationCommand(reading.shellCommand)] : []),
			]);
		// An unknown call that ran neither settles nor clears, so a receipt can only say a standing outcome predates it.
		// One that ran and failed is red on this tree with or without an outcome, so it is always recorded (x8-2).
		if (
			reading.verdict === "unknown" &&
			(failed ? effects.outcome === "error" : outcomeSequence.size > 0 && effects.outcome !== "blocked")
		)
			unclassifiedCalls.push({
				sequence,
				label: reading.shell === null ? effects.tool : (reading.shellCommand ?? effects.tool),
				failed,
			});
		// An opaque call that actually ran (not blocked by safety policy) may have written paths on disk
		// even when it exited non-zero (e.g. a build or `sed -i ... && false`), so it opens the write record (263f).
		recordOpaqueDowngrade(effects);
		if (failed) {
			// Keep every failed write target refused unless an allowed opaque shell call
			// actually changed the file on disk (stat fingerprint moved across the call).
			for (const target of reading.paths) {
				if (
					reading.opaque &&
					effects.outcome !== "blocked" &&
					effects.beforeStats !== undefined &&
					pathStatFingerprint(target) !== effects.beforeStats.get(target)
				) {
					continue;
				}
				failedMutationPaths.add(target);
				if (reading.shell === null && effects.outcome !== "blocked") failedWrites.set(target, pathStatFingerprint(target));
			}
			return;
		}
		if (
			mutation &&
			options.onWorkspaceChange !== undefined &&
			callChangesTree(effects.tool, effects.args, cwd, {
				...(options.env !== undefined ? { env: options.env } : {}),
				...(options.scratchRoots !== undefined ? { scratchRoots: options.scratchRoots } : {}),
				gitHelpers,
			})
		)
			options.onWorkspaceChange(runToolCallId);
		for (const target of reading.paths) {
			mutatedPaths.add(target);
			failedWrites.delete(target);
		}
		if (effects.readPath !== null && effects.outcome === "ok") readPaths.add(effects.readPath);
		if (fresh && statusAttributable() && reading.shell?.outsideCwd !== true && reading.shell?.outsideLockedEnv !== true)
			for (const command of effects.validationCommands) validationCommands.add(command);
		const checkedRevision = (callRevision ?? effects.mutationRevision) + (checkedAfterOwnMutation ? 1 : 0);
		const recordVerificationCommand = (cmd: string): void => {
			const prev = verificationCommandRevisions.get(cmd);
			if (prev === undefined || checkedRevision > prev) verificationCommandRevisions.set(cmd, checkedRevision);
		};
		if (effects.tool === ToolNames.Bash && reading.shellCommand !== null) {
			const split = splitGroundingBashChecks(reading.shellCommand, statusAttributable());
			for (const cmd of split.attributable) recordVerificationCommand(cmd);
			for (const cmd of split.unattributable) unattributableVerificationCommands.add(cmd);
		} else if (effects.verificationCommand !== null) {
			if (statusAttributable()) recordVerificationCommand(effects.verificationCommand);
			else unattributableVerificationCommands.add(effects.verificationCommand);
		}
		if (effects.tool === ToolNames.Verify) {
			recordVerificationCommand("tool:verify");
			// The check ran its resolved command, so that command grounds as the same text run through bash would.
			const ran =
				reading.shellCommand === null || effects.outcome === "blocked" || effects.outcome === "error"
					? null
					: validationCommandOf(ToolNames.Bash, { command: reading.shellCommand }, "grounding");
			if (ran !== null) recordVerificationCommand(ran);
			if (
				effects.proofCheck !== null &&
				effects.proofCheck.length > 0 &&
				reading.shellCommand !== null &&
				effects.outcome !== "blocked" &&
				effects.outcome !== "error" &&
				callRevision !== undefined
			)
				passedVerifyRuns.set(runToolCallId, {
					check: effects.proofCheck,
					command: reading.shellCommand,
					revision: callRevision,
				});
		}
		if (reading.shellCommand !== null && effects.outcome !== "blocked" && effects.outcome !== "error")
			executedShellCommands.push(reading.shellCommand);
	};
	return {
		gitHelpers,
		started(toolCallId) {
			return pending.has(toolCallId);
		},
		start(toolCallId, toolName, args) {
			const proofCheck = toolName === ToolNames.Verify && typeof args?.check === "string" ? args.check.trim() : null;
			if (proofCheck !== null) {
				proofs.delete(proofCheck);
				latestProofCalls.set(proofCheck, toolCallId);
			}
			inFlight.set(toolCallId, { tool: toolName, revision: mutationRevision, outcome: null });
			const reading = classifyCall(toolName, args, { cwd, gitHelpers, outputTarget, declaredChecks });
			const { shell } = reading;
			// The classifier alone says whether the call ran a check; the vocabularies only name it.
			const validationCommands = receiptValidationCommands(toolName, args, reading);
			const verificationCommand = validationCommandOf(toolName, args, "grounding");
			// Every bash check settles under the classifier's name, named by a vocabulary or not, as the board files it (x6-1).
			const validationName = shell === null ? null : reading.name;
			// A listing names no check and runs none, so it is not a checking call (bt-19).
			if (reading.verdict === "check") checkingCalls.set(toolCallId, null);
			// An opaque call is tracked even when it exposed no path and no
			// command, because the fact that it ran at all is the finding.
			const readPath = readToolTargetPath(toolName, args, cwd);
			const chain = toolName === "gateway" && args?.op === "chain";
			if (
				!chain &&
				!reading.opaque &&
				readPath === null &&
				reading.paths.length === 0 &&
				validationCommands.length === 0 &&
				validationName === null &&
				verificationCommand === null
			)
				return;
			const beforeStats =
				reading.opaque && reading.paths.length > 0
					? new Map(reading.paths.map((target) => [target, pathStatFingerprint(target)] as const))
					: undefined;
			pending.set(toolCallId, {
				proofCheck,
				readPath,
				tool: toolName,
				args,
				toolCallId,
				reading,
				validationCommands,
				validationName,
				mutationRevision,
				verificationCommand,
				outcome: null,
				...(beforeStats !== undefined ? { beforeStats } : {}),
			});
		},
		finish(toolCallId, callFailed, result) {
			const effects = pending.get(toolCallId);
			pending.delete(toolCallId);
			const call = inFlight.get(toolCallId);
			inFlight.delete(toolCallId);
			const details = resultDetails(result);
			const unresolved = effects?.unresolved === true || call?.unresolved === true || details?.unresolved === true;
			if (unresolved) {
				if (effects !== undefined) {
					if (
						effects.tool === ToolNames.Bash &&
						typeof details?.backgroundId === "string" &&
						details.backgroundId.length > 0
					) {
						recordOpaqueDowngrade(effects);
						backgroundedShells.set(details.backgroundId, {
							...effects,
							mutationRevision: call?.revision ?? effects.mutationRevision,
						});
					} else if (effects.mutationRevision === mutationRevision) {
						recordNotRunAliases(effects, notRunAliases, notRunChecks);
						if (checkingCalls.has(toolCallId)) checkingCalls.set(toolCallId, "blocked");
					}
				}
				return;
			}
			// A bash call a closed pipe ended (exit 141) comes back ok, but a nonzero exit never settles a check as passed.
			const exitCode = details?.exitCode;
			const exitFailed = callFailed || (call?.tool === ToolNames.Bash && typeof exitCode === "number" && exitCode !== 0);
			// `check; echo "EXIT=$?"` exits as echo did; the status it printed is the check's, so the call is judged on it.
			const echoed = exitFailed ? null : echoedCheckExit(details);
			const failed = echoed === null ? exitFailed : echoed !== 0;
			const ranRed = (outcome: "ok" | "error" | "blocked" | null) => (failed && outcome === "ok" ? "error" : outcome);
			// A call that ran with no mutation but its own landing since it started judged the tree as it now stands.
			const settleRan = (ownMutation: boolean) => {
				if (call === undefined || (failed ? ranRed(call.outcome) !== "error" : call.outcome === "blocked")) return;
				if (call.revision + (ownMutation ? 1 : 0) !== mutationRevision) return;
				toolsRanAt.set(call.tool, mutationRevision);
				if (call.tool === ToolNames.Verify) verifyCallsRanAt.set(toolCallId, mutationRevision);
			};
			if (
				call?.tool === ToolNames.Monitor &&
				!callFailed &&
				call.outcome !== "blocked" &&
				details?.mode === "collect-shell" &&
				details.complete === true &&
				details.shellCollected === true &&
				typeof details.batchId === "string" &&
				details.batchId.length > 0
			) {
				if (collectedShellIds.has(details.batchId)) {
					settleRan(false);
					return;
				}
				collectedShellIds.add(details.batchId);
				const parked = backgroundedShells.get(details.batchId);
				backgroundedShells.delete(details.batchId);
				const {
					echoed: collectedEchoed,
					failed: collectedFailed,
					outcome: collectedOutcome,
				} = collectedShellOutcome(details);
				let collectedEffects: PendingEffects | undefined;
				if (parked !== undefined) {
					collectedEffects = { ...parked, outcome: collectedOutcome };
					if (checkingCalls.has(parked.toolCallId)) checkingCalls.set(parked.toolCallId, collectedOutcome);
				} else if (typeof details.command === "string" && details.command.length > 0) {
					const bashArgs: Record<string, unknown> = {
						command: details.command,
						...(typeof details.cwd === "string" && details.cwd.length > 0 ? { cwd: details.cwd } : {}),
					};
					const reading = classifyCall(ToolNames.Bash, bashArgs, { cwd, gitHelpers, outputTarget, declaredChecks });
					if (reading.verdict === "check") checkingCalls.set(toolCallId, collectedOutcome);
					collectedEffects = {
						proofCheck: null,
						readPath: null,
						tool: ToolNames.Bash,
						args: bashArgs,
						toolCallId,
						reading,
						validationCommands: receiptValidationCommands(ToolNames.Bash, bashArgs, reading),
						validationName: reading.shell === null ? null : reading.name,
						mutationRevision: 0,
						verificationCommand: validationCommandOf(ToolNames.Bash, bashArgs, "grounding"),
						outcome: collectedOutcome,
					};
				}
				if (collectedEffects === undefined) {
					settleRan(false);
					return;
				}
				const startRevision = collectedEffects.mutationRevision;
				settleCallEffects(
					collectedEffects,
					collectedFailed,
					collectedOutcome,
					collectedEchoed,
					startRevision,
					toolCallId,
					result,
					(ownMutation) => {
						if (startRevision + (ownMutation ? 1 : 0) === mutationRevision) {
							toolsRanAt.set(ToolNames.Bash, mutationRevision);
						}
						if (call.revision === mutationRevision) {
							toolsRanAt.set(call.tool, mutationRevision);
						}
					},
				);
				return;
			}
			if (effects === undefined) {
				settleRan(false);
				return;
			}
			settleCallEffects(
				effects,
				failed,
				echoed === null ? effects.outcome : ranRed(effects.outcome),
				echoed,
				call?.revision,
				toolCallId,
				result,
				settleRan,
			);
		},
		checkOutcome(toolCallId, reported, unresolved) {
			const outcome = reported === "error" && unresolved === true ? "blocked" : reported;
			const effects = pending.get(toolCallId);
			if (effects !== undefined) {
				effects.outcome = outcome;
				if (unresolved === true) effects.unresolved = true;
			}
			const call = inFlight.get(toolCallId);
			if (call !== undefined) {
				call.outcome = outcome;
				if (unresolved === true) call.unresolved = true;
			}
			if (checkingCalls.has(toolCallId)) checkingCalls.set(toolCallId, outcome);
		},
		snapshot() {
			const oldestStanding = Math.min(...outcomeSequence.values());
			const currentProofs = new Map<string, ObservedProof>();
			for (const [check, entry] of proofs) {
				try {
					if (captureProofSnapshot(entry.root, entry.observed.proof.inputs) === entry.observed.snapshot)
						currentProofs.set(check, entry.observed);
				} catch {
					// Missing or unreadable inputs cannot ground a claim; the result validator names the missing evidence.
				}
			}
			// A path written after an earlier attempt was refused is written, so
			// the successful set always wins the overlap.
			return {
				proofs: currentProofs,
				mutatedPaths: new Set(mutatedPaths),
				readPaths: new Set(readPaths),
				failedMutationPaths: new Set([...failedMutationPaths].filter((target) => !mutatedPaths.has(target))),
				validationCommands: new Set(validationCommands),
				validationOutcomes: new Map(validationOutcomes),
				...(failedBashChecks.size ? { failedBashChecks: new Map(failedBashChecks) } : {}),
				checkOutcomes: new Map(checkOutcomes),
				notRunChecks: new Set([...notRunChecks].filter((key) => !checkOutcomes.has(key))),
				mutationObserved: mutationRevision > 0,
				checksAllBlocked: checkingCalls.size > 0 && [...checkingCalls.values()].every((outcome) => outcome === "blocked"),
				verificationCommands: new Set(verificationCommandRevisions.keys()),
				unattributableVerificationCommands: new Set(unattributableVerificationCommands),
				writeRecordComplete: writeRecordDowngrades.size === 0,
				writeRecordDowngrades: [...writeRecordDowngrades.values()].map((entry) => ({ ...entry })),
				executedShellCommands: [...executedShellCommands],
				unclassifiedAfterLastCheck: unclassifiedCalls
					.filter((call) => call.failed || call.sequence > oldestStanding)
					.map((call) => call.label),
				unclassifiedFailed: unclassifiedCalls.filter((call) => call.failed).map((call) => call.label),
				failedWrites: [...failedWrites.keys()].filter((file) => pathStatFingerprint(file) === failedWrites.get(file)),
			};
		},
		checkFreshness() {
			const current = (ranAt: ReadonlyMap<string, number>) =>
				new Set([...ranAt].filter(([, revision]) => revision === mutationRevision).map(([key]) => key));
			const editedAfter = (revision: number): string[] => {
				const edited = new Set<string>();
				for (const [rev, paths] of mutationPathsByRevision) {
					if (rev <= revision) continue;
					for (const p of paths) edited.add((path.relative(cwd, p) || p).replace(/\\/gu, "/"));
				}
				return [...edited].sort();
			};
			const staleVerifyRuns = [...passedVerifyRuns.values()]
				.filter((run) => run.revision < mutationRevision)
				.map(({ check, command, revision }) => ({ check, command, editedAfter: editedAfter(revision) }));
			const staleVerificationCommands = [...verificationCommandRevisions]
				.filter(([, revision]) => revision < mutationRevision)
				.map(([command, revision]) => ({ command, editedAfter: editedAfter(revision) }));
			return {
				mutationObserved: mutationRevision > 0,
				passRetired,
				verifyCalls: current(verifyCallsRanAt),
				tools: current(toolsRanAt),
				verifyRuns: [...passedVerifyRuns.values()]
					.filter((run) => run.revision === mutationRevision)
					.map(({ check, command }) => ({ check, command })),
				verificationCommands: current(verificationCommandRevisions),
				...(staleVerifyRuns.length > 0 ? { staleVerifyRuns } : {}),
				...(staleVerificationCommands.length > 0 ? { staleVerificationCommands } : {}),
			};
		},
	};
}

/** The engine tool events a run's effects are folded from, as either process sees them. */
interface ToolExecutionEffectEvent {
	type: string;
	toolCallId?: unknown;
	toolName?: unknown;
	tool?: unknown;
	args?: unknown;
	result?: unknown;
	isError?: unknown;
}

/**
 * Fold one engine tool event into a run's effects, identically in the worker
 * and in the orchestrator's copy of the worker stream. A gateway op=call counts
 * as the capability it ran. A chain counts as each settled, admitted child under
 * `<call id>:<step id>`, judged by that child's own admission outcome; planned,
 * pending and unresolved steps never ran and count for nothing.
 */
export function recordToolExecutionEffects(recorder: RunEffectsRecorder, event: ToolExecutionEffectEvent): void {
	if (typeof event.toolCallId !== "string" || event.toolCallId.length === 0) return;
	const toolCallId = event.toolCallId;
	if (event.type === "tool_execution_start") {
		const toolName =
			typeof event.toolName === "string" ? event.toolName : typeof event.tool === "string" ? event.tool : null;
		if (toolName === null) return;
		const call = effectiveToolCall(toolName, event.args);
		recorder.start(toolCallId, call.toolName, call.args);
		return;
	}
	if (event.type !== "tool_execution_end") return;
	for (const child of recorder.started(toolCallId) ? gatewayChainReceipts(String(event.toolName), event.result) : []) {
		const id = `${toolCallId}:${child.id}`;
		recorder.start(id, child.capability, child.args);
		recorder.checkOutcome(id, child.admission.outcome, child.admission.unresolved);
		recorder.finish(id, child.admission.outcome !== "ok", child.result);
	}
	// A structured refusal comes back as an error result with an "error" outcome,
	// such as a gateway capability off the run's surface, but nothing ran.
	if (isRefusalToolResultError(event.result)) recorder.checkOutcome(toolCallId, "blocked");
	recorder.finish(toolCallId, event.isError === true, event.result);
}
