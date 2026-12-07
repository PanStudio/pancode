// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
/**
 * Live Arena match runner for the built-in TUI (`/arena`).
 *
 * Reuses PanCode's existing extension work services (`runs`, `worktrees`, `verify`)
 * so every safety rail holds identically to `extension:arena`: per-connection
 * credential isolation, `HERDR_*` stripping, contained yolo pin, sandboxed check
 * verification, detached worktree isolation, and guaranteed worktree cleanup.
 *
 * Matches persist to `.pancode/data/arena/<match-id>/` using schemaVersion 1,
 * fully interoperable with `pancode arena` and the GUI Arena page.
 */
import { closeSync, openSync, readFileSync, writeFileSync, writeSync } from "node:fs";
import os from "node:os";
import { join } from "node:path";
import type { ExtensionRunEnd, ExtensionWorkPlace } from "@pancode/sdk/extension";
import { resolvePackageRoot } from "../core/package-root.js";
import { presetLeaves } from "../core/session-routing.js";
import { readLayeredSettings } from "../core/settings-layers.js";
import { type TurnConstraints, turnDelegatesTool } from "../core/turn-constraints.js";
import { type PancodeLaunch, type RunEnvPolicy, selfPancodeLaunch } from "../domains/extensions/services/run-env.js";
import { createExtensionRunService, type ExtensionRunService } from "../domains/extensions/services/runs.js";
import {
	createExtensionCheckReceipts,
	createExtensionVerifyService,
	type ExtensionVerifyService,
} from "../domains/extensions/services/verify.js";
import {
	createExtensionWorktreeService,
	type ExtensionWorktreeService,
} from "../domains/extensions/services/worktrees.js";
import { containedYoloRefusal } from "../domains/safety/contained-yolo.js";
import {
	arenaDataDir,
	blindOrder,
	contenderDiffPath,
	contenderStreamPath,
	contenderWrites,
	labelForContender,
	matchDir,
	newArenaMatchId,
	newArenaSeed,
	readArenaStream,
	readNumstat,
	writeMatch,
} from "../lib/arena/store.js";
import {
	ARENA_MAX_CONTENDERS,
	ARENA_MIN_CONTENDERS,
	ARENA_SCHEMA_VERSION,
	type ArenaCheckFact,
	type ArenaContender,
	type ArenaDiffStat,
	type ArenaFacts,
	type ArenaMatch,
	type ArenaRunRequest,
} from "../lib/arena/types.js";

const CHECK_TAIL_CHARS = 2000;
const FRAME_PAGE = 500;
const FRAME_WAIT_MS = 5_000;
const MAX_TIMEOUT_SECONDS = 86_400;
const MAX_COST_USD = 1000;
const UPDATE_COALESCE_MS = 80;
const DIFF_PATHSPEC = ["--", ":/", ":(top,exclude).pancode"];

export interface ArenaRunnerSnapshot {
	match: ArenaMatch | null;
	running: boolean;
	progress: string | null;
	error: string | null;
}

export interface ArenaRunner {
	readonly dataDir: string;
	snapshot(): ArenaRunnerSnapshot;
	start(request: ArenaRunRequest): Promise<ArenaMatch>;
	cancel(): void;
	subscribe(listener: () => void): () => void;
	dispose(): Promise<void>;
}

export interface ArenaRunnerOptions {
	standingTurnConstraints?: () => TurnConstraints | undefined;
}

interface Place {
	worktree: string | null;
	inputsHead: string | null;
}

interface RunnerServices {
	runs: ExtensionRunService;
	worktrees: ExtensionWorktreeService;
	verify: ExtensionVerifyService;
	dispose(): Promise<void>;
}

function errorText(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}

function processEnv(): Record<string, string> {
	const env: Record<string, string> = {};
	for (const [key, value] of Object.entries(process.env)) if (value !== undefined) env[key] = value;
	return env;
}

function ownLaunch(): PancodeLaunch {
	const entry = process.argv[1] ?? join(resolvePackageRoot(), "dist/cli/index.js");
	return selfPancodeLaunch(entry);
}

function createServices(workspace: string, options?: ArenaRunnerOptions): RunnerServices {
	const settings = () => readLayeredSettings(workspace).settings;
	const envPolicy = (): RunEnvPolicy => {
		const current = settings();
		return {
			connections: current.connections,
			passEnv: current.safety.sandboxPassEnv,
			defaultConnection: presetLeaves(current).chat.connection,
		};
	};
	const launch = ownLaunch();
	const sourceEnv = processEnv();
	const readOnly = (): boolean => options?.standingTurnConstraints?.()?.readOnly === true;
	const worktrees = createExtensionWorktreeService({ extensionId: "arena", workspace, readOnly });
	const resolvePlace = async (place: ExtensionWorkPlace): Promise<{ cwd: string; root: string }> => {
		if (place === "workspace") return { cwd: workspace, root: workspace };
		if (typeof place === "object" && place !== null && "worktree" in place) return worktrees.resolvePlace(place);
		return { cwd: workspace, root: workspace };
	};
	const runs = createExtensionRunService({
		ceilings: {
			maxConcurrent: ARENA_MAX_CONTENDERS,
			autonomy: ["default", "yolo"],
			maxCostUsd: MAX_COST_USD,
			maxTimeoutSeconds: MAX_TIMEOUT_SECONDS,
		},
		launch,
		sourceEnv,
		get envPolicy() {
			return envPolicy();
		},
		yoloRefusal: () => containedYoloRefusal("arena contenders"),
		resolvePlace: async (place) => {
			const { cwd, root } = await resolvePlace(place);
			return { cwd, workspaceRoot: root };
		},
		tempRoot: os.tmpdir(),
		readOnly,
		...(options?.standingTurnConstraints !== undefined ? { toolConstraints: options.standingTurnConstraints } : {}),
	});
	const receipts = createExtensionCheckReceipts(64);
	const verify = createExtensionVerifyService({
		settings,
		resolvePlace,
		receipts,
		launch,
		sourceEnv,
		get envPolicy() {
			return envPolicy();
		},
	});
	return {
		runs,
		worktrees,
		verify,
		async dispose() {
			await runs.dispose().catch(() => undefined);
			await worktrees.dispose().catch(() => undefined);
		},
	};
}

async function baselineOf(worktrees: ExtensionWorktreeService): Promise<{ root: string; sha: string } | null> {
	try {
		const top = await worktrees.git("workspace", ["rev-parse", "--show-toplevel"]);
		const head = await worktrees.git("workspace", ["rev-parse", "--verify", "HEAD"]);
		if (top.exitCode !== 0 || head.exitCode !== 0) return null;
		return { root: top.stdout.trim(), sha: head.stdout.trim() };
	} catch {
		return null;
	}
}

async function followRun(
	runs: ExtensionRunService,
	id: string,
	streamPath: string,
	onFrame: () => void,
): Promise<ExtensionRunEnd> {
	const fd = openSync(streamPath, "w");
	try {
		let cursor = 0;
		for (;;) {
			const page = await runs.frames(id, { cursor, limit: FRAME_PAGE, waitMs: FRAME_WAIT_MS });
			if (page.frames.length > 0) {
				for (const frame of page.frames) writeSync(fd, `${JSON.stringify(frame)}\n`);
				onFrame();
			}
			cursor = page.next;
			if (page.done) break;
		}
	} finally {
		closeSync(fd);
	}
	return runs.wait(id);
}

async function captureDiff(
	worktrees: ExtensionWorktreeService,
	worktree: string,
	from: string,
	diffPath: string,
): Promise<ArenaDiffStat> {
	const head = (await worktrees.commit(worktree, "arena result")).head;
	const git = async (args: string[]): Promise<string> => {
		const result = await worktrees.git({ worktree }, [
			"diff",
			"--no-color",
			"--no-ext-diff",
			...args,
			from,
			head,
			...DIFF_PATHSPEC,
		]);
		if (result.exitCode !== 0) throw new Error(result.stderr.trim() || `git diff exited ${result.exitCode}`);
		return result.stdout;
	};
	const patch = await git([]);
	writeFileSync(diffPath, patch);
	return readNumstat(await git(["--numstat"]));
}

/** Validate a run request before creating worktrees or match directories. */
function validateRequest(request: ArenaRunRequest): void {
	if (request.prompt.trim().length === 0) throw new Error("arena run needs a prompt");
	const count = request.contenders.length;
	if (count < ARENA_MIN_CONTENDERS || count > ARENA_MAX_CONTENDERS) {
		throw new Error(`arena run takes ${ARENA_MIN_CONTENDERS} to ${ARENA_MAX_CONTENDERS} contenders, got ${count}`);
	}
	if (
		!Number.isInteger(request.timeoutSeconds) ||
		request.timeoutSeconds <= 0 ||
		request.timeoutSeconds > MAX_TIMEOUT_SECONDS
	) {
		throw new Error(`timeout must be a whole number from 1 to ${MAX_TIMEOUT_SECONDS} seconds`);
	}
	if (
		request.maxCostUsd !== null &&
		(!Number.isFinite(request.maxCostUsd) || request.maxCostUsd <= 0 || request.maxCostUsd > MAX_COST_USD)
	) {
		throw new Error(`max cost must be a positive number up to ${MAX_COST_USD}`);
	}
}

export function createArenaRunner(workspace: string, options?: ArenaRunnerOptions): ArenaRunner {
	const dataDir = arenaDataDir(workspace);
	const listeners = new Set<() => void>();
	let currentMatch: ArenaMatch | null = null;
	let running = false;
	let progress: string | null = null;
	let lastError: string | null = null;
	let activeAbort: AbortController | null = null;
	let activeRunPromise: Promise<ArenaMatch> | null = null;
	let emitTimer: ReturnType<typeof setTimeout> | null = null;

	const emitNow = (): void => {
		if (emitTimer !== null) {
			clearTimeout(emitTimer);
			emitTimer = null;
		}
		for (const listener of listeners) {
			try {
				listener();
			} catch {
				// Listener errors never break a running match.
			}
		}
	};

	const emitSoon = (): void => {
		if (emitTimer !== null) return;
		emitTimer = setTimeout(emitNow, UPDATE_COALESCE_MS);
	};

	const runContender = async (
		services: RunnerServices,
		match: ArenaMatch,
		contender: ArenaContender,
		dir: string,
		place: Place,
		request: ArenaRunRequest,
		inputs: ReadonlyArray<string>,
		stop: AbortSignal,
		save: () => void,
	): Promise<void> => {
		if (stop.aborted) return;
		contender.status = "running";
		save();
		emitNow();
		const startedAt = Date.now();
		let end: ExtensionRunEnd | null = null;
		let error: string | null = null;
		try {
			const { id } = await services.runs.start({
				prompt: request.prompt,
				connection: contender.connection,
				model: contender.model,
				...(place.worktree !== null ? { cwd: { worktree: place.worktree } } : {}),
				autonomy: request.autonomy,
				readOnly: match.isolation === "read-only",
				timeoutSeconds: request.timeoutSeconds,
				...(request.maxCostUsd !== null ? { maxCostUsd: request.maxCostUsd } : {}),
			});
			const cancelRun = (): void => void services.runs.cancel(id).catch(() => undefined);
			stop.addEventListener("abort", cancelRun, { once: true });
			if (stop.aborted) cancelRun();
			try {
				end = await followRun(services.runs, id, contenderStreamPath(dir, contender.index), emitSoon);
			} finally {
				stop.removeEventListener("abort", cancelRun);
			}
			if (end.error !== undefined) error = end.error;
		} catch (caught) {
			error = errorText(caught);
		}
		const durationMs = Date.now() - startedAt;
		let stream = readArenaStream("");
		try {
			stream = readArenaStream(readFileSync(contenderStreamPath(dir, contender.index), "utf8"));
		} catch {
			// Contender never wrote a stream.
		}
		let diff: ArenaDiffStat | null = null;
		let check: ArenaCheckFact | null = null;
		if (place.worktree !== null && place.inputsHead !== null) {
			try {
				diff = await captureDiff(
					services.worktrees,
					place.worktree,
					place.inputsHead,
					contenderDiffPath(dir, contender.index),
				);
			} catch (caught) {
				error = error ?? `diff: ${errorText(caught)}`;
			}
		}
		if (request.check !== null) {
			try {
				if (stop.aborted) throw new Error("canceled before the check ran");
				if (place.worktree !== null && inputs.length > 0) await services.worktrees.copy(place.worktree, inputs);
				const result = await services.verify.check(
					request.check,
					place.worktree !== null ? { worktree: place.worktree } : "workspace",
				);
				check = { id: request.check, exitCode: result.exitCode, tail: result.text.trim().slice(-CHECK_TAIL_CHARS) };
			} catch (caught) {
				check = { id: request.check, exitCode: null, tail: errorText(caught) };
			}
		}
		const exitCode = end?.exitCode ?? null;
		const timedOut = end?.outcome === "timed_out" || exitCode === 124;
		const stderrTail = (end?.stderrTail ?? "").trim().split("\n").slice(-3).join("\n");
		const facts: ArenaFacts = {
			exitCode,
			timedOut,
			durationMs,
			sessionId: stream.sessionId,
			turns: stream.turns,
			toolCalls: stream.toolCalls,
			toolErrors: stream.toolErrors,
			writes: contenderWrites(stream.writes, diff),
			blocks: stream.blocks,
			totalTokens: stream.totalTokens,
			cost: stream.cost,
			finalText: stream.finalText,
			diff,
			check,
			...(stream.autonomy !== null ? { autonomy: stream.autonomy } : {}),
			error: error ?? (exitCode !== null && exitCode !== 0 && stderrTail.length > 0 ? stderrTail : null),
		};
		contender.facts = facts;
		contender.status = timedOut ? "timed-out" : exitCode === 0 ? "done" : "failed";
		save();
		progress = `contender ${labelForContender(match, contender.index)} ${contender.status}`;
		emitNow();
	};

	const executeMatch = async (request: ArenaRunRequest, abort: AbortController): Promise<ArenaMatch> => {
		validateRequest(request);
		const standing = options?.standingTurnConstraints?.();
		if (request.check !== null && standing !== undefined && !turnDelegatesTool(standing, "verify")) {
			throw new Error("arena: check verification is outside this session's delegated tool scope");
		}
		const services = createServices(workspace, options);
		let inputs: ReadonlyArray<string> = [];
		try {
			if (request.check !== null) {
				const resolution = await services.verify.resolve(request.check);
				if (!resolution.ok) throw new Error(`arena --check ${request.check}: ${resolution.message}`);
				inputs = resolution.inputs;
			}
			const base = request.readOnly ? null : await baselineOf(services.worktrees);
			const refusal = await services.runs.refusal({ autonomy: request.autonomy, readOnly: base === null });
			if (refusal !== null) throw new Error(refusal);
			const id = newArenaMatchId();
			const seed = request.seed ?? newArenaSeed();
			const match: ArenaMatch = {
				schemaVersion: ARENA_SCHEMA_VERSION,
				id,
				createdAt: new Date().toISOString(),
				completedAt: null,
				status: "running",
				prompt: request.prompt,
				suite: request.suite,
				root: base?.root ?? workspace,
				baselineSha: base?.sha ?? null,
				isolation: base === null ? "read-only" : "worktree",
				autonomy: request.autonomy,
				seed,
				order: blindOrder(request.contenders.length, seed),
				timeoutSeconds: request.timeoutSeconds,
				maxCostUsd: request.maxCostUsd,
				check: request.check,
				contenders: request.contenders.map((spec, index) => ({ ...spec, index, status: "pending", facts: null })),
				error: null,
			};
			currentMatch = match;
			lastError = null;
			progress = `preparing ${match.contenders.length} contender ${match.isolation === "worktree" ? "worktrees" : "runs"}...`;
			const dir = matchDir(dataDir, id);
			const save = (): void => writeMatch(dataDir, match);
			save();
			emitNow();

			const places: Place[] = match.contenders.map(() => ({ worktree: null, inputsHead: null }));
			try {
				if (base !== null) {
					// Worktrees are created in blind-slot order (A first), never input position order.
					for (const index of match.order) {
						if (abort.signal.aborted) break;
						const created = await services.worktrees.create({ base: base.sha });
						const place = places[index] as Place;
						place.worktree = created.id;
						if (inputs.length > 0) {
							try {
								await services.worktrees.copy(created.id, inputs);
							} catch {
								// Repeated before the check where a refusal reports as the check verdict.
							}
						}
						place.inputsHead = (await services.worktrees.commit(created.id, "arena inputs")).head;
					}
				}
				progress = `${match.contenders.length} contenders running (${match.isolation})`;
				emitNow();
				const halt = new AbortController();
				const stop = AbortSignal.any([abort.signal, halt.signal]);
				const settled = await Promise.allSettled(
					match.contenders.map(async (contender) => {
						try {
							await runContender(
								services,
								match,
								contender,
								dir,
								places[contender.index] as Place,
								request,
								inputs,
								stop,
								save,
							);
						} catch (caught) {
							if (contender.status === "pending" || contender.status === "running") contender.status = "failed";
							halt.abort();
							throw caught;
						}
					}),
				);
				const failure = settled.find((outcome): outcome is PromiseRejectedResult => outcome.status === "rejected");
				if (failure !== undefined) throw failure.reason;
				if (abort.signal.aborted) {
					match.status = "failed";
					match.error = "canceled before every contender finished";
				} else {
					match.status = "complete";
				}
			} catch (caught) {
				match.status = "failed";
				match.error = errorText(caught);
				lastError = match.error;
			} finally {
				for (const place of places) {
					if (place.worktree === null) continue;
					try {
						await services.worktrees.remove(place.worktree);
					} catch (caught) {
						match.error = match.error ?? `worktree cleanup: ${errorText(caught)}`;
					}
				}
				match.completedAt = new Date().toISOString();
				save();
				progress = match.status === "complete" ? "match complete — ready to vote blind" : (match.error ?? "match failed");
			}
			return match;
		} finally {
			await services.dispose();
		}
	};

	return {
		dataDir,
		snapshot(): ArenaRunnerSnapshot {
			return { match: currentMatch, running, progress, error: lastError };
		},
		start(request: ArenaRunRequest): Promise<ArenaMatch> {
			if (running && activeRunPromise !== null) {
				return Promise.reject(new Error("an arena match is already running; cancel it before starting another"));
			}
			const abort = new AbortController();
			activeAbort = abort;
			running = true;
			lastError = null;
			progress = "starting arena match...";
			emitNow();
			const promise = executeMatch(request, abort)
				.catch((caught) => {
					lastError = errorText(caught);
					progress = lastError;
					throw caught;
				})
				.finally(() => {
					running = false;
					if (activeAbort === abort) activeAbort = null;
					if (activeRunPromise === promise) activeRunPromise = null;
					emitNow();
				});
			activeRunPromise = promise;
			return promise;
		},
		cancel(): void {
			if (!running || activeAbort === null) return;
			progress = "canceling contenders and cleaning up worktrees...";
			activeAbort.abort();
			emitNow();
		},
		subscribe(listener: () => void): () => void {
			listeners.add(listener);
			return () => {
				listeners.delete(listener);
			};
		},
		async dispose(): Promise<void> {
			if (emitTimer !== null) {
				clearTimeout(emitTimer);
				emitTimer = null;
			}
			activeAbort?.abort();
			if (activeRunPromise !== null) await activeRunPromise.catch(() => undefined);
			listeners.clear();
		},
	};
}
