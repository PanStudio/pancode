// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { closeSync, constants as fsConstants, fstatSync, openSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { constants as osConstants } from "node:os";
import { basename, dirname, join } from "node:path";
import { runBashCommand } from "../core/bash-exec.js";
import { safeResourceWrite } from "../core/safe-resource-write.js";
import { deserializeMainSandboxPolicy } from "../core/sandbox/main-session.js";
import type { ResourceLimits } from "../core/sandbox/types.js";
import {
	AUTONOMY_CEILING_ENV,
	applyInheritedToolControlEnv,
	CAPTURED_TOOL_CONTROL_ENV_KEYS,
	EXTENSION_RUN_DEPTH_ENV,
	parseExtensionRunDepth,
} from "../core/tool-env-controls.js";
import { PANE_RUN_SPEC_UUID_RE, paneRunSpecsDir } from "../domains/panes/viewer-command.js";
import { isAutonomyLevel } from "../lib/autonomy/autonomy.js";
import { applyCliDirs, type CliDirs, parseCliDirFlag } from "./dir-flags.js";

const CONTROL_ENV_KEYS = new Set<string>(CAPTURED_TOOL_CONTROL_ENV_KEYS);
const MAX_RECORD_TAIL_LINES = 40;
const MAX_RECORD_TAIL_CHARS = 4096;
const ANSI_CSI_RE = new RegExp(`${String.fromCharCode(0x1b)}\\[[0-9;?]*[ -/]*[@-~]`, "gu");

function trimCommandTail(raw: string): string | undefined {
	const cleaned = raw.replace(ANSI_CSI_RE, "").replaceAll("\r", "").trimEnd();
	if (cleaned.trim().length === 0) return undefined;
	const lines = cleaned.split("\n");
	const lastLines = lines.length > MAX_RECORD_TAIL_LINES ? lines.slice(-MAX_RECORD_TAIL_LINES).join("\n") : cleaned;
	const bounded = lastLines.length > MAX_RECORD_TAIL_CHARS ? lastLines.slice(-MAX_RECORD_TAIL_CHARS) : lastLines;
	return bounded.trim().length > 0 ? bounded : undefined;
}

interface ParsedRunnerArgs {
	dirs?: CliDirs;
	specPath: string;
}

function parseRunnerArgs(argv: ReadonlyArray<string>): ParsedRunnerArgs | string {
	let dirs: CliDirs | undefined;
	let specPath: string | undefined;
	for (let i = 0; i < argv.length; i += 1) {
		const arg = argv[i];
		if (arg === undefined) continue;
		const dirFlag = parseCliDirFlag(arg, argv[i + 1]);
		if (dirFlag !== null) {
			if (typeof dirFlag === "string") return dirFlag;
			dirs ??= {};
			dirs[dirFlag.role] = dirFlag.value;
			i += 1;
			continue;
		}
		if (arg.startsWith("-")) return `unknown flag: ${arg}`;
		if (specPath !== undefined) return `unexpected argument: ${arg}`;
		specPath = arg;
	}
	if (specPath === undefined || specPath.length === 0) return "missing spec path";
	return { ...(dirs !== undefined ? { dirs } : {}), specPath };
}

function parseResourceLimits(raw: unknown): ResourceLimits | null {
	if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return null;
	const record = raw as Record<string, unknown>;
	const limits: ResourceLimits = {};
	for (const key of ["memoryMiB", "tasks", "cpuPercent"] as const) {
		const value = record[key];
		if (value === undefined) continue;
		if (typeof value !== "number" || !Number.isFinite(value) || value <= 0) return null;
		limits[key] = value;
	}
	return limits;
}

function parseControlEnv(raw: unknown): Record<string, string> | null {
	if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return null;
	const out: Record<string, string> = {};
	for (const [key, value] of Object.entries(raw)) {
		if (!CONTROL_ENV_KEYS.has(key) || typeof value !== "string" || value.length === 0) return null;
		if (key === AUTONOMY_CEILING_ENV && !isAutonomyLevel(value)) return null;
		if (key === EXTENSION_RUN_DEPTH_ENV && parseExtensionRunDepth(value) === "invalid") return null;
		out[key] = value;
	}
	return out;
}

function readValidatedSpec(
	specPath: string,
): { ok: true; realRunsDir: string; uuidStem: string; rawText: string } | { ok: false; reason: string } {
	const name = basename(specPath);
	if (!PANE_RUN_SPEC_UUID_RE.test(name)) return { ok: false, reason: "spec filename must be a UUID .json file" };
	let realRunsDir: string;
	let realSpecDir: string;
	try {
		realRunsDir = realpathSync(paneRunSpecsDir());
		realSpecDir = realpathSync(dirname(specPath));
	} catch {
		return { ok: false, reason: "spec directory does not match the pane runs directory" };
	}
	if (realSpecDir !== realRunsDir) {
		return { ok: false, reason: "spec path must reside directly inside <state>/mux/runs" };
	}
	const resolvedSpecPath = join(realRunsDir, name);
	let fd: number;
	try {
		fd = openSync(resolvedSpecPath, fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW ?? 0));
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ELOOP") {
			return { ok: false, reason: "spec path must not be a symlink" };
		}
		return { ok: false, reason: "spec file is not accessible" };
	}
	let rawText: string;
	try {
		const st = fstatSync(fd);
		if (!st.isFile()) return { ok: false, reason: "spec path must be a regular file" };
		if (process.getuid !== undefined && st.uid !== process.getuid()) {
			return { ok: false, reason: "spec file must be owned by the current user" };
		}
		if (process.platform !== "win32" && (st.mode & 0o777) !== 0o600) {
			return { ok: false, reason: "spec file mode must be 0600" };
		}
		rawText = readFileSync(fd, "utf8");
	} catch (error) {
		return {
			ok: false,
			reason: `failed to read spec (${error instanceof Error ? error.message : String(error)})`,
		};
	} finally {
		try {
			closeSync(fd);
		} catch {
			// Ignore close error.
		}
	}
	try {
		rmSync(resolvedSpecPath, { force: true });
	} catch {
		// Best-effort cleanup of the one-shot spec file.
	}
	return { ok: true, realRunsDir, uuidStem: name.slice(0, -".json".length), rawText };
}

/**
 * Execute one command pane from its one-shot JSON spec file, validating path,
 * ownership, and permissions on the opened descriptor before reading or removing the file.
 */
export async function runPaneCommandRunner(argv: ReadonlyArray<string>): Promise<number> {
	const fail = (message: string): 1 => {
		process.stderr.write(`panes _run: ${message}\n`);
		return 1;
	};
	const parsedArgs = parseRunnerArgs(argv);
	if (typeof parsedArgs === "string") return fail(parsedArgs);

	applyCliDirs(parsedArgs.dirs);
	const validated = readValidatedSpec(parsedArgs.specPath);
	if (!validated.ok) return fail(validated.reason);

	let parsed: unknown;
	try {
		parsed = JSON.parse(validated.rawText);
	} catch (error) {
		return fail(`invalid spec JSON (${error instanceof Error ? error.message : String(error)})`);
	}
	if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
		return fail("spec must be a JSON object");
	}
	const record = parsed as Record<string, unknown>;
	if (
		typeof record.command !== "string" ||
		record.command.length === 0 ||
		typeof record.cwd !== "string" ||
		record.cwd.length === 0
	) {
		return fail("spec requires non-empty string command and cwd");
	}
	const shellSandbox = deserializeMainSandboxPolicy(record.shellSandbox);
	if (shellSandbox === null) return fail("spec requires a valid shellSandbox");
	const resourceLimits = record.resourceLimits === undefined ? undefined : parseResourceLimits(record.resourceLimits);
	if (resourceLimits === null) return fail("invalid resourceLimits in spec");
	const controlEnv = record.controlEnv === undefined ? undefined : parseControlEnv(record.controlEnv);
	if (controlEnv === null) return fail("invalid controlEnv in spec");

	if (controlEnv !== undefined) applyInheritedToolControlEnv(controlEnv);

	const recordPath = join(validated.realRunsDir, `${validated.uuidStem}.record.json`);
	const result = await runBashCommand(record.command, {
		cwd: record.cwd,
		stdio: "inherit",
		shellSandbox,
		...(resourceLimits !== undefined ? { resourceLimits } : {}),
	});
	const exitCode = result.exitCode ?? (result.signal ? 128 + (osConstants.signals[result.signal] ?? 0) : 1);
	const outcome = result.sandbox?.outcome ?? (result.exitCode === 126 ? "refused" : "ran");
	const detail = result.stderr.trim() || result.resourceNote?.trim() || undefined;
	if (detail !== undefined) process.stderr.write(`${detail}\n`);
	const tail = trimCommandTail(result.stdout);
	const exitRecord = {
		outcome,
		exitCode,
		...(detail !== undefined ? { detail } : {}),
		...(tail !== undefined ? { tail } : {}),
		...(result.sandbox !== undefined ? { sandbox: result.sandbox } : {}),
	};
	try {
		safeResourceWrite(recordPath, `${JSON.stringify(exitRecord)}\n`, { mode: 0o600 });
	} catch {
		// Best-effort launch record persistence; command exit code still stands.
	}
	return exitCode;
}
