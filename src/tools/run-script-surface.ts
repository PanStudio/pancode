// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { Type } from "typebox";
import { shellQuote } from "../core/shell-quote.js";
import type { DynamicToolName } from "../core/tool-names.js";
import { UNSANDBOXED_REASON_DESCRIPTION } from "../domains/safety/unsandboxed-reason.js";
import { StringEnum } from "../engine/ai.js";
import type { ToolSurface } from "./lazy-tool.js";

/** Interpreters run_script will resolve on PATH. Anything else is refused by name. */
export const RUN_SCRIPT_INTERPRETERS = [
	"python3",
	"python",
	"node",
	"bash",
	"sh",
	"Rscript",
	"julia",
	"perl",
	"ruby",
	"octave",
] as const;

export type RunScriptInterpreter = (typeof RUN_SCRIPT_INTERPRETERS)[number];

export const RUN_SCRIPT_CAPS = Object.freeze({
	argEntries: 64,
	argBytes: 4096,
	declaredRefs: 64,
	envEntries: 32,
	envValueBytes: 4096,
	defaultTimeoutMs: 600_000,
	maxTimeoutMs: 21_600_000,
	/** Bytes of each stream kept in memory for the result tail. */
	resultTailBytes: 8 * 1024,
	/** Bytes of each stream shown in a live progress snapshot. */
	progressTailBytes: 2 * 1024,
	progressThrottleMs: 250,
});

/**
 * Interpreter arguments applied when the caller names none. Recorded in the
 * manifest's argv so the run never carries an invisible flag; `-u` keeps
 * Python's streams unbuffered so the live tail and the logs reflect progress
 * as it happens rather than at exit.
 */
export const RUN_SCRIPT_DEFAULT_INTERPRETER_ARGS: Readonly<Record<RunScriptInterpreter, ReadonlyArray<string>>> = {
	python3: ["-u"],
	python: ["-u"],
	node: [],
	bash: [],
	sh: [],
	Rscript: [],
	julia: [],
	perl: [],
	ruby: [],
	octave: [],
};

/**
 * The canonical name. Widened through `string` because the branded dynamic
 * name is the only ToolName a module outside core/tool-names.ts can mint; the
 * bootstrap replaces it with the builtin constant when it registers the tool.
 */
export const RUN_SCRIPT_TOOL_NAME = "run_script" as string as DynamicToolName;

export const ENV_KEY_PATTERN = /^[A-Z_][A-Z0-9_]*$/u;

export function parseStringArray(value: unknown): string[] | null {
	if (value === undefined || value === null) return [];
	if (!Array.isArray(value)) return null;
	const out: string[] = [];
	for (const entry of value) {
		if (typeof entry !== "string") return null;
		out.push(entry);
	}
	return out;
}

export function isInterpreter(value: string): value is RunScriptInterpreter {
	return (RUN_SCRIPT_INTERPRETERS as ReadonlyArray<string>).includes(value);
}

/**
 * Tolerate the weak-model shapes: an array argument sent as a JSON string, and
 * a single string where an array was expected. Pure and idempotent; wired as
 * the registry `prepareArguments` hook and repeated at the top of `run` so
 * direct callers get the same normalization.
 */
export function prepareRunScriptArguments(args: Record<string, unknown>): Record<string, unknown> {
	if (!args || typeof args !== "object" || Array.isArray(args)) return args;
	const next: Record<string, unknown> = { ...args };
	for (const key of ["args", "interpreter_args", "inputs", "outputs"] as const) {
		const value = next[key];
		if (typeof value !== "string") continue;
		const trimmed = value.trim();
		if (trimmed.startsWith("[")) {
			try {
				const parsed = JSON.parse(trimmed) as unknown;
				if (Array.isArray(parsed)) {
					next[key] = parsed;
					continue;
				}
			} catch {
				// Not JSON; fall through to the single-entry reading.
			}
		}
		next[key] = trimmed.length === 0 ? [] : [value];
	}
	if (typeof next.env === "string") {
		try {
			const parsed = JSON.parse(next.env) as unknown;
			if (parsed !== null && typeof parsed === "object" && !Array.isArray(parsed)) next.env = parsed;
		} catch {
			// Leave the malformed string; run() reports the shape error.
		}
	}
	return next;
}

/**
 * The shell-shaped projection the policy engine scans: the same interpreter,
 * flags, script, and arguments, quoted as one command. Built from the request
 * arguments without touching the filesystem, so admission sees the run the
 * caller asked for whether or not it later validates.
 */
export function runScriptSafetyProjection(args: Record<string, unknown>): { command: string; cwd?: string } {
	const prepared = prepareRunScriptArguments(args);
	const interpreter = typeof prepared.interpreter === "string" ? prepared.interpreter.trim() : "";
	const script = typeof prepared.script === "string" ? prepared.script.trim() : "";
	const interpreterArgs =
		prepared.interpreter_args === undefined || prepared.interpreter_args === null
			? isInterpreter(interpreter)
				? [...RUN_SCRIPT_DEFAULT_INTERPRETER_ARGS[interpreter]]
				: []
			: (parseStringArray(prepared.interpreter_args) ?? []);
	const scriptArgs = parseStringArray(prepared.args) ?? [];
	// Arguments are kept verbatim, empty ones included, so the command the
	// policy inspects has exactly the argv shape execution spawns. Only the
	// two positions a valid request cannot leave empty are dropped when empty.
	const vector = [
		...(interpreter.length > 0 ? [interpreter] : []),
		...interpreterArgs,
		...(script.length > 0 ? [script] : []),
		...scriptArgs,
	];
	// Declared variables lead as shell assignments so the loader, PATH and
	// hidden-content rules and the judge see LD_PRELOAD, NODE_OPTIONS or PATH
	// the script will run under. A call without any keeps its exact projection.
	const env =
		prepared.env !== null && typeof prepared.env === "object" && !Array.isArray(prepared.env)
			? Object.entries(prepared.env as Record<string, unknown>)
					.filter((entry): entry is [string, string] => ENV_KEY_PATTERN.test(entry[0]) && typeof entry[1] === "string")
					.sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
					.map(([key, value]) => `${key}=${shellQuote(value)}`)
			: [];
	const command = [...env, ...vector.map(shellQuote)].join(" ");
	const cwd = typeof prepared.cwd === "string" && prepared.cwd.trim().length > 0 ? prepared.cwd.trim() : undefined;
	return cwd === undefined ? { command } : { command, cwd };
}

const DESCRIPTION =
	"Run one script from the workspace with an explicit interpreter, arguments, and working directory, as an observable scientific step. " +
	"Complete stdout and stderr, with credentials masked as in the result, stream to .pancode/runs/<runId>/stdout.log and stderr.log and a run.json manifest records the script hash, exact argv, cwd, declared env keys, timing, outcome, and the observed state of declared inputs and outputs; the result carries bounded tails of both streams and names the run directory. " +
	"Declared inputs and outputs are provenance only and do not restrict what the script may touch. " +
	"An input may be a store blob, as <tag>:<blob> or the path store get returned: the script reads it from the store, never from a copy in the workspace, an args entry equal to a declared <tag>:<blob> is replaced with the blob's readable path, and a store put of an output names the blob it used. " +
	"No dependency installation, no retries, no hidden environment changes. " +
	"At autonomy default the script runs in an OS sandbox when the host has one: the workspace, the scratch roots and package caches are writable, credentials are hidden, and the network is what safety.egress.main allows: by default only PanCode's egress proxy, which reaches hosts the operator granted or approves when asked. " +
	`Default timeout ${RUN_SCRIPT_CAPS.defaultTimeoutMs}ms; a nonzero exit, timeout, or cancellation returns an error that still names the logs and any partial outputs.`;

export const runScriptToolSurface: ToolSurface = {
	name: RUN_SCRIPT_TOOL_NAME,
	description: DESCRIPTION,
	parameters: Type.Object({
		interpreter: StringEnum(RUN_SCRIPT_INTERPRETERS, {
			description: "Interpreter resolved on PATH. Only these names are accepted; never a path.",
		}),
		script: Type.String({
			description: "Script file inside the workspace (relative to the workspace root or absolute).",
		}),
		args: Type.Optional(Type.Array(Type.String(), { description: "Arguments passed to the script, in order." })),
		interpreter_args: Type.Optional(
			Type.Array(Type.String(), {
				description:
					"Flags placed before the script. Omit for the recorded default (-u for python/python3, none otherwise).",
			}),
		),
		cwd: Type.Optional(
			Type.String({ description: "Working directory, relative to the workspace root (default: the root)." }),
		),
		timeout_ms: Type.Optional(
			Type.Number({
				description: `Wall-clock limit in ms (default ${RUN_SCRIPT_CAPS.defaultTimeoutMs}, max ${RUN_SCRIPT_CAPS.maxTimeoutMs})`,
			}),
		),
		inputs: Type.Optional(
			Type.Array(Type.String(), {
				description:
					"Files the script reads, recorded with size and hash before the run: workspace-relative paths, or store blobs as <tag>:<blob> or the path store get returned. Do not copy a blob into the workspace to declare it.",
			}),
		),
		outputs: Type.Optional(
			Type.Array(Type.String(), {
				description:
					"Workspace-relative files the script should produce; reported as created, modified, unchanged, or absent after the run.",
			}),
		),
		env: Type.Optional(
			Type.Record(Type.String(), Type.String(), {
				description: "Extra environment variables for the script; keys are recorded, values never are.",
			}),
		),
		unsandboxed: Type.Optional(
			Type.Boolean({
				description:
					"Run outside the OS sandbox. Request it only after this script failed because of the sandbox, for example it needed credentials or a path outside the writable roots; the operator decides.",
			}),
		),
		unsandboxed_reason: Type.Optional(Type.String({ description: UNSANDBOXED_REASON_DESCRIPTION })),
	}),
	baseActionClass: "execute",
	executionMode: "sequential",
	steerInterruptible: true,
	prepareArguments: prepareRunScriptArguments,
	safetyCall(args) {
		const projection = runScriptSafetyProjection(args);
		return {
			tool: "bash",
			args: {
				command: projection.command,
				...(projection.cwd === undefined ? {} : { cwd: projection.cwd }),
				// The projected command leaves the sandbox exactly when the script asked to.
				...(args.unsandboxed === true ? { unsandboxed: true, unsandboxed_reason: args.unsandboxed_reason } : {}),
			},
		};
	},
};
