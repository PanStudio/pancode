// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
/**
 * Live Campaign runner for the built-in `/campaign` TUI surface.
 *
 * Reuses PanCode's existing extension work services (`runs`, `verify`) and
 * isolated run homes (`PANCODE_DATA_DIR`/`STATE`/`CACHE` under `<entry>/home`,
 * beside the operator's read-only config and installed components) so every
 * safety rail holds identically to `extension:campaign`.
 *
 * Writes schemaVersion 3 `entry.json`, `run.stdout.log`, `run.stderr.log` and
 * `campaign.json` under `.pancode/data/campaign/<id>/` (or an explicit `--out`
 * directory), 1:1 interoperable with `pancode campaign run`.
 */
import {
	closeSync,
	copyFileSync,
	existsSync,
	lstatSync,
	mkdirSync,
	openSync,
	readdirSync,
	readlinkSync,
	realpathSync,
	rmSync,
	statSync,
	symlinkSync,
	writeFileSync,
	writeSync,
} from "node:fs";
import os from "node:os";
import { isAbsolute, join, relative, resolve, sep } from "node:path";
import type { ExtensionRunCommandResult, ExtensionRunEnd, ExtensionWorkPlace } from "@pancode/sdk/extension";
import { makeDirectorySync } from "../core/make-directory.js";
import { resolvePackageRoot } from "../core/package-root.js";
import { canonicalizeRawPath } from "../core/path-canonical.js";
import { isReservedPresetName } from "../core/presets.js";
import { presetLeaves } from "../core/session-routing.js";
import { readLayeredSettings } from "../core/settings-layers.js";
import { type TurnConstraints, turnDelegatesTool } from "../core/turn-constraints.js";
import { pancodeConfigDir } from "../core/xdg.js";
import {
	type PancodeLaunch,
	presetConnectionsFromSettings,
	type RunEnvPolicy,
	selfPancodeLaunch,
} from "../domains/extensions/services/run-env.js";
import { createExtensionRunService, type ExtensionRunService } from "../domains/extensions/services/runs.js";
import {
	createExtensionCheckReceipts,
	createExtensionVerifyService,
	type ExtensionVerifyService,
} from "../domains/extensions/services/verify.js";
import { OPERATOR_COMPONENTS_ENV, operatorComponentsDir } from "../domains/install/components.js";
import { containedYoloRefusal } from "../domains/safety/contained-yolo.js";
import { loadRunDigest } from "../domains/session/run-digest.js";
import {
	campaignDataDir,
	campaignEntryDirName,
	emptyCampaignDigest,
	isValidCampaignLabel,
	newCampaignId,
	readCampaignContextFacts,
	summarizeCampaign,
	writeCampaignEntry,
	writeCampaignManifest,
} from "../lib/campaign/store.js";
import {
	CAMPAIGN_MAX_ENTRIES,
	CAMPAIGN_MAX_REPEAT,
	CAMPAIGN_SCHEMA_VERSION,
	type CampaignEntryCompletion,
	type CampaignEntryResult,
	type CampaignEntryStatus,
	type CampaignEntryVerification,
	type CampaignGrade,
	type CampaignProbe,
	type CampaignProbeResult,
	type CampaignRecord,
	type CampaignRunRequest,
	type CampaignScriptedAnswer,
	type CampaignSummary,
	type CampaignUnscriptedQuestion,
} from "../lib/campaign/types.js";
import { OPERATOR_PROGRAMS_ENV, operatorProgramsRoot } from "../lib/programs/paths.js";

const RUN_END_SCHEMA_VERSION = 3;
const RUN_TIMEOUT_EXIT = 124;
const RUN_UNSCRIPTED_EXIT = 5;
const PROBE_TIMEOUT_SECONDS = 120;
const PROBE_TEXT_MAX = 4000;
const ERROR_TAIL_LINES = 3;
const FRAME_PAGE = 500;
const FRAME_WAIT_MS = 10_000;
const MAX_TIMEOUT_SECONDS = 86_400;

export interface ActiveCampaignState {
	summary: CampaignSummary;
	progress: string;
	running: boolean;
}

export interface CampaignRunner {
	readonly workspace: string;
	active(): ActiveCampaignState | null;
	subscribe(listener: () => void): () => void;
	start(request: CampaignRunRequest): Promise<CampaignSummary>;
	cancel(): void;
	dispose(): Promise<void>;
}

export interface CampaignRunnerOptions {
	standingTurnConstraints?: () => TurnConstraints | undefined;
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
	typeof value === "object" && value !== null && !Array.isArray(value);

const errorText = (error: unknown): string => (error instanceof Error ? error.message : String(error));

function isSameOrInside(child: string, parent: string): boolean {
	const rel = relative(parent, child);
	return rel === "" || (!rel.startsWith("..") && !isAbsolute(rel));
}

function physicalPath(target: string): string {
	try {
		return realpathSync(target);
	} catch {
		return canonicalizeRawPath(target, "/") ?? resolve(target);
	}
}

function processEnv(): Record<string, string> {
	const env: Record<string, string> = {};
	for (const [key, value] of Object.entries(process.env)) {
		if (value !== undefined) env[key] = value;
	}
	return env;
}

function resolvePancodeLaunch(): PancodeLaunch {
	const packaged = join(resolvePackageRoot(), "dist", "cli", "index.js");
	if (existsSync(packaged)) return selfPancodeLaunch(packaged);
	const entry = process.argv[1];
	if (entry !== undefined) return selfPancodeLaunch(entry);
	throw new Error("cannot locate the pancode CLI entry point to launch campaign entries");
}

function stderrTail(text: string): string | null {
	const lines = text
		.trim()
		.split("\n")
		.slice(-ERROR_TAIL_LINES)
		.map((line) => line.replace(/^error: /u, ""))
		.join("\n");
	return lines.length > 0 ? lines : null;
}

function statusOf(end: ExtensionRunEnd, stopped: boolean): CampaignEntryStatus {
	if (stopped || end.outcome === "canceled") return "canceled";
	if (end.exitCode === RUN_TIMEOUT_EXIT || (end.outcome === "timed_out" && end.end === null)) return "timed-out";
	if (end.exitCode === null) return "error";
	if (end.exitCode === 0) return "completed";
	if (end.exitCode === RUN_UNSCRIPTED_EXIT) return "unscripted";
	return "failed";
}

const COMPLETION_STATES = new Set(["done", "partly_done", "not_done"]);

function readRunEnd(frame: Readonly<Record<string, unknown>> | null): {
	completion: CampaignEntryCompletion | null;
	verification: CampaignEntryVerification | null;
} {
	if (frame === null || frame.type !== "run_end" || frame.schemaVersion !== RUN_END_SCHEMA_VERSION) {
		return { completion: null, verification: null };
	}
	const strings = (value: unknown): string[] =>
		Array.isArray(value) ? value.filter((item): item is string => typeof item === "string") : [];
	const raw = frame.completion;
	const completion: CampaignEntryCompletion | null =
		isRecord(raw) && typeof raw.assessed === "string"
			? {
					claimed:
						typeof raw.claimed === "string" && COMPLETION_STATES.has(raw.claimed)
							? (raw.claimed as CampaignEntryCompletion["claimed"])
							: null,
					assessed: COMPLETION_STATES.has(raw.assessed) ? (raw.assessed as CampaignEntryCompletion["assessed"]) : "unknown",
					facts: strings(raw.facts),
				}
			: null;
	const causes = Array.isArray(frame.causes) ? frame.causes : [];
	const checks = isRecord(frame.verify) && Array.isArray(frame.verify.checks) ? frame.verify.checks : [];
	return {
		completion,
		verification: {
			outcome: typeof frame.outcome === "string" ? frame.outcome : "unknown",
			outcomeDetail: typeof frame.outcomeDetail === "string" ? frame.outcomeDetail : null,
			causes: strings(causes.map((cause) => (isRecord(cause) ? cause.code : undefined))),
			checks: checks.flatMap((check) =>
				isRecord(check) && typeof check.command === "string" && typeof check.status === "string"
					? [{ command: check.command, status: check.status }]
					: [],
			),
		},
	};
}

function readScriptedAnswers(frame: Readonly<Record<string, unknown>> | null): CampaignScriptedAnswer[] {
	if (frame === null || !Array.isArray(frame.scriptedAnswers)) return [];
	const out: CampaignScriptedAnswer[] = [];
	for (const item of frame.scriptedAnswers) {
		if (!isRecord(item) || typeof item.rule !== "string") continue;
		if (item.unused === true) {
			out.push({ rule: item.rule, unused: true, ...(typeof item.file === "string" ? { file: item.file } : {}) });
			continue;
		}
		if (typeof item.answer !== "string") continue;
		out.push({
			rule: item.rule,
			answer: item.answer,
			...(typeof item.header === "string" ? { header: item.header } : {}),
			...(typeof item.question === "string" ? { question: item.question } : {}),
			...(typeof item.file === "string" ? { file: item.file } : {}),
		});
	}
	return out;
}

function parseUnscriptedQuestion(stderr: string): CampaignUnscriptedQuestion | undefined {
	const match = /pancode run: unscripted question \(([^)]+)\): ([^;\n]+)/u.exec(stderr);
	if (match === null) return undefined;
	const descriptor = match[1] ?? "";
	const reason = (match[2] ?? "").trim();
	const unquote = (raw: string | undefined): string | undefined => {
		if (raw === undefined) return undefined;
		try {
			const parsed = JSON.parse(raw) as unknown;
			return typeof parsed === "string" ? parsed : raw;
		} catch {
			return raw;
		}
	};
	const header = unquote(/\bheader ("(?:[^"\\]|\\.)*")/u.exec(descriptor)?.[1]);
	const checkpoint = unquote(/\bid ("(?:[^"\\]|\\.)*")/u.exec(descriptor)?.[1]);
	const question = unquote(/\bquestion ("(?:[^"\\]|\\.)*")/u.exec(descriptor)?.[1]);
	return {
		kind: checkpoint !== undefined ? "extension-interview" : "ask-user",
		...(header !== undefined ? { header } : {}),
		...(checkpoint !== undefined ? { checkpoint } : {}),
		...(question !== undefined ? { question } : {}),
		reason,
	};
}

function readProbe(probe: CampaignProbe, result: ExtensionRunCommandResult): CampaignProbeResult {
	const base = { extension: probe.extension, command: probe.command };
	if (result.exitCode !== 0) {
		return {
			...base,
			exitCode: result.exitCode,
			text: null,
			data: null,
			error: result.error ?? stderrTail(result.stderrTail) ?? "probe failed",
		};
	}
	try {
		const parsed = JSON.parse(result.stdout.trim()) as { output?: { text?: unknown; data?: unknown } };
		const text = typeof parsed.output?.text === "string" ? parsed.output.text.trim().slice(0, PROBE_TEXT_MAX) : null;
		return { ...base, exitCode: 0, text, data: parsed.output?.data ?? null, error: null };
	} catch (error) {
		return { ...base, exitCode: 0, text: null, data: null, error: `unreadable --json result: ${errorText(error)}` };
	}
}

const FIXTURE_SKIP_SUFFIXES = [
	join(".pancode", "data", "campaign"),
	join(".pancode", "data", "arena"),
	join(".pancode", "data", "research"),
	join(".pancode", "worktrees"),
] as const;

function shouldSkipFixturePath(source: string, absExclude: string, physExclude: string, absProject: string): boolean {
	const absSource = resolve(source);
	if (isSameOrInside(absSource, absExclude) || isSameOrInside(absSource, absProject)) return true;
	const physSource = physicalPath(absSource);
	if (isSameOrInside(physSource, physExclude)) return true;
	return FIXTURE_SKIP_SUFFIXES.some((suffix) => absSource.endsWith(`${sep}${suffix}`));
}

/**
 * Copy a fixture directory into `project`, skipping the campaign output root itself
 * (so running against the current workspace never recurses into `.pancode/data/campaign`
 * or trips `cpSync`'s destination-inside-source refusal) and replacing masked special
 * files with empty files.
 */
function copyFixture(fixture: string, project: string, excludeRoot: string): void {
	const absExclude = resolve(excludeRoot);
	const physExclude = physicalPath(absExclude);
	const absProject = resolve(project);
	const copyTree = (srcDir: string, destDir: string): void => {
		makeDirectorySync(destDir);
		for (const name of readdirSync(srcDir)) {
			const srcPath = join(srcDir, name);
			if (shouldSkipFixturePath(srcPath, absExclude, physExclude, absProject)) continue;
			const destPath = join(destDir, name);
			const stat = lstatSync(srcPath);
			if (stat.isDirectory()) {
				const existing = lstatSync(destPath, { throwIfNoEntry: false });
				if (existing !== undefined && !existing.isDirectory()) {
					rmSync(destPath, { recursive: true, force: true });
				}
				copyTree(srcPath, destPath);
			} else if (stat.isSymbolicLink()) {
				if (lstatSync(destPath, { throwIfNoEntry: false }) !== undefined) {
					rmSync(destPath, { recursive: true, force: true });
				}
				const target = readlinkSync(srcPath);
				if (process.platform === "win32") {
					const targetIsDir = statSync(srcPath, { throwIfNoEntry: false })?.isDirectory() === true;
					symlinkSync(target, destPath, targetIsDir ? "junction" : "file");
				} else {
					symlinkSync(target, destPath);
				}
			} else if (stat.isFile()) {
				const existing = lstatSync(destPath, { throwIfNoEntry: false });
				if (existing !== undefined && (existing.isSymbolicLink() || existing.isDirectory())) {
					rmSync(destPath, { recursive: true, force: true });
				}
				copyFileSync(srcPath, destPath);
			} else {
				const existing = lstatSync(destPath, { throwIfNoEntry: false });
				if (existing !== undefined && (existing.isSymbolicLink() || existing.isDirectory())) {
					rmSync(destPath, { recursive: true, force: true });
				}
				writeFileSync(destPath, "");
			}
		}
	};
	copyTree(fixture, project);
}

function buildRunEnvPolicy(workspace: string): RunEnvPolicy {
	const current = readLayeredSettings(workspace).settings;
	return {
		connections: current.connections,
		passEnv: current.safety.sandboxPassEnv,
		defaultConnection: presetLeaves(current).chat.connection,
		presetConnections: presetConnectionsFromSettings(current),
	};
}

async function gradeEntry(
	verify: ExtensionVerifyService,
	grader: string,
	project: string,
	excludeRoot: string,
	signal: AbortSignal,
): Promise<CampaignGrade> {
	const grade: CampaignGrade = { checks: [], passed: 0, total: 0, error: null };
	try {
		copyFixture(grader, project, excludeRoot);
		const declared = await verify.list({ path: project });
		grade.total = declared.length;
		for (const check of declared) {
			if (signal.aborted) break;
			const result = await verify.check(check.id, { path: project });
			const passed = result.validation === "passed" || (result.validation === "exit-code" && result.exitCode === 0);
			grade.checks.push({
				id: check.id,
				execution: result.execution,
				validation: result.validation,
				exitCode: result.exitCode,
				durationMs: result.durationMs,
				passed,
			});
			if (passed) grade.passed++;
		}
	} catch (error) {
		grade.error = errorText(error);
	}
	return grade;
}

async function followRun(
	runs: ExtensionRunService,
	id: string,
	stdoutPath: string,
	signal: AbortSignal,
	onFrame: () => void,
): Promise<ExtensionRunEnd> {
	const cancel = (): void => void runs.cancel(id).catch(() => undefined);
	signal.addEventListener("abort", cancel, { once: true });
	if (signal.aborted) cancel();
	const fd = openSync(stdoutPath, "w");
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
		signal.removeEventListener("abort", cancel);
	}
	return runs.wait(id);
}

export function createCampaignRunner(workspace: string, options?: CampaignRunnerOptions): CampaignRunner {
	const listeners = new Set<() => void>();
	const notify = (): void => {
		for (const listener of listeners) {
			try {
				listener();
			} catch {
				// Listener errors never break a running campaign.
			}
		}
	};

	let current: {
		record: CampaignRecord;
		progress: string;
		running: boolean;
		controller: AbortController;
		runs: ExtensionRunService;
	} | null = null;

	const validateRequest = (request: CampaignRunRequest): { fixture: string; out: string; id: string } => {
		if (request.prompt.trim().length === 0) throw new Error("campaign needs a non-empty prompt");
		if (request.roster.length === 0) throw new Error("campaign needs at least one roster entry");
		if (!Number.isInteger(request.repeat) || request.repeat < 1 || request.repeat > CAMPAIGN_MAX_REPEAT) {
			throw new Error(`repeat must be a whole number from 1 to ${CAMPAIGN_MAX_REPEAT}`);
		}
		if (request.repeat * request.roster.length > CAMPAIGN_MAX_ENTRIES) {
			throw new Error(
				`campaign has ${request.repeat * request.roster.length} entries (${request.roster.length} roster x ${request.repeat} repeat), exceeding the limit of ${CAMPAIGN_MAX_ENTRIES}`,
			);
		}
		if (
			!Number.isInteger(request.timeoutSeconds) ||
			request.timeoutSeconds < 1 ||
			request.timeoutSeconds > MAX_TIMEOUT_SECONDS
		) {
			throw new Error(`timeout must be between 1 and ${MAX_TIMEOUT_SECONDS} seconds`);
		}
		if (request.arm !== null && !isValidCampaignLabel(request.arm)) {
			throw new Error(`invalid arm label '${request.arm}'`);
		}
		if (
			request.preset !== undefined &&
			(!/^[A-Za-z0-9][A-Za-z0-9._:/@+-]{0,199}$/u.test(request.preset) || isReservedPresetName(request.preset))
		) {
			throw new Error(`invalid preset name '${request.preset}'`);
		}
		const fixture = resolve(workspace, request.fixture);
		if (statSync(fixture, { throwIfNoEntry: false })?.isDirectory() !== true) {
			throw new Error(`fixture directory does not exist: ${fixture}`);
		}
		if (request.grader !== null) {
			const grader = resolve(workspace, request.grader);
			if (statSync(grader, { throwIfNoEntry: false })?.isDirectory() !== true) {
				throw new Error(`grader directory does not exist: ${grader}`);
			}
			if (!existsSync(join(grader, ".pancode", "verifiers.yaml"))) {
				throw new Error(`grader has no .pancode/verifiers.yaml: ${grader}`);
			}
		}
		if (request.autonomy === "yolo") {
			const refusal = containedYoloRefusal("campaign entries");
			if (refusal !== null) throw new Error(refusal);
		}
		const standing = options?.standingTurnConstraints?.();
		if (standing?.readOnly === true) {
			throw new Error("campaign: writable runs are refused in a read-only session");
		}
		if (request.grader !== null && standing !== undefined && !turnDelegatesTool(standing, "verify")) {
			throw new Error("campaign: grader verification is outside this session's delegated tool scope");
		}
		if (
			request.probe !== null &&
			standing !== undefined &&
			(standing.delegation === "forbidden" ||
				standing.allowedTools !== undefined ||
				standing.delegatedTools !== undefined ||
				(standing.deniedTools?.length ?? 0) > 0 ||
				standing.skills === "disabled")
		) {
			throw new Error("campaign: --probe extension command cannot enforce this session's tool constraints");
		}
		const id = newCampaignId();
		const out = request.out !== null ? resolve(workspace, request.out) : join(campaignDataDir(workspace), id);
		if (resolve(out) === resolve(fixture) || physicalPath(out) === physicalPath(fixture)) {
			throw new Error(`--out ${out} cannot be the same directory as --fixture`);
		}
		if (request.grader !== null) {
			const grader = resolve(workspace, request.grader);
			if (isSameOrInside(out, grader) || isSameOrInside(physicalPath(out), physicalPath(grader))) {
				throw new Error(`--out ${out} is inside --grader ${grader}`);
			}
		}
		const outLstat = lstatSync(out, { throwIfNoEntry: false });
		if (outLstat !== undefined) {
			const outStat = statSync(out, { throwIfNoEntry: false });
			if (outStat?.isDirectory() !== true) {
				throw new Error(`--out ${out} exists and is not a directory`);
			}
			if (readdirSync(out).length > 0) {
				throw new Error(`--out ${out} already holds files; name an absent or empty directory`);
			}
		}
		return { fixture, out, id };
	};

	const executeCampaign = async (
		request: CampaignRunRequest,
		fixture: string,
		out: string,
		record: CampaignRecord,
		runs: ExtensionRunService,
		verify: ExtensionVerifyService,
		controller: AbortController,
	): Promise<void> => {
		const { signal } = controller;
		const answersText = request.answers.trim().length > 0 ? request.answers : "answers: []\n";
		const graderDir = request.grader !== null ? resolve(workspace, request.grader) : null;

		let fatalError: string | null = null;
		const persistEntryAndManifest = (entry: CampaignEntryResult): void => {
			try {
				writeCampaignEntry(entry.dir, entry);
			} catch (error) {
				entry.error = entry.error ?? `write entry: ${errorText(error)}`;
			}
			try {
				writeCampaignManifest(out, record);
			} catch (error) {
				fatalError = fatalError ?? `write manifest: ${errorText(error)}`;
			}
		};

		try {
			let slot = 0;
			for (let repetition = 0; repetition < request.repeat; repetition++) {
				const pass = request.repeat > 1 ? `pass ${repetition + 1}/${request.repeat} ` : "";
				for (const [index, rosterEntry] of request.roster.entries()) {
					const entry = record.entries[slot];
					slot++;
					if (!entry) continue;
					const lead = `${pass}${index + 1}/${request.roster.length} ${rosterEntry.label}`;
					if (signal.aborted) {
						entry.status = "canceled";
						entry.error = "canceled before it started";
						persistEntryAndManifest(entry);
						notify();
						continue;
					}
					entry.status = "running";
					entry.startedAt = new Date().toISOString();
					if (current) current.progress = `${lead}: running`;
					try {
						makeDirectorySync(entry.dir);
						writeCampaignEntry(entry.dir, entry);
						writeCampaignManifest(out, record);
						notify();

						const project = join(entry.dir, "project");
						const home = join(entry.dir, "home");
						copyFixture(fixture, project, out);
						mkdirSync(home, { mode: 0o700 });
						const started = performance.now();
						const preset = rosterEntry.preset ?? request.preset;
						const { id: runId } = await runs.start({
							prompt: request.prompt,
							connection: rosterEntry.connection,
							model: rosterEntry.model,
							...(preset !== undefined ? { preset } : {}),
							...(rosterEntry.thinking !== null ? { thinking: rosterEntry.thinking } : {}),
							cwd: { path: project },
							home,
							autonomy: request.autonomy,
							answers: answersText,
							timeoutSeconds: request.timeoutSeconds,
						});
						const end = await followRun(runs, runId, join(entry.dir, "run.stdout.log"), signal, notify);
						entry.wallMs = Math.round(performance.now() - started);
						writeFileSync(join(entry.dir, "run.stderr.log"), end.stderrTail, "utf8");
						entry.exitCode = end.exitCode;
						entry.status = statusOf(end, signal.aborted);
						if (entry.status !== "completed") {
							entry.error = end.error ?? stderrTail(end.stderrTail);
						}
						Object.assign(entry, readRunEnd(end.end));
						const scripted = readScriptedAnswers(end.end);
						if (scripted.length > 0) entry.scriptedAnswers = scripted;
						try {
							entry.metrics = await runs.digest(runId);
						} catch (error) {
							entry.error = entry.error ?? `metrics: ${errorText(error)}`;
						}
						if (entry.status === "unscripted") {
							const unscripted = parseUnscriptedQuestion(end.stderrTail);
							if (unscripted !== undefined) entry.unscripted = unscripted;
							if (entry.metrics.gates.unscripted === 0) {
								entry.metrics = { ...entry.metrics, gates: { ...entry.metrics.gates, unscripted: 1 } };
							}
						}
						if (request.probe !== null && entry.status !== "canceled") {
							try {
								const answer = await runs.command({
									extension: request.probe.extension,
									command: request.probe.command,
									cwd: { path: project },
									home,
									timeoutSeconds: PROBE_TIMEOUT_SECONDS,
								});
								entry.desk = readProbe(request.probe, answer);
							} catch (error) {
								entry.desk = { ...request.probe, exitCode: null, text: null, data: null, error: errorText(error) };
							}
						}
						entry.context = readCampaignContextFacts(home);
						if (graderDir !== null && entry.status !== "canceled") {
							if (current) current.progress = `${lead}: grading`;
							notify();
							entry.grade = await gradeEntry(verify, graderDir, project, out, signal);
						}
						if (
							entry.status === "completed" &&
							(entry.completion?.claimed === "not_done" || entry.completion?.assessed === "not_done")
						) {
							entry.status = "failed";
							entry.error = entry.error ?? "entry declared not_done";
						}
					} catch (error) {
						entry.status = "error";
						entry.error = errorText(error);
					}
					if (current) current.progress = `${lead}: ${entry.status}`;
					persistEntryAndManifest(entry);
					notify();
				}
			}
		} catch (error) {
			fatalError = errorText(error);
		} finally {
			record.canceled = signal.aborted;
			record.completedAt = new Date().toISOString();
			try {
				writeCampaignManifest(out, record);
			} catch (error) {
				fatalError = fatalError ?? `write manifest: ${errorText(error)}`;
			}
			if (current && current.record.id === record.id) {
				current.running = false;
				current.progress = fatalError !== null ? `error: ${fatalError}` : signal.aborted ? "canceled" : "complete";
			}
			await runs.dispose().catch(() => undefined);
			notify();
		}
	};

	return {
		workspace,
		active: () =>
			current
				? {
						summary: summarizeCampaign(current.record),
						progress: current.progress,
						running: current.running,
					}
				: null,
		subscribe: (listener) => {
			listeners.add(listener);
			return () => {
				listeners.delete(listener);
			};
		},
		start: async (request) => {
			if (current?.running) {
				throw new Error("a campaign is already running; cancel it before starting another");
			}
			const { fixture, out, id } = validateRequest(request);
			makeDirectorySync(out);
			const outCanonical = canonicalizeRawPath(out, "/") ?? out;
			const launch = resolvePancodeLaunch();
			const env = processEnv();
			const resolveRunPlace = (
				place: ExtensionWorkPlace,
			): { cwd: string; workspaceRoot: string; envPolicy?: RunEnvPolicy } => {
				if (place === "workspace") return { cwd: workspace, workspaceRoot: workspace };
				if ("path" in place) {
					const canonical = canonicalizeRawPath(place.path, "/") ?? place.path;
					return { cwd: canonical, workspaceRoot: canonical, envPolicy: buildRunEnvPolicy(canonical) };
				}
				throw new Error("campaign runs use project copies");
			};
			const resolveVerifyPlace = async (place: ExtensionWorkPlace): Promise<{ cwd: string; root: string }> => {
				const resolved = resolveRunPlace(place);
				return { cwd: resolved.cwd, root: resolved.workspaceRoot };
			};
			const tempRoot = join(os.tmpdir(), "pancode-tui-campaign");
			makeDirectorySync(tempRoot, 0o700);
			const runs = createExtensionRunService({
				ceilings: {
					maxConcurrent: 1,
					autonomy: ["default", "yolo"],
					maxCostUsd: null,
					maxTimeoutSeconds: MAX_TIMEOUT_SECONDS,
					commands: true,
				},
				launch,
				sourceEnv: env,
				envPolicy: buildRunEnvPolicy(workspace),
				yoloRefusal: () => containedYoloRefusal("campaign entries"),
				resolvePlace: resolveRunPlace,
				tempRoot,
				readOnly: () => options?.standingTurnConstraints?.()?.readOnly === true,
				...(options?.standingTurnConstraints !== undefined ? { toolConstraints: options.standingTurnConstraints } : {}),
				homes: {
					writeRoots: [outCanonical],
					env: (home) => ({
						PANCODE_CONFIG_DIR: pancodeConfigDir(),
						PANCODE_DATA_DIR: join(home, "data"),
						PANCODE_STATE_DIR: join(home, "state"),
						PANCODE_CACHE_DIR: join(home, "cache"),
						[OPERATOR_COMPONENTS_ENV]: operatorComponentsDir(),
						[OPERATOR_PROGRAMS_ENV]: operatorProgramsRoot(),
					}),
					digest: loadRunDigest,
				},
			});
			const verify = createExtensionVerifyService({
				settings: () => readLayeredSettings(workspace).settings,
				resolvePlace: resolveVerifyPlace,
				receipts: createExtensionCheckReceipts(64),
				launch,
				sourceEnv: env,
				get envPolicy() {
					return buildRunEnvPolicy(workspace);
				},
			});

			const answersText = request.answers.trim().length > 0 ? request.answers : "answers: []\n";
			const answersRefusal = await runs.refusal({ answers: answersText });
			if (answersRefusal !== null) {
				await runs.dispose().catch(() => undefined);
				throw new Error(`answers file refused: ${answersRefusal}`);
			}

			const entries: CampaignEntryResult[] = [];
			for (let repetition = 0; repetition < request.repeat; repetition++) {
				for (const [index, entry] of request.roster.entries()) {
					const dir = join(out, campaignEntryDirName(index, entry.label, repetition, request.repeat));
					const preset = entry.preset ?? request.preset;
					entries.push({
						schemaVersion: CAMPAIGN_SCHEMA_VERSION,
						arm: request.arm,
						index,
						repetition,
						label: entry.label,
						connection: entry.connection,
						model: entry.model,
						thinking: entry.thinking,
						...(preset !== undefined ? { preset } : {}),
						status: "queued",
						exitCode: null,
						startedAt: null,
						wallMs: null,
						dir,
						metrics: emptyCampaignDigest(),
						completion: null,
						verification: null,
						grade: null,
						context: null,
						desk: null,
						error: null,
					});
				}
			}

			const record: CampaignRecord = {
				schemaVersion: CAMPAIGN_SCHEMA_VERSION,
				id,
				fixture,
				answers: request.answersFile,
				prompt: request.prompt,
				out,
				timeoutSeconds: request.timeoutSeconds,
				repeat: request.repeat,
				autonomy: request.autonomy,
				grader: request.grader !== null ? resolve(workspace, request.grader) : null,
				arm: request.arm,
				...(request.preset !== undefined ? { preset: request.preset } : {}),
				startedAt: new Date().toISOString(),
				completedAt: null,
				canceled: false,
				entries,
			};
			writeCampaignManifest(out, record);

			const controller = new AbortController();
			current = { record, progress: "starting", running: true, controller, runs };
			notify();

			void executeCampaign(request, fixture, out, record, runs, verify, controller).catch((error) => {
				if (current && current.record.id === record.id) {
					current.running = false;
					current.progress = `error: ${errorText(error)}`;
				}
				notify();
			});
			return summarizeCampaign(record);
		},
		cancel: () => {
			if (!current?.running) return;
			current.progress = "canceling...";
			current.controller.abort();
			notify();
		},
		dispose: async () => {
			if (!current) return;
			current.controller.abort();
			await current.runs.dispose().catch(() => undefined);
			current = null;
		},
	};
}
