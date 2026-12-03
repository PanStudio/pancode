// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { lstatSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { basename, dirname } from "node:path";
import { runPaneBashCommand } from "../core/bash-exec.js";
import { safeResourceWrite } from "../core/safe-resource-write.js";
import { deserializeMainSandboxPolicy } from "../core/sandbox/main-session.js";
import type { ResourceLimits } from "../core/sandbox/types.js";
import {
	AUTONOMY_CEILING_ENV,
	EXTENSION_RUN_DEPTH_ENV,
	parseExtensionRunDepth,
	setToolEnvAutonomy,
	setToolEnvBoardFacts,
	toolEnvBoardFactsDirectory,
} from "../core/tool-env-controls.js";
import { resetXdgCache } from "../core/xdg.js";
import { PANE_RUN_RECORD_UUID_RE, PANE_RUN_SPEC_UUID_RE, paneRunSpecsDir } from "../domains/panes/viewer-command.js";
import { isAutonomyLevel, YOLO_CONFINEMENT_PIN_ENV } from "../lib/autonomy/autonomy.js";

type DirRole = "config" | "data" | "state" | "cache";

const DIR_FLAG_ENV: Record<DirRole, string> = {
	config: "PANCODE_CONFIG_DIR",
	data: "PANCODE_DATA_DIR",
	state: "PANCODE_STATE_DIR",
	cache: "PANCODE_CACHE_DIR",
};

const CONTROL_ENV_KEYS = new Set<string>([
	AUTONOMY_CEILING_ENV,
	YOLO_CONFINEMENT_PIN_ENV,
	EXTENSION_RUN_DEPTH_ENV,
	"PANCODE_BOARD_FACTS",
]);

interface ParsedRunnerArgs {
	dirs?: Partial<Record<DirRole, string>>;
	specPath: string;
}

function parseRunnerArgs(argv: ReadonlyArray<string>): ParsedRunnerArgs | string {
	let dirs: Partial<Record<DirRole, string>> | undefined;
	let specPath: string | undefined;
	for (let i = 0; i < argv.length; i += 1) {
		const arg = argv[i];
		if (arg === undefined) continue;
		const role: DirRole | null =
			arg === "--config-dir"
				? "config"
				: arg === "--data-dir"
					? "data"
					: arg === "--state-dir"
						? "state"
						: arg === "--cache-dir"
							? "cache"
							: null;
		if (role !== null) {
			const value = argv[i + 1];
			if (value === undefined || value.length === 0 || value.startsWith("-")) {
				return `${arg} requires a directory path`;
			}
			dirs ??= {};
			dirs[role] = value;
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

function validateSpecPath(
	specPath: string,
): { ok: true; realRunsDir: string; uuidStem: string } | { ok: false; reason: string } {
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
	let st: ReturnType<typeof lstatSync>;
	try {
		st = lstatSync(specPath);
	} catch {
		return { ok: false, reason: "spec file is not accessible" };
	}
	if (st.isSymbolicLink() || !st.isFile()) return { ok: false, reason: "spec path must be a regular file" };
	if (process.getuid !== undefined && st.uid !== process.getuid()) {
		return { ok: false, reason: "spec file must be owned by the current user" };
	}
	if (process.platform !== "win32" && (st.mode & 0o777) !== 0o600) {
		return { ok: false, reason: "spec file mode must be 0600" };
	}
	return { ok: true, realRunsDir, uuidStem: name.slice(0, -".json".length) };
}

function validateRecordPath(raw: unknown, realRunsDir: string, uuidStem: string): string | null {
	if (typeof raw !== "string" || raw.length === 0) return null;
	const name = basename(raw);
	if (!PANE_RUN_RECORD_UUID_RE.test(name)) return null;
	if (name.toLowerCase() !== `${uuidStem.toLowerCase()}.record.json`) return null;
	let realRecordDir: string;
	try {
		realRecordDir = realpathSync(dirname(raw));
	} catch {
		return null;
	}
	return realRecordDir === realRunsDir ? raw : null;
}

/**
 * Execute one command pane from its one-shot JSON spec file, validating path,
 * ownership, and permissions before reading or removing the file.
 */
export async function runPaneCommandRunner(argv: ReadonlyArray<string>): Promise<number> {
	const fail = (message: string): 1 => {
		process.stderr.write(`panes _run: ${message}\n`);
		return 1;
	};
	const parsedArgs = parseRunnerArgs(argv);
	if (typeof parsedArgs === "string") return fail(parsedArgs);

	const savedEnv = new Map<string, string | undefined>();
	const setTempEnv = (key: string, value: string): void => {
		if (!savedEnv.has(key)) savedEnv.set(key, process.env[key]);
		process.env[key] = value;
	};
	let dirsOverridden = false;
	let autonomyOverridden = false;
	let boardFactsOverridden = false;
	const prevBoardFacts = toolEnvBoardFactsDirectory();

	try {
		if (parsedArgs.dirs !== undefined) {
			for (const [role, value] of Object.entries(parsedArgs.dirs) as Array<[DirRole, string | undefined]>) {
				if (value !== undefined) {
					setTempEnv(DIR_FLAG_ENV[role], value);
					dirsOverridden = true;
				}
			}
			if (dirsOverridden) resetXdgCache();
		}

		const validated = validateSpecPath(parsedArgs.specPath);
		if (!validated.ok) return fail(validated.reason);

		let rawText: string;
		try {
			rawText = readFileSync(parsedArgs.specPath, "utf8");
		} catch (error) {
			return fail(`failed to read spec (${error instanceof Error ? error.message : String(error)})`);
		} finally {
			try {
				rmSync(parsedArgs.specPath, { force: true });
			} catch {
				// Best-effort cleanup of the one-shot spec file.
			}
		}

		let parsed: unknown;
		try {
			parsed = JSON.parse(rawText);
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
		const shellSandbox =
			record.shellSandbox === undefined ? undefined : deserializeMainSandboxPolicy(record.shellSandbox);
		if (shellSandbox === null) return fail("invalid shellSandbox in spec");
		const resourceLimits = record.resourceLimits === undefined ? undefined : parseResourceLimits(record.resourceLimits);
		if (resourceLimits === null) return fail("invalid resourceLimits in spec");
		const recordPath =
			record.recordPath === undefined
				? undefined
				: validateRecordPath(record.recordPath, validated.realRunsDir, validated.uuidStem);
		if (recordPath === null) return fail("invalid recordPath in spec");
		const controlEnv = record.controlEnv === undefined ? undefined : parseControlEnv(record.controlEnv);
		if (controlEnv === null) return fail("invalid controlEnv in spec");

		if (controlEnv !== undefined) {
			for (const [key, value] of Object.entries(controlEnv)) {
				setTempEnv(key, value);
			}
			const ceiling = controlEnv[AUTONOMY_CEILING_ENV];
			const pinned = controlEnv[YOLO_CONFINEMENT_PIN_ENV] !== undefined;
			if (ceiling !== undefined || pinned) {
				setToolEnvAutonomy(ceiling !== undefined ? () => ceiling : null, pinned ? () => true : null);
				autonomyOverridden = true;
			}
			const boardFacts = controlEnv.PANCODE_BOARD_FACTS;
			if (boardFacts !== undefined) {
				setToolEnvBoardFacts(() => boardFacts);
				boardFactsOverridden = true;
			}
		}

		const result = await runPaneBashCommand(record.command, {
			cwd: record.cwd,
			...(shellSandbox !== undefined ? { shellSandbox } : {}),
			...(resourceLimits !== undefined ? { resourceLimits } : {}),
		});
		if (recordPath !== undefined && result.sandbox !== undefined) {
			try {
				safeResourceWrite(recordPath, `${JSON.stringify(result.sandbox)}\n`, { mode: 0o600 });
			} catch {
				// Best-effort launch record persistence; command exit code still stands.
			}
		}
		return result.exitCode;
	} finally {
		if (autonomyOverridden) setToolEnvAutonomy(null, null);
		if (boardFactsOverridden) setToolEnvBoardFacts(prevBoardFacts !== undefined ? () => prevBoardFacts : null);
		for (const [key, value] of savedEnv) {
			if (value === undefined) Reflect.deleteProperty(process.env, key);
			else process.env[key] = value;
		}
		if (dirsOverridden) resetXdgCache();
	}
}
