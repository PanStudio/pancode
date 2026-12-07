// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
/**
 * Managed `pancode research start|resume` subprocess controller for the built-in
 * `/research` TUI surface.
 *
 * Delegates hill-climb execution to the installed `extension:research` CLI verb
 * so every worktree, A/A noise check, interleaved trial measurement, claims
 * ledger entry, and compare-and-swap ratchet runs through the single canonical
 * implementation. Streams stderr step progress back into the live TUI and
 * sends SIGINT on operator stop so worktrees are cleaned up cleanly.
 */
import { type ChildProcessWithoutNullStreams, spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { resolvePackageRoot } from "../core/package-root.js";
import { applyToolEnvControls } from "../core/tool-env-controls.js";
import type { TurnConstraints } from "../core/turn-constraints.js";
import { isResearchCampaignId, researchDataDir } from "../lib/research/store.js";
import type { ResearchStartRequest } from "../lib/research/types.js";

const TAIL_LIMIT = 40;
const STEP_ID_RE = /pancode research:\s+(r[0-9]{8}-[0-9]{6}-[0-9a-f]{4}):\s*(.+)/u;

export interface ActiveResearchProcess {
	running: boolean;
	command: "start" | "resume";
	campaignId: string | null;
	step: string;
	exitCode: number | null;
	tail: string[];
	error: string | null;
}

export interface ResearchRunner {
	readonly workspace: string;
	readonly dataDir: string;
	active(): ActiveResearchProcess | null;
	subscribe(listener: () => void): () => void;
	start(request: ResearchStartRequest): void;
	resume(id: string): void;
	stop(): void;
	dispose(): void;
}

export interface ResearchRunnerOptions {
	standingTurnConstraints?: () => TurnConstraints | undefined;
}

function researchConstraintRefusal(constraints: TurnConstraints | undefined): string | null {
	if (constraints === undefined) return null;
	if (constraints.readOnly === true) return "research: cannot run in a read-only session";
	if (
		constraints.delegation === "forbidden" ||
		constraints.allowedTools !== undefined ||
		constraints.delegatedTools !== undefined ||
		(constraints.deniedTools?.length ?? 0) > 0 ||
		constraints.skills === "disabled"
	) {
		return "research: cannot enforce this session's tool constraints (--allow-tools/--delegate-tools/--deny-tools) in the research subprocess";
	}
	return null;
}

function resolveCliEntry(): string {
	const packaged = join(resolvePackageRoot(), "dist", "cli", "index.js");
	if (existsSync(packaged)) return packaged;
	const argvEntry = process.argv[1];
	if (argvEntry !== undefined && existsSync(argvEntry)) return argvEntry;
	throw new Error("cannot locate the pancode CLI entry point to launch research");
}

function buildStartArgv(request: ResearchStartRequest): string[] {
	const argv = [
		"research",
		"start",
		"--check",
		request.check,
		"--metric",
		request.metric,
		"--direction",
		request.direction,
		"--max-iterations",
		String(request.maxIterations),
	];
	for (const gate of request.gates) argv.push("--gate", gate);
	for (const glob of request.scope) argv.push("--scope", glob);
	if (request.trials !== undefined) argv.push("--trials", String(request.trials));
	if (request.minImprovement !== undefined) argv.push("--min-improvement", String(request.minImprovement));
	if (request.maxWallMinutes !== undefined) argv.push("--max-wall-minutes", String(request.maxWallMinutes));
	if (request.maxCostUsd !== undefined) argv.push("--max-cost-usd", String(request.maxCostUsd));
	if (request.allowUnpriced) argv.push("--allow-unpriced");
	if (request.allowNoisy) argv.push("--allow-noisy");
	if (request.keep) argv.push("--keep");
	if (request.autonomy !== undefined) argv.push("--autonomy", request.autonomy);
	if (request.connection !== undefined && request.model !== undefined) {
		argv.push("--connection", request.connection, "--model", request.model);
	}
	if (request.goal !== undefined && request.goal.trim().length > 0) {
		argv.push("--goal", request.goal.trim());
	}
	return argv;
}

export function createResearchRunner(workspace: string, options?: ResearchRunnerOptions): ResearchRunner {
	const dataDir = researchDataDir(workspace);
	const listeners = new Set<() => void>();
	const notify = (): void => {
		for (const listener of listeners) listener();
	};

	let child: ChildProcessWithoutNullStreams | null = null;
	let state: ActiveResearchProcess | null = null;

	const recordLine = (rawLine: string, isStderr: boolean): void => {
		if (!state) return;
		const line = rawLine.trimEnd();
		if (line.length === 0) return;
		state.tail.push(line);
		if (state.tail.length > TAIL_LIMIT) state.tail.splice(0, state.tail.length - TAIL_LIMIT);
		const match = STEP_ID_RE.exec(line);
		if (match?.[1] && isResearchCampaignId(match[1])) {
			state.campaignId = match[1];
			state.step = match[2]?.trim() || state.step;
		} else if (isStderr && line.startsWith("pancode research:")) {
			state.step = line.replace(/^pancode research:\s*/u, "");
		}
	};

	const launch = (command: "start" | "resume", argv: string[], initialId: string | null): void => {
		if (state?.running) {
			throw new Error("a research campaign is already running in this session; stop it first");
		}
		const refusal = researchConstraintRefusal(options?.standingTurnConstraints?.());
		if (refusal !== null) throw new Error(refusal);
		const cliEntry = resolveCliEntry();
		state = {
			running: true,
			command,
			campaignId: initialId,
			step: command === "start" ? "starting..." : `resuming ${initialId ?? ""}...`,
			exitCode: null,
			tail: [],
			error: null,
		};
		notify();

		const proc = spawn(process.execPath, [cliEntry, ...argv], {
			cwd: workspace,
			shell: false,
			stdio: ["pipe", "pipe", "pipe"],
			env: applyToolEnvControls({ ...process.env }),
		});
		child = proc;
		let stdoutBuf = "";
		let stderrBuf = "";
		const pushChunk = (chunk: string, isStderr: boolean): void => {
			if (child !== proc || !state) return;
			const combined = (isStderr ? stderrBuf : stdoutBuf) + chunk;
			const lines = combined.split(/\r?\n/u);
			const rest = lines.pop() ?? "";
			if (isStderr) stderrBuf = rest;
			else stdoutBuf = rest;
			for (const line of lines) recordLine(line, isStderr);
			if (lines.length > 0) notify();
		};
		const flushBuffers = (): void => {
			if (stdoutBuf.length > 0) {
				recordLine(stdoutBuf, false);
				stdoutBuf = "";
			}
			if (stderrBuf.length > 0) {
				recordLine(stderrBuf, true);
				stderrBuf = "";
			}
		};

		proc.stdin.end();
		proc.stdout.setEncoding("utf8");
		proc.stderr.setEncoding("utf8");
		proc.stdout.on("data", (chunk: string) => pushChunk(chunk, false));
		proc.stderr.on("data", (chunk: string) => pushChunk(chunk, true));
		proc.on("error", (err) => {
			if (child !== proc || !state) return;
			flushBuffers();
			state.running = false;
			state.error = err.message;
			state.step = `failed: ${err.message}`;
			child = null;
			notify();
		});
		proc.on("close", (code, signal) => {
			if (child !== proc || !state) return;
			flushBuffers();
			state.running = false;
			state.exitCode = code;
			if (signal !== null) {
				state.step = `stopped (${signal})`;
			} else if (code === 0) {
				state.step = "finished";
			} else {
				const lastErr = [...state.tail].reverse().find((line) => line.length > 0) ?? `exit ${code ?? "?"}`;
				state.error = lastErr;
				state.step = `ended (exit ${code ?? "?"})`;
			}
			child = null;
			notify();
		});
	};

	return {
		workspace,
		dataDir,
		active: () => (state ? { ...state, tail: [...state.tail] } : null),
		subscribe: (listener) => {
			listeners.add(listener);
			return () => {
				listeners.delete(listener);
			};
		},
		start: (request) => {
			launch("start", buildStartArgv(request), null);
		},
		resume: (id) => {
			if (!isResearchCampaignId(id)) throw new Error(`invalid research campaign id '${id}'`);
			launch("resume", ["research", "resume", id], id);
		},
		stop: () => {
			if (!child || !state?.running) return;
			state.step = "stopping (SIGINT)...";
			child.kill("SIGINT");
			notify();
		},
		dispose: () => {
			if (child) {
				child.kill("SIGINT");
				child = null;
			}
			if (state) state.running = false;
		},
	};
}
