// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { access, constants, lstat, open, realpath, stat } from "node:fs/promises";
import path from "node:path";
import { bashSecretValues } from "../core/bash-exec.js";
import { bashShellEnvironment, bashShellPath, missingBashOrGit } from "../core/bash-shell.js";
import { formatElapsed } from "../core/format-time.js";
import { isSameOrDescendant } from "../core/path-containment.js";
import {
	assertRunRecordIntact,
	captureFileRef,
	captureOutputRef,
	createRunRecord,
	observeFileHash,
	RUN_RECORDS_DEFAULT_KEEP,
	type RunFileRef,
	type RunManifest,
	type RunOutcome,
	type RunOutputRef,
	type RunRecordPaths,
	sweepRunRecords,
	workspaceRelativePath,
	writeRunManifest,
} from "../core/run-records.js";
import {
	createRetainedStreamWindow,
	resolveSafeCwd,
	runCommandVector,
	SAFE_EXEC_GROUP_TEARDOWN_BOUND_MS,
	type SafeCommandResult,
} from "../core/safe-exec.js";
import { egressResultNote } from "../core/sandbox/egress/bridge.js";
import { knownSecretValues } from "../core/sandbox/env-scrub.js";
import { mainSandboxWriteHint } from "../core/sandbox/main-session.js";
import { storeReadRoots, validateBlobName, validateTagName } from "../core/store-paths.js";
import type { StoreBackend } from "../domains/store/backend.js";
import { CommandOutputMask, maskCommandOutput } from "../lib/output-mask/output-mask.js";
import { findExecutableOnPath, resolvePython3Command } from "../lib/programs/resolve.js";
import { isSecretArgKey } from "../lib/secrets/redaction.js";
import type { BuiltinToolSurface } from "./builtin-tool-catalog.js";
import { runScriptCwd } from "./path-utils.js";
import {
	ENV_KEY_PATTERN,
	isInterpreter,
	parseStringArray,
	prepareRunScriptArguments,
	RUN_SCRIPT_CAPS,
	RUN_SCRIPT_DEFAULT_INTERPRETER_ARGS,
	RUN_SCRIPT_INTERPRETERS,
	type RunScriptInterpreter,
	runScriptToolSurface,
} from "./run-script-surface.js";
import type { ToolResult } from "./tool-spec.js";
import { formatSize } from "./truncate.js";
import { byteLength } from "./truncate-utf8.js";

export type { RunScriptInterpreter };

/**
 * The run_script tool: observable scientific processing. One explicit
 * interpreter runs one script from the workspace with explicit arguments and
 * working directory. The complete stdout and stderr stream to log files under
 * `.pancode/runs/<runId>/`, a manifest records what ran (script hash,
 * argv, cwd, declared environment keys, timing, outcome, declared inputs and
 * outputs with their observed state), and the model receives a bounded
 * summary with the tails of both streams. Nothing is installed, retried, or
 * changed in the environment beyond the declared variables and the recorded
 * interpreter defaults.
 *
 * Declared inputs and outputs are provenance, not isolation: they say what the
 * caller expected the script to read and write so the result can report what
 * actually appeared. The safety policy still admits the run as a shell
 * execution through the `safetyCall` projection, and the operating system is
 * the only thing bounding what the script itself touches.
 */

// Non-interactive bash sources BASH_ENV before the script admission read, and
// the last three are PanCode's own controls, which the runner sets from live state.
const RUN_SCRIPT_RESERVED_ENV_KEYS: ReadonlySet<string> = new Set([
	"BASH_ENV",
	"CDPATH",
	"PANCODE_INTERACTIVE",
	"PANCODE_AUTONOMY_CEILING",
	"PANCODE_YOLO_CONFINEMENT",
]);

/** An input that is a blob of this project's store: declared as `<tag>:<blob>`, or as a path under a store read root. */
type StoreInput = { kind: "ref"; tag: string; blob: string } | { kind: "path"; realPath: string };

interface DeclaredRef {
	/** The argument exactly as declared. */
	declared: string;
	/** Workspace-relative rendering for the manifest and the result. */
	relative: string;
	/** `inputs[<n>]` as declared, for messages. */
	location: string;
	store?: StoreInput;
}

interface RunScriptRequest {
	/** The canonical (symlink-resolved) workspace root every later path is confined to and rendered against. */
	workspaceRoot: string;
	interpreter: RunScriptInterpreter;
	interpreterPath: string;
	interpreterArgs: string[];
	scriptDeclared: string;
	scriptRelative: string;
	scriptRealPath: string;
	scriptBytes: number;
	args: string[];
	cwdRelative: string;
	cwdExecution: string;
	timeoutMs: number;
	inputs: DeclaredRef[];
	outputs: DeclaredRef[];
	env: Record<string, string>;
}

type Validation = { ok: true; request: RunScriptRequest } | { ok: false; message: string };

function invalid(message: string): Validation {
	return { ok: false, message: `run_script: ${message}` };
}

function validateArgVector(value: unknown, field: string): string[] | string {
	const entries = parseStringArray(value);
	if (entries === null) return `${field} must be an array of strings`;
	if (entries.length > RUN_SCRIPT_CAPS.argEntries) {
		return `${field} exceeds the ${RUN_SCRIPT_CAPS.argEntries}-entry cap`;
	}
	for (const [index, entry] of entries.entries()) {
		if (entry.includes("\0")) return `${field}[${index}] must not contain a NUL byte`;
		if (byteLength(entry) > RUN_SCRIPT_CAPS.argBytes) {
			return `${field}[${index}] exceeds the ${RUN_SCRIPT_CAPS.argBytes}-byte cap`;
		}
	}
	return entries;
}

/** The canonical path of an absolute entry inside one of this project's store read roots, else null. */
async function storeReadRootPath(workspaceRoot: string, entry: string): Promise<string | null> {
	let real: string;
	try {
		real = await realpath(entry);
	} catch {
		return null;
	}
	for (const root of storeReadRoots(workspaceRoot)) {
		try {
			const realRoot = await realpath(root);
			if (real !== realRoot && isSameOrDescendant(real, realRoot)) return real;
		} catch {
			// A read root that does not exist holds nothing.
		}
	}
	return null;
}

/** `<tag>:<blob>` split at the first `:`, unless the workspace holds an entry of that exact name. */
async function storeRefShape(workspaceRoot: string, entry: string): Promise<{ tag: string; blob: string } | null> {
	const colon = entry.indexOf(":");
	if (colon <= 0) return null;
	const tag = entry.slice(0, colon);
	const blob = entry.slice(colon + 1);
	if (validateTagName(tag) !== null || validateBlobName(blob) !== null) return null;
	try {
		await lstat(path.resolve(workspaceRoot, entry));
		return null;
	} catch {
		return { tag, blob };
	}
}

async function validateDeclaredRefs(
	value: unknown,
	field: string,
	workspaceRoot: string,
	acceptStore = false,
): Promise<DeclaredRef[] | string> {
	const entries = parseStringArray(value);
	if (entries === null) return `${field} must be an array of workspace-relative path strings`;
	if (entries.length > RUN_SCRIPT_CAPS.declaredRefs) {
		return `${field} exceeds the ${RUN_SCRIPT_CAPS.declaredRefs}-entry cap`;
	}
	const refs: DeclaredRef[] = [];
	const seen = new Set<string>();
	for (const [index, entry] of entries.entries()) {
		const location = `${field}[${index}]`;
		if (entry.trim().length === 0) return `${location} must be a non-empty path`;
		if (entry.includes("\0")) return `${location} must not contain a NUL byte`;
		if (path.isAbsolute(entry) || path.win32.isAbsolute(entry)) {
			const realPath = acceptStore ? await storeReadRootPath(workspaceRoot, entry) : null;
			if (realPath === null) {
				return acceptStore
					? `${location} must be workspace-relative or a store blob; absolute path '${entry}' is not allowed`
					: `${location} must be workspace-relative; absolute path '${entry}' is not allowed`;
			}
			if (seen.has(realPath)) continue;
			seen.add(realPath);
			refs.push({ declared: entry, relative: entry, location, store: { kind: "path", realPath } });
			continue;
		}
		const ref = acceptStore ? await storeRefShape(workspaceRoot, entry) : null;
		if (ref !== null) {
			if (seen.has(`${ref.tag}:${ref.blob}`)) continue;
			seen.add(`${ref.tag}:${ref.blob}`);
			refs.push({ declared: entry, relative: entry, location, store: { kind: "ref", ...ref } });
			continue;
		}
		const relative = workspaceRelativePath(workspaceRoot, entry);
		if (relative === null) return `${location} escapes the workspace root: '${entry}'`;
		if (seen.has(relative)) continue;
		seen.add(relative);
		refs.push({ declared: entry, relative, location });
	}
	return refs;
}

function validateEnv(value: unknown): Record<string, string> | string {
	if (value === undefined || value === null) return {};
	if (typeof value !== "object" || Array.isArray(value)) return "env must be an object of string values";
	const entries = Object.entries(value as Record<string, unknown>);
	if (entries.length > RUN_SCRIPT_CAPS.envEntries) return `env exceeds the ${RUN_SCRIPT_CAPS.envEntries}-entry cap`;
	const env: Record<string, string> = {};
	for (const [key, raw] of entries) {
		if (!ENV_KEY_PATTERN.test(key)) return `env key '${key}' must match /^[A-Z_][A-Z0-9_]*$/`;
		if (RUN_SCRIPT_RESERVED_ENV_KEYS.has(key)) return `env.${key} is set by PanCode and cannot be declared`;
		if (typeof raw !== "string") return `env.${key} must be a string`;
		if (raw.includes("\0")) return `env.${key} must not contain a NUL byte`;
		if (byteLength(raw) > RUN_SCRIPT_CAPS.envValueBytes) {
			return `env.${key} exceeds the ${RUN_SCRIPT_CAPS.envValueBytes}-byte cap`;
		}
		env[key] = raw;
	}
	return env;
}

/**
 * Workspace `.venv` Python, matching `src/tools/verify/toolchain.ts` so `run_script`
 * runs against a uv/venv project's dependencies instead of a bare system interpreter.
 * Keeps the `.venv` path unresolved so Python finds `pyvenv.cfg` beside `argv[0]`.
 */
async function resolveWorkspaceVenvPython(
	workspaceRoot: string,
	platform: NodeJS.Platform = process.platform,
): Promise<string | null> {
	const venvDir = path.join(workspaceRoot, ".venv");
	try {
		if (!(await lstat(venvDir)).isDirectory()) return null;
	} catch {
		return null;
	}
	const candidates =
		platform === "win32"
			? [path.join(venvDir, "Scripts", "python.exe")]
			: [path.join(venvDir, "bin", "python"), path.join(venvDir, "bin", "python3")];
	for (const candidate of candidates) {
		try {
			const info = await stat(candidate);
			if (!info.isFile()) continue;
			if (platform === "win32") {
				if (info.size > 0) return candidate;
			} else {
				await access(candidate, constants.X_OK);
				return candidate;
			}
		} catch {
			// Missing or non-executable candidate falls through to the next entry or PATH.
		}
	}
	return null;
}

/** The PATH, with Git Bash's own programs first, that a script run by that bash needs; the plain one for any other. */
function bashToolPath(interpreterPath: string): Record<string, string> {
	const env = bashShellEnvironment(interpreterPath, { PATH: process.env.PATH });
	return Object.fromEntries(Object.entries(env).filter((entry): entry is [string, string] => entry[1] !== undefined));
}

async function validateRequest(
	args: Record<string, unknown>,
	workspaceRoot: string,
	outsideAllowed: boolean,
): Promise<Validation> {
	const interpreterArg = typeof args.interpreter === "string" ? args.interpreter.trim() : "";
	if (interpreterArg.length === 0) return invalid("missing interpreter argument");
	if (!isInterpreter(interpreterArg)) {
		return invalid(
			`interpreter must be one of ${RUN_SCRIPT_INTERPRETERS.join(", ")}; got '${interpreterArg}'. Paths and other executables are not accepted.`,
		);
	}
	const interpreter = interpreterArg;
	// One root for everything that follows. The configured root may reach the
	// workspace through a symbolic link; confinement checks and the runner's
	// own cwd check compare canonical paths, so the root must be canonical too.
	let realRoot: string;
	try {
		realRoot = await realpath(workspaceRoot);
	} catch (error) {
		return invalid(`workspace root cannot be resolved (${error instanceof Error ? error.message : String(error)})`);
	}
	const resolvedInterpreter =
		interpreter === "python" || interpreter === "python3"
			? await (async () => {
					const venvPython = await resolveWorkspaceVenvPython(realRoot);
					if (venvPython !== null) return { file: venvPython, prefixArgs: [] };
					if (interpreter === "python3") return resolvePython3Command();
					const found = findExecutableOnPath(interpreter);
					return found === null ? null : { file: found, prefixArgs: [] };
				})()
			: (() => {
					// `bash` on a Windows PATH is the WSL launcher, which runs the script in another system.
					const gitBash = process.platform === "win32" && /^(?:ba)?sh$/u.test(interpreter);
					const bash = gitBash ? bashShellPath() : null;
					const found = !gitBash
						? findExecutableOnPath(interpreter)
						: bash && path.join(path.dirname(bash), `${interpreter}.exe`);
					return found === null ? null : { file: found, prefixArgs: [] };
				})();
	if (resolvedInterpreter === null) {
		const why = /^(?:ba)?sh$/u.test(interpreter) ? missingBashOrGit() : null;
		return invalid(`interpreter '${interpreter}' was not found on PATH${why === null ? "" : `: ${why}`}`);
	}
	const interpreterPath = resolvedInterpreter.file;

	const scriptArg = typeof args.script === "string" ? args.script.trim() : "";
	if (scriptArg.length === 0) return invalid("missing script argument");
	if (scriptArg.includes("\0")) return invalid("script must not contain a NUL byte");
	const scriptAbsolute = path.isAbsolute(scriptArg) ? path.resolve(scriptArg) : path.resolve(realRoot, scriptArg);
	let scriptRealPath: string;
	let scriptBytes: number;
	try {
		scriptRealPath = await realpath(scriptAbsolute);
		const info = await stat(scriptRealPath);
		if (!info.isFile()) return invalid(`script is not a regular file: ${scriptArg}`);
		scriptBytes = info.size;
	} catch (error) {
		const code = (error as NodeJS.ErrnoException | undefined)?.code;
		if (code === "ENOENT") return invalid(`script not found: ${scriptArg}`);
		return invalid(`script cannot be resolved: ${error instanceof Error ? error.message : String(error)}`);
	}
	// The main session at yolo was admitted to run a script and a cwd outside
	// the workspace after the net scanned the script (#419).
	if (!outsideAllowed && !isSameOrDescendant(scriptRealPath, realRoot)) {
		return invalid(`script resolves outside the workspace root: ${scriptArg} -> ${scriptRealPath}`);
	}
	const scriptRelative = workspaceRelativePath(realRoot, scriptRealPath) ?? scriptArg;

	const scriptArgs = validateArgVector(args.args, "args");
	if (typeof scriptArgs === "string") return invalid(scriptArgs);
	let interpreterArgs: string[];
	if (args.interpreter_args === undefined || args.interpreter_args === null) {
		interpreterArgs = [...resolvedInterpreter.prefixArgs, ...RUN_SCRIPT_DEFAULT_INTERPRETER_ARGS[interpreter]];
	} else {
		const explicit = validateArgVector(args.interpreter_args, "interpreter_args");
		if (typeof explicit === "string") return invalid(explicit);
		interpreterArgs = [...resolvedInterpreter.prefixArgs, ...explicit];
	}

	const cwdArg = runScriptCwd(args.cwd);
	let cwdExecution: string;
	try {
		const resolved =
			outsideAllowed && cwdArg !== undefined ? path.resolve(realRoot, cwdArg) : resolveSafeCwd(cwdArg, realRoot);
		const info = await stat(resolved);
		if (!info.isDirectory()) return invalid(`cwd is not a directory: ${cwdArg ?? "."}`);
		cwdExecution = await realpath(resolved);
		if (!outsideAllowed && !isSameOrDescendant(cwdExecution, realRoot)) {
			return invalid(`cwd escapes the workspace root through a symbolic link: ${cwdArg ?? "."}`);
		}
	} catch (error) {
		const message = error instanceof Error ? error.message : String(error);
		if (message.includes("escapes workspace root")) return invalid(`cwd escapes the workspace root: ${cwdArg ?? "."}`);
		return invalid(`cwd cannot be resolved: ${cwdArg ?? "."} (${message})`);
	}
	const cwdRelative = workspaceRelativePath(realRoot, cwdExecution) ?? cwdExecution;

	// A fractional value would floor to zero, which the runner reads as no
	// limit at all; only whole milliseconds from 1 up are accepted.
	let timeoutMs: number = RUN_SCRIPT_CAPS.defaultTimeoutMs;
	if (args.timeout_ms !== undefined && args.timeout_ms !== null) {
		if (typeof args.timeout_ms !== "number" || !Number.isInteger(args.timeout_ms) || args.timeout_ms < 1) {
			return invalid("timeout_ms must be a positive integer number of milliseconds");
		}
		timeoutMs = Math.min(Math.max(1, args.timeout_ms), RUN_SCRIPT_CAPS.maxTimeoutMs);
	}

	const inputs = await validateDeclaredRefs(args.inputs, "inputs", realRoot, true);
	if (typeof inputs === "string") return invalid(inputs);
	const outputs = await validateDeclaredRefs(args.outputs, "outputs", realRoot);
	if (typeof outputs === "string") return invalid(outputs);
	const env = validateEnv(args.env);
	if (typeof env === "string") return invalid(env);

	return {
		ok: true,
		request: {
			workspaceRoot: realRoot,
			interpreter,
			interpreterPath,
			interpreterArgs,
			scriptDeclared: scriptArg,
			scriptRelative,
			scriptRealPath,
			scriptBytes,
			args: scriptArgs,
			cwdRelative,
			cwdExecution,
			timeoutMs,
			inputs,
			outputs,
			env,
		},
	};
}

interface RunScriptProgressController {
	/** Publish the initial snapshot. */
	start(): void;
	/** Fold one chunk of a stream into the live tails and schedule a bounded update. */
	append(target: "stdout" | "stderr", chunk: Buffer): void;
	/** Publish the final snapshot when one is pending and stop scheduling. */
	settle(): void;
}

interface RunScriptProgressInput {
	onUpdate: (partial: ToolResult) => void;
	/** One line naming the run, for example `python3 -u scripts/fit.py`. */
	label: string;
	/** Masks known credential values in each tail before it is shown. */
	mask?: (text: string) => string;
}

/**
 * Live progress for a running script: elapsed time, exact byte counts, and
 * the last few kilobytes of each stream, separately. Snapshots are advisory
 * and throttled; the terminal result never depends on them.
 */
function createRunScriptProgressController(input: RunScriptProgressInput): RunScriptProgressController {
	const throttleMs = RUN_SCRIPT_CAPS.progressThrottleMs;
	const stdoutTail = createRetainedStreamWindow(0, RUN_SCRIPT_CAPS.progressTailBytes);
	const stderrTail = createRetainedStreamWindow(0, RUN_SCRIPT_CAPS.progressTailBytes);
	let phase: "idle" | "active" | "settled" = "idle";
	let startedAt = 0;
	let lastEmitAt = Number.NEGATIVE_INFINITY;
	let dirty = false;
	let timer: ReturnType<typeof setTimeout> | null = null;

	const mask = input.mask ?? ((text: string) => text);
	const snapshot = (): ToolResult => {
		const elapsedMs = Math.max(0, performance.now() - startedAt);
		const out = stdoutTail.render();
		const err = stderrTail.render();
		const outText = mask(out.text);
		const errText = mask(err.text);
		const lines = [
			`run_script: running ${input.label} (${formatElapsed(elapsedMs)} elapsed)`,
			`stdout: ${out.totalBytes} bytes | stderr: ${err.totalBytes} bytes`,
			"--- stdout tail ---",
			outText.length > 0 ? outText : "(no output yet)",
			"--- stderr tail ---",
			errText.length > 0 ? errText : "(no output yet)",
		];
		return {
			kind: "ok",
			output: lines.join("\n"),
			details: { progress: { elapsedMs, stdoutBytes: out.totalBytes, stderrBytes: err.totalBytes } },
		};
	};

	const emit = (): void => {
		if (!dirty) return;
		dirty = false;
		lastEmitAt = performance.now();
		try {
			input.onUpdate(snapshot());
		} catch {
			// Rendering progress is advisory and must never change the run.
		}
	};

	const clearTimer = (): void => {
		if (timer === null) return;
		clearTimeout(timer);
		timer = null;
	};

	const schedule = (): void => {
		if (phase !== "active") return;
		dirty = true;
		const delay = throttleMs - (performance.now() - lastEmitAt);
		if (delay <= 0) {
			clearTimer();
			emit();
			return;
		}
		timer ??= setTimeout(() => {
			timer = null;
			// A timer the event loop already queued can still fire after
			// clearTimeout; the phase check makes that callback inert.
			if (phase === "active") emit();
		}, delay);
	};

	return {
		start() {
			if (phase !== "idle") return;
			phase = "active";
			startedAt = performance.now();
			dirty = true;
			emit();
		},
		append(target, chunk) {
			if (phase !== "active") return;
			(target === "stdout" ? stdoutTail : stderrTail).append(chunk);
			schedule();
		},
		settle() {
			if (phase !== "active") return;
			clearTimer();
			emit();
			phase = "settled";
		},
	};
}

function classifyOutcome(result: {
	aborted: boolean;
	timedOut: boolean;
	exitCode: number | null;
	signal: string | null;
	sinkError?: string;
	cleanupIncomplete?: boolean;
	pipeDrainIncomplete?: boolean;
	leaderExit?: { code: number | null; signal: NodeJS.Signals | null } | null;
}): RunOutcome {
	if (result.aborted) return "aborted";
	if (result.timedOut) return "timed-out";
	if (result.pipeDrainIncomplete) return "pipe-drain-incomplete";
	if (result.sinkError !== undefined) return "failed";
	if (result.exitCode === null && result.signal === null) return "spawn-failed";
	if (result.cleanupIncomplete && result.leaderExit?.code === 0) return "cleanup-incomplete";
	if (result.exitCode !== 0) return "failed";
	// The script exited 0, but the run is only over when its process group is
	// gone; survivors after SIGKILL and the bounded wait make it unsuccessful.
	return result.cleanupIncomplete === true ? "cleanup-incomplete" : "succeeded";
}

/**
 * The result shape for a runner that threw or rejected instead of resolving:
 * no process outcome exists, so the run is recorded as never started, with
 * whatever bytes reached the logs before the failure.
 */
function runnerFailureResult(
	file: string,
	args: string[],
	cwd: string,
	startedAt: Date,
	startedMono: number,
	written: { stdout: number; stderr: number },
	aborted: boolean,
): SafeCommandResult {
	return {
		file,
		args,
		cwd,
		stdout: "",
		stderr: "",
		exitCode: null,
		signal: null,
		aborted,
		timedOut: false,
		outputCapped: false,
		durationMs: Math.max(0, Math.round(performance.now() - startedMono)),
		startedAt: startedAt.getTime(),
		stdoutBytes: written.stdout,
		stderrBytes: written.stderr,
		stdoutRetained: written.stdout === 0,
		stderrRetained: written.stderr === 0,
		descendantsCleaned: false,
		cleanupIncomplete: false,
		failure: null,
	};
}

function streamLine(
	name: "stdout" | "stderr",
	bytes: number,
	retained: boolean,
	logRelative: string,
	tailBytes: number,
): string {
	if (bytes === 0) return `${name}: 0 bytes (empty)`;
	if (retained) return `${name}: ${bytes} bytes (complete below)`;
	return `${name}: ${bytes} bytes (last ${formatSize(tailBytes)} below; full log: ${logRelative})`;
}

function refsTable(heading: string, refs: ReadonlyArray<RunFileRef | RunOutputRef>): string[] {
	if (refs.length === 0) return [];
	const lines = [`${heading}:`];
	for (const ref of refs) {
		const status = "status" in ref ? ref.status : ref.exists ? "present" : "absent";
		const size = ref.bytes === undefined ? "" : ` ${ref.bytes} bytes`;
		const omission = ref.hashOmitted === undefined ? "" : ` (hash omitted: ${ref.hashOmitted})`;
		const name = ref.store === undefined ? ref.path : `${ref.store.tag}:${ref.store.blob} -> ${ref.path}`;
		lines.push(`  ${name}  ${status}${size}${omission}`);
	}
	return lines;
}

interface ResolvedStoreInput {
	/** The readable path the script is given. */
	path: string;
	tag: string;
	blob: string;
}

/**
 * The readable path and blob of each store input, by position in `inputs`, or a message naming the first one that
 * does not resolve. `<tag>:<blob>` resolves the way `store get` does; a path under a store read root must name a blob.
 */
async function resolveStoreInputs(
	request: RunScriptRequest,
	signal: AbortSignal | undefined,
): Promise<Array<ResolvedStoreInput | null> | string> {
	const resolved: Array<ResolvedStoreInput | null> = request.inputs.map(() => null);
	if (!request.inputs.some((input) => input.store !== undefined)) return resolved;
	const { openStoreBackend, StoreRefusal } = await import("../domains/store/index.js");
	const { storeBlobRefOfPath } = await import("../domains/store/provenance.js");
	const refusal = (error: unknown): string =>
		error instanceof StoreRefusal
			? `${error.reason}: ${error.message}`
			: error instanceof Error
				? error.message
				: String(error);
	let backend: StoreBackend;
	try {
		backend = await openStoreBackend(request.workspaceRoot);
	} catch (error) {
		return `the store cannot be opened for the declared store inputs (${refusal(error)})`;
	}
	for (const [index, input] of request.inputs.entries()) {
		const store = input.store;
		if (store === undefined) continue;
		if (store.kind === "path") {
			const ref = await storeBlobRefOfPath(backend, store.realPath).catch(() => null);
			if (ref === null)
				return `${input.location} '${input.declared}' is in the store's files but names no blob of this project`;
			resolved[index] = { path: input.declared, ...ref };
			continue;
		}
		try {
			const got = await backend.getBlobAsPath(store.tag, store.blob, signal);
			resolved[index] = { path: got.path, tag: store.tag, blob: store.blob };
		} catch (error) {
			if (error instanceof StoreRefusal && error.reason === "not-found") {
				return `${input.location} names ${store.tag}:${store.blob}, which is not in the store`;
			}
			return `${input.location} names ${store.tag}:${store.blob}, which cannot be read (${refusal(error)})`;
		}
	}
	return resolved;
}

/**
 * The retained window already holds at most `resultTailBytes` of the stream
 * plus its own omission marker, so the text goes out as rendered: cutting it
 * again from the front would drop the stream's final bytes, which are the
 * ones a tail exists to show.
 */
function tailSection(name: "stdout" | "stderr", text: string): string[] {
	return [`--- ${name} tail ---`, text.length > 0 ? text : "(empty)"];
}

interface RunScriptToolDeps {
	/** The workspace root every path resolves against; defaults to the process working directory. */
	getWorkspaceRoot?: () => string;
}

/** Backpressure ceiling per run_script log stream: pauses the child pipe once this many bytes await disk. */
const LOG_STREAM_HIGH_WATER_MARK = 256 * 1024;

/**
 * Buffered async writer for one run log backed by a WriteStream. Returns a
 * drain Promise once buffered bytes cross `LOG_STREAM_HIGH_WATER_MARK` so the
 * runner pauses the child pipe for backpressure, notifies the run on write
 * errors so the child stops, and flushes all buffered bytes plus the final
 * masked tail before closing the descriptor.
 */
interface AsyncLog {
	write(chunk: Buffer): void | Promise<void>;
	finish(tail: Buffer): Promise<void>;
}

async function openLog(filePath: string, onWriteError: (message: string) => void): Promise<AsyncLog> {
	const handle = await open(filePath, "w");
	const stream = handle.createWriteStream({ highWaterMark: LOG_STREAM_HIGH_WATER_MARK });
	let writeError: string | null = null;
	stream.on("error", (error) => {
		if (writeError === null) writeError = error instanceof Error ? error.message : String(error);
		onWriteError(writeError);
	});
	return {
		write(chunk: Buffer): void | Promise<void> {
			if (writeError !== null) throw new Error(writeError);
			if (chunk.byteLength === 0 || stream.destroyed) return;
			if (stream.write(chunk) || stream.destroyed || stream.closed) return;
			return new Promise<void>((resolve) => {
				const done = (): void => {
					stream.off("drain", done);
					stream.off("error", done);
					stream.off("close", done);
					resolve();
				};
				stream.once("drain", done);
				stream.once("error", done);
				stream.once("close", done);
			});
		},
		finish(tail: Buffer): Promise<void> {
			if (stream.closed) return Promise.resolve();
			return new Promise<void>((resolve) => {
				stream.once("close", () => resolve());
				if (stream.destroyed) return;
				if (writeError === null && tail.byteLength > 0) stream.end(tail);
				else stream.end();
			});
		},
	};
}

async function openLogs(
	paths: RunRecordPaths,
	onWriteError: (message: string) => void,
): Promise<{ stdout: AsyncLog; stderr: AsyncLog }> {
	assertRunRecordIntact(paths);
	const stdout = await openLog(paths.stdoutPath, onWriteError);
	try {
		return { stdout, stderr: await openLog(paths.stderrPath, onWriteError) };
	} catch (error) {
		await stdout.finish(Buffer.alloc(0));
		throw error;
	}
}

/**
 * The log masking for one stream. Bytes are read one character each (latin1), so every byte the mask does not replace is
 * written back exactly, whatever encoding the script printed in. Known values are matched as their UTF-8 bytes.
 */
class ByteLogMask {
	private readonly mask: CommandOutputMask;

	constructor(secrets: readonly string[]) {
		this.mask = new CommandOutputMask(secrets.map((value) => Buffer.from(value, "utf8").toString("latin1")));
	}

	push(chunk: Buffer): Buffer {
		return Buffer.from(this.mask.push(chunk.toString("latin1")), "latin1");
	}

	end(ending: "complete" | "cut-off"): Buffer {
		return Buffer.from(this.mask.end(ending), "latin1");
	}
}

const RUN_SCRIPT_URGENT_MAIL_STOP_STATUS =
	"run_script: stopped for urgent creator/operator mail; output may be partial; read the steer before retrying";
const RUN_SCRIPT_URGENT_MAIL_NOT_STARTED_STATUS =
	"run_script: not started because urgent creator/operator mail is waiting; read the steer before retrying";

export function createRunScriptTool(deps: RunScriptToolDeps = {}): BuiltinToolSurface {
	const getWorkspaceRoot = deps.getWorkspaceRoot ?? (() => process.cwd());
	return {
		...runScriptToolSurface,
		async run(rawArgs, options): Promise<ToolResult> {
			const args = prepareRunScriptArguments(rawArgs);
			// The operator's yolo (#419) and a contained call run a script or a cwd
			// outside the workspace; the sandbox bounds where a contained one writes.
			const validation = await validateRequest(
				args,
				path.resolve(getWorkspaceRoot()),
				options?.operatorYolo === true || options?.shellSandbox !== undefined,
			);
			if (!validation.ok) return { kind: "error", message: validation.message };
			const request = validation.request;
			const workspaceRoot = request.workspaceRoot;
			const signal = options?.signal;
			const commandInterrupt = options?.commandInterrupt;
			const mailAbort = new AbortController();
			let mailStopped = false;
			let detachMail = (): void => {};
			const isMailStopped = (): boolean => mailStopped && signal?.aborted !== true;
			const triggerMailStop = (): void => {
				if (mailStopped || signal?.aborted === true || mailAbort.signal.aborted) return;
				if (commandInterrupt?.pending() !== true) return;
				mailStopped = true;
				detachMail();
				mailAbort.abort();
			};
			try {
				if (commandInterrupt !== undefined && signal?.aborted !== true) {
					const unsubscribe = commandInterrupt.subscribe(triggerMailStop);
					detachMail = () => {
						unsubscribe();
						detachMail = () => {};
					};
					if (commandInterrupt.pending()) {
						triggerMailStop();
					}
				}
				const preflightSignal = signal ? AbortSignal.any([signal, mailAbort.signal]) : mailAbort.signal;
				const abortedBeforeExecution = (): ToolResult =>
					isMailStopped()
						? {
								kind: "error",
								message: RUN_SCRIPT_URGENT_MAIL_NOT_STARTED_STATUS,
								details: { outcome: "aborted", aborted: true, abortCause: "urgent-mail" },
							}
						: {
								kind: "error",
								message: "run_script: aborted before execution",
							};
				if (signal?.aborted || isMailStopped()) return abortedBeforeExecution();

				// Pre-run provenance. Reads are bounded and asynchronous, and a
				// cancellation here ends the run before any record exists.
				const scriptHash = await observeFileHash(request.scriptRealPath, request.scriptBytes, preflightSignal);
				if (scriptHash.hashOmitted === "cancelled") return abortedBeforeExecution();
				if (scriptHash.hashOmitted === "unreadable") {
					return { kind: "error", message: `run_script: script cannot be read: ${request.scriptDeclared}` };
				}
				const storeInputs = await resolveStoreInputs(request, preflightSignal);
				if (signal?.aborted || isMailStopped()) return abortedBeforeExecution();
				if (typeof storeInputs === "string") return { kind: "error", message: `run_script: ${storeInputs}` };
				const inputRefs: RunFileRef[] = [];
				for (const [index, ref] of request.inputs.entries()) {
					const store = storeInputs[index];
					if (store === null || store === undefined) {
						inputRefs.push(await captureFileRef(workspaceRoot, ref.declared, { signal: preflightSignal }));
						continue;
					}
					const { path: readPath, ...observed } = await captureFileRef(workspaceRoot, store.path, {
						signal: preflightSignal,
					});
					inputRefs.push({ path: readPath, store: { tag: store.tag, blob: store.blob }, ...observed });
				}
				// The script reads a `<tag>:<blob>` input at the path it resolved to; the manifest's argv records that path.
				const storeArgs = new Map<string, string>();
				for (const [index, ref] of request.inputs.entries()) {
					const store = storeInputs[index];
					if (ref.store?.kind === "ref" && store !== null && store !== undefined) storeArgs.set(ref.declared, store.path);
				}
				const scriptArgs = request.args.map((arg) => storeArgs.get(arg) ?? arg);
				const outputsBefore: RunFileRef[] = [];
				for (const ref of request.outputs) {
					outputsBefore.push(await captureFileRef(workspaceRoot, ref.declared, { signal: preflightSignal }));
				}
				// The same known-value masking bash output gets: credential values from the environment bash would see, the
				// credentials PanCode resolved, and any credential-named value the call itself declared for the script.
				const secrets = [
					...(await bashSecretValues(options?.shellSandbox?.env.secretNames)),
					...knownSecretValues(request.env),
				];
				if (signal?.aborted || isMailStopped()) return abortedBeforeExecution();

				let paths: RunRecordPaths;
				let logs: { stdout: AsyncLog; stderr: AsyncLog };
				const logAbort = new AbortController();
				let logWriteError: string | null = null;
				const onLogWriteError = (message: string): void => {
					if (logWriteError === null) logWriteError = message;
					if (!logAbort.signal.aborted) logAbort.abort();
				};
				try {
					paths = createRunRecord(workspaceRoot);
					logs = await openLogs(paths, onLogWriteError);
				} catch (error) {
					return {
						kind: "error",
						message: `run_script: cannot create the run record, script not run: ${error instanceof Error ? error.message : String(error)}`,
					};
				}

				const label = [request.interpreter, ...request.interpreterArgs, request.scriptRelative, ...request.args].join(" ");
				// A progress tail is a frame of output still growing, which holds back a credential it may have cut.
				const mask = (text: string): string => maskCommandOutput(text, secrets, "open");
				const logMasks = { stdout: new ByteLogMask(secrets), stderr: new ByteLogMask(secrets) };
				const progress =
					options?.onUpdate === undefined
						? null
						: createRunScriptProgressController({
								onUpdate: options.onUpdate,
								label,
								mask,
							});
				const vector = [...request.interpreterArgs, request.scriptRealPath, ...scriptArgs];
				const written = { stdout: 0, stderr: 0 };
				const startedAt = new Date();
				const startedMono = performance.now();
				let result: SafeCommandResult;
				let failure: string | null = null;
				// A run the runner stopped, or one that never resolved, may end inside a credential.
				let outputEnding: "complete" | "cut-off" = "cut-off";
				const runSignal = signal
					? AbortSignal.any([signal, logAbort.signal, mailAbort.signal])
					: AbortSignal.any([logAbort.signal, mailAbort.signal]);
				progress?.start();
				try {
					if (runSignal.aborted) {
						result = runnerFailureResult(
							request.interpreterPath,
							vector,
							request.cwdExecution,
							startedAt,
							startedMono,
							written,
							signal?.aborted === true || mailAbort.signal.aborted,
						);
					} else {
						result = await runCommandVector(request.interpreterPath, vector, {
							cwd: request.cwdExecution,
							// The runner confines cwd to this root; an admitted outside cwd is its own root.
							workspaceRoot: isSameOrDescendant(request.cwdExecution, workspaceRoot) ? workspaceRoot : request.cwdExecution,
							timeoutMs: request.timeoutMs,
							projectCommand: true,
							env: process.platform === "win32" ? { ...bashToolPath(request.interpreterPath), ...request.env } : request.env,
							signal: runSignal,
							...(options?.shellSandbox === undefined ? {} : { shellSandbox: options.shellSandbox }),
							...(options?.resourceLimits === undefined ? {} : { resourceLimits: options.resourceLimits }),
							output: {
								retainHeadBytes: 0,
								retainTailBytes: RUN_SCRIPT_CAPS.resultTailBytes,
								onStdout(chunk) {
									const pending = logs.stdout.write(logMasks.stdout.push(chunk));
									written.stdout += chunk.byteLength;
									progress?.append("stdout", chunk);
									return pending;
								},
								onStderr(chunk) {
									const pending = logs.stderr.write(logMasks.stderr.push(chunk));
									written.stderr += chunk.byteLength;
									progress?.append("stderr", chunk);
									return pending;
								},
							},
						});
						if (!result.aborted && !result.timedOut && !result.outputCapped) outputEnding = "complete";
					}
				} catch (error) {
					// The runner threw or rejected instead of resolving: the run never
					// produced a process outcome, but its directory exists and the
					// manifest below says so instead of leaving an unexplained gap.
					failure = error instanceof Error ? error.message : String(error);
					result = runnerFailureResult(
						request.interpreterPath,
						vector,
						request.cwdExecution,
						startedAt,
						startedMono,
						written,
						signal?.aborted === true || mailAbort.signal.aborted,
					);
				} finally {
					// Whatever happened above, queued writes flush and both descriptors close once here.
					progress?.settle();
					await Promise.all([
						logs.stdout.finish(logMasks.stdout.end(outputEnding)),
						logs.stderr.finish(logMasks.stderr.end(outputEnding)),
					]);
				}
				if (logWriteError !== null) {
					result = { ...result, aborted: signal?.aborted === true, sinkError: result.sinkError ?? logWriteError };
				}

				// The tails and the logs are masked alike, so no copy of a credential the script printed stays readable.
				result = {
					...result,
					stdout: maskCommandOutput(result.stdout, secrets, outputEnding),
					stderr: maskCommandOutput(result.stderr, secrets, outputEnding),
				};
				const finishedAt = new Date();
				const outcome = classifyOutcome(result);
				const mailWon =
					result.aborted && !result.timedOut && !result.outputCapped && logWriteError === null && isMailStopped();
				const outputRefs: RunOutputRef[] = [];
				for (const [index, ref] of request.outputs.entries()) {
					outputRefs.push(
						await captureOutputRef(workspaceRoot, ref.declared, outputsBefore[index] as RunFileRef, { signal }),
					);
				}
				const declaredKeys = Object.keys(request.env).sort();
				const manifest: RunManifest = {
					version: 1,
					runId: paths.runId,
					tool: "run_script",
					startedAt: startedAt.toISOString(),
					finishedAt: finishedAt.toISOString(),
					durationMs: result.durationMs,
					script: {
						path: request.scriptRelative,
						realPath: request.scriptRealPath,
						sha256: scriptHash.sha256,
						...(scriptHash.hashOmitted === undefined ? {} : { hashOmitted: scriptHash.hashOmitted }),
						bytes: request.scriptBytes,
					},
					interpreter: {
						name: request.interpreter,
						resolvedPath: request.interpreterPath,
						args: [...request.interpreterArgs],
					},
					argv: [result.file, ...result.args],
					cwd: request.cwdRelative,
					env: { declaredKeys, redactedKeys: declaredKeys.filter((key) => isSecretArgKey(key)) },
					timeoutMs: request.timeoutMs,
					outcome,
					exitCode: result.exitCode,
					leaderExit: result.leaderExit ?? null,
					pipeDrainIncomplete: result.pipeDrainIncomplete === true,
					signal: result.signal,
					stdoutBytes: result.stdoutBytes ?? 0,
					stderrBytes: result.stderrBytes ?? 0,
					logs: { stdout: path.basename(paths.stdoutPath), stderr: path.basename(paths.stderrPath) },
					inputs: inputRefs,
					outputs: outputRefs,
					cleanup: {
						descendantsCleaned: result.descendantsCleaned === true,
						incomplete: result.cleanupIncomplete === true,
					},
					...(failure === null ? {} : { failure }),
				};
				let manifestError: string | null = null;
				try {
					writeRunManifest(paths, manifest);
				} catch (error) {
					manifestError = error instanceof Error ? error.message : String(error);
				}
				const sweep = sweepRunRecords(workspaceRoot, { keep: RUN_RECORDS_DEFAULT_KEEP });

				const runRelative = workspaceRelativePath(workspaceRoot, paths.dir) ?? paths.dir;
				const stdoutRelative = workspaceRelativePath(workspaceRoot, paths.stdoutPath) ?? paths.stdoutPath;
				const stderrRelative = workspaceRelativePath(workspaceRoot, paths.stderrPath) ?? paths.stderrPath;
				const reportedExit = result.leaderExit ?? { code: result.exitCode, signal: result.signal };
				const ending =
					reportedExit.code !== null
						? `exit ${reportedExit.code}`
						: reportedExit.signal !== null
							? `signal ${reportedExit.signal}`
							: "did not start";
				const headline = `run_script ${outcome}: ${label} (${ending}, ${formatElapsed(result.durationMs)})`;
				const lines = [
					...(mailWon ? [RUN_SCRIPT_URGENT_MAIL_STOP_STATUS] : []),
					headline,
					`run: ${runRelative}`,
					streamLine(
						"stdout",
						manifest.stdoutBytes,
						result.stdoutRetained === true,
						stdoutRelative,
						RUN_SCRIPT_CAPS.resultTailBytes,
					),
					streamLine(
						"stderr",
						manifest.stderrBytes,
						result.stderrRetained === true,
						stderrRelative,
						RUN_SCRIPT_CAPS.resultTailBytes,
					),
					...refsTable("inputs", inputRefs),
					...refsTable("outputs", outputRefs),
					...tailSection("stdout", result.stdout),
					...tailSection("stderr", result.stderr),
				];
				if (outcome === "timed-out") {
					lines.push(
						`the run timed out after ${request.timeoutMs}ms (SIGTERM, then SIGKILL); the logs end where the script was stopped`,
					);
				} else if (outcome === "aborted") {
					lines.push(
						mailWon
							? "the run was stopped for urgent creator/operator mail; the logs end where the script was stopped"
							: "the run was cancelled; the logs end where the script was stopped",
					);
				} else if (outcome === "spawn-failed") {
					lines.push(`the interpreter did not start: ${failure ?? (result.stderr.trim() || "unknown spawn failure")}`);
				}
				// The tail sections hold the end of each stream, where a refused write reports itself.
				const sandboxHint =
					outcome === "succeeded" || options?.shellSandbox === undefined
						? null
						: mainSandboxWriteHint(`${result.stdout}\n${result.stderr}`, options.shellSandbox);
				if (sandboxHint !== null) lines.push(sandboxHint);
				const egressNote = egressResultNote(result.egress);
				if (egressNote !== null) lines.push(egressNote);
				if (result.resourceNote !== undefined) lines.push(result.resourceNote);
				if (result.sinkError !== undefined) {
					lines.push(`log write failed (${result.sinkError}); the script was stopped and the logs are incomplete`);
				}
				if (manifest.cleanup.descendantsCleaned) {
					lines.push(
						"processes the script started were still running in its process group after it ended; they were sent SIGTERM, then SIGKILL",
					);
				}
				if (result.pipeDrainIncomplete) {
					lines.push(
						"output pipe draining incomplete after leader exit; logs may be incomplete and escaped processes are not contained",
					);
				}
				if (manifest.cleanup.incomplete) {
					lines.push(
						`${result.failure ?? `process group cleanup incomplete: members were still present ${SAFE_EXEC_GROUP_TEARDOWN_BOUND_MS}ms after SIGKILL`}; check for stuck processes before trusting the outputs`,
					);
				}
				if ((outcome === "cleanup-incomplete" || result.pipeDrainIncomplete) && outputRefs.length > 0) {
					lines.push(
						result.pipeDrainIncomplete
							? "outputs listed above may still change; processes outside the original group may still be running"
							: "outputs listed above may still change; processes the script started are still present",
					);
				} else if (outcome !== "succeeded" && outputRefs.length > 0) {
					lines.push(
						reportedExit.code === 0
							? "outputs listed above may be partial; the run did not complete successfully"
							: "outputs listed above may be partial; the script did not exit 0",
					);
				}
				if (manifestError !== null) lines.push(`manifest write failed: ${manifestError}`);
				const text = lines.join("\n");

				const details = {
					runId: paths.runId,
					runDir: paths.dir,
					manifestPath: paths.manifestPath,
					outcome,
					exitCode: result.exitCode,
					leaderExit: result.leaderExit ?? null,
					pipeDrainIncomplete: result.pipeDrainIncomplete === true,
					signal: result.signal,
					timedOut: result.timedOut,
					aborted: result.aborted,
					...(mailWon ? { abortCause: "urgent-mail" } : {}),
					durationMs: result.durationMs,
					stdoutBytes: manifest.stdoutBytes,
					stderrBytes: manifest.stderrBytes,
					stdoutPath: paths.stdoutPath,
					stderrPath: paths.stderrPath,
					script: { path: request.scriptRelative, sha256: scriptHash.sha256 },
					argv: manifest.argv,
					cwd: request.cwdRelative,
					inputs: inputRefs,
					outputs: outputRefs,
					cleanup: manifest.cleanup,
					sweep,
					...(failure === null ? {} : { failure }),
					...(manifestError === null ? {} : { manifestError }),
					...(result.sandbox === undefined ? {} : { sandbox: result.sandbox }),
				};
				if (outcome === "succeeded" && manifestError === null) return { kind: "ok", output: text, details };
				return { kind: "error", message: text, details };
			} finally {
				detachMail();
			}
		},
	};
}
