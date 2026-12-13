import {
	closeSync,
	cpSync,
	lstatSync,
	mkdirSync,
	openSync,
	readFileSync,
	renameSync,
	writeFileSync,
	writeSync,
} from "node:fs";
import { basename, join } from "node:path";
import type {
	ExtensionContextV2,
	ExtensionRunCommandResult,
	ExtensionRunEnd,
	ExtensionRuns,
	ExtensionVerify,
} from "pancode/sdk/extension";
import { type CampaignHost, CampaignUsageError } from "./cli.ts";
import { readContextFacts } from "./context-facts.ts";
import {
	CAMPAIGN_SCHEMA_VERSION,
	type CampaignEntryCompletion,
	type CampaignEntryResult,
	type CampaignEntryStatus,
	type CampaignEntryVerification,
	type CampaignGrade,
	type CampaignInput,
	type CampaignProbe,
	type CampaignProbeResult,
	type CampaignResult,
	type CampaignScriptedAnswer,
	type CampaignUnscriptedQuestion,
	emptyDigest,
	type RosterEntry,
} from "./types.ts";

/** The `run --output-format json` envelope schema the campaign reads from the run_end frame. */
const RUN_END_SCHEMA_VERSION = 3;
/** `run --timeout` expiry and an unscripted question (`pancode run --answers`). */
const RUN_TIMEOUT_EXIT = 124;
const RUN_UNSCRIPTED_EXIT = 5;
const PROBE_TIMEOUT_SECONDS = 120;
const PROBE_TEXT_MAX = 4000;
const ERROR_TAIL_LINES = 3;
const FRAME_PAGE = 1000;
const FRAME_WAIT_MS = 30_000;

export function errorText(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}

export function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

const SECRET_EXAMPLE_SUFFIX = /\.(?:example|sample|template)$/iu;
const SECRET_EXACT_NAMES = new Set([
	".env",
	".npmrc",
	".netrc",
	".pypirc",
	".git-credentials",
	"credentials.json",
	"credentials.yaml",
	"serviceAccountKey.json",
	"kubeconfig",
	"secrets.yaml",
	"dump.sql",
	"backup.sql",
]);
const SECRET_NAME_PATTERNS: ReadonlyArray<RegExp> = [
	/^\.env\..+$/u,
	/\.env$/u,
	/\.(?:key|pem|p12|pfx|tfstate|tfstate\.backup|dump)$/iu,
	/^(?:id_rsa|id_ed25519|id_ecdsa|id_dsa)/u,
	/-credentials\.json$/u,
	/serviceAccount.*\.json$/u,
	/service-account.*\.json$/u,
	/^firebase-adminsdk.*\.json$/u,
	/-secret\.yaml$/u,
	/^krb5cc_/u,
];

/** Whether a file base name matches PanCode's workspace secret-file rules, excluding example/sample/template files. */
export function isSecretFileName(name: string): boolean {
	if (SECRET_EXAMPLE_SUFFIX.test(name)) return false;
	if (SECRET_EXACT_NAMES.has(name)) return true;
	return SECRET_NAME_PATTERNS.some((pattern) => pattern.test(name));
}

/** `<NN>-<label>`, and `-r<K>` after it when the roster repeats, so a single pass keeps its layout. */
export function entryDirName(index: number, label: string, repetition: number, repeat: number): string {
	const name = `${String(index + 1).padStart(2, "0")}-${label.replace(/[^A-Za-z0-9._-]+/gu, "-")}`;
	return repeat > 1 ? `${name}-r${repetition + 1}` : name;
}

/** The last lines a run wrote to stderr, without the `error:` lead PanCode puts on each. */
export function stderrTail(text: string): string | null {
	const lines = text
		.trim()
		.split("\n")
		.slice(-ERROR_TAIL_LINES)
		.map((line) => line.replace(/^error: /u, ""))
		.join("\n");
	return lines.length > 0 ? lines : null;
}

/** How an entry's run ended, from the runs service's end and whether the operator stopped the campaign. */
export function statusOf(end: ExtensionRunEnd, stopped: boolean): CampaignEntryStatus {
	if (stopped || end.outcome === "canceled") return "canceled";
	if (end.exitCode === RUN_TIMEOUT_EXIT || (end.outcome === "timed_out" && end.end === null)) return "timed-out";
	if (end.exitCode === null) return "error";
	if (end.exitCode === 0) return "completed";
	if (end.exitCode === RUN_UNSCRIPTED_EXIT) return "unscripted";
	return "failed";
}

const COMPLETION_STATES = new Set(["done", "partly_done", "not_done"]);

/** The run's own verdict from its run_end frame; a run that never got that far leaves both fields null. */
export function readRunEnd(frame: Readonly<Record<string, unknown>> | null): {
	completion: CampaignEntryCompletion | null;
	verification: CampaignEntryVerification | null;
} {
	if (frame === null || frame.type !== "run_end" || frame.schemaVersion !== RUN_END_SCHEMA_VERSION)
		return { completion: null, verification: null };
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

/** The desk's final status from what `extensions run <extension> <command> --json` answered. */
export function readProbe(probe: CampaignProbe, result: ExtensionRunCommandResult): CampaignProbeResult {
	const base = { extension: probe.extension, command: probe.command };
	if (result.exitCode !== 0)
		return {
			...base,
			exitCode: result.exitCode,
			text: null,
			data: null,
			error: result.error ?? stderrTail(result.stderrTail) ?? "probe failed",
		};
	try {
		const parsed = JSON.parse(result.stdout.trim()) as { output?: { text?: unknown; data?: unknown } };
		const text = typeof parsed.output?.text === "string" ? parsed.output.text.trim().slice(0, PROBE_TEXT_MAX) : null;
		return { ...base, exitCode: 0, text, data: parsed.output?.data ?? null, error: null };
	} catch (error) {
		return { ...base, exitCode: 0, text: null, data: null, error: `unreadable --json result: ${errorText(error)}` };
	}
}

/**
 * Copies the fixture whole. Secret files are copied empty: the sandbox masks them as devices, and when no OS sandbox
 * is active, files matching {@link isSecretFileName} are still replaced with empty files.
 */
export function copyFixture(fixture: string, project: string): void {
	const masked: string[] = [];
	cpSync(fixture, project, {
		recursive: true,
		filter: (source, destination) => {
			const stat = lstatSync(source);
			if (stat.isFile()) {
				if (isSecretFileName(basename(source))) {
					masked.push(destination);
					return false;
				}
				return true;
			}
			if (stat.isDirectory() || stat.isSymbolicLink()) return true;
			masked.push(destination);
			return false;
		},
	});
	for (const destination of masked) writeFileSync(destination, "");
}

/**
 * Judge the entry by its hidden checks: copy the grader over the project after the run, so the agent never saw its
 * tests or its catalog, then run every check the catalog declares through the verify service in that copy.
 */
export async function gradeEntry(
	verify: ExtensionVerify | undefined,
	grader: string,
	project: string,
	signal: AbortSignal,
): Promise<CampaignGrade> {
	const grade: CampaignGrade = { checks: [], passed: 0, total: 0, error: null };
	if (verify === undefined) return { ...grade, error: "this host did not provide the verify service" };
	try {
		copyFixture(grader, project);
		const declared = await verify.list({ path: project });
		grade.total = declared.length;
		for (const check of declared) {
			if (signal.aborted) break;
			const result = await verify.check(check.id, { path: project });
			// A plain command check carries `exit-code` and its exit code decides, as the verify quality policy reads it.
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

/** Replace the runs service's temporary answers-file copy path with the operator's `--answers` path. */
function rewriteTempAnswersPath(text: string, answersFile: string): string {
	return text.replace(/\S*\/run-answers-[^/\s]+\/answers\.txt\b/gu, answersFile);
}

/** Parse the unscripted question description emitted by `unscriptedRunMessage` on stderr. */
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

/** Write `entry.json` whole, so a reader never sees half of it. */
function saveEntry(result: CampaignEntryResult): void {
	const path = join(result.dir, "entry.json");
	writeFileSync(`${path}.tmp`, `${JSON.stringify(result, null, 2)}\n`);
	renameSync(`${path}.tmp`, path);
}

/** Page the run's stream-json frames into `path` as they come, then its end; stopping the campaign cancels it. */
async function followRun(runs: ExtensionRuns, id: string, path: string, signal: AbortSignal): Promise<ExtensionRunEnd> {
	const cancel = (): void => void runs.cancel(id).catch(() => undefined);
	signal.addEventListener("abort", cancel, { once: true });
	if (signal.aborted) cancel();
	const fd = openSync(path, "w");
	try {
		let cursor = 0;
		for (;;) {
			const page = await runs.frames(id, { cursor, limit: FRAME_PAGE, waitMs: FRAME_WAIT_MS });
			for (const frame of page.frames) writeSync(fd, `${JSON.stringify(frame)}\n`);
			cursor = page.next;
			if (page.done) break;
		}
	} finally {
		closeSync(fd);
		signal.removeEventListener("abort", cancel);
	}
	return runs.wait(id);
}

/**
 * Whether a `--probe` result failed or reported empty state (e.g. 0 records).
 * Returns a human-readable reason when the probe failed or found nothing, or null when it succeeded with records/state.
 */
function probeFailureReason(desk: CampaignProbeResult): string | null {
	if (desk.error !== null) return `probe failed: ${desk.error}`;
	if (desk.exitCode !== null && desk.exitCode !== 0) return `probe exited ${desk.exitCode}`;
	if (isRecord(desk.data) && Array.isArray(desk.data.records) && desk.data.records.length === 0) {
		return "probe found 0 records";
	}
	return null;
}

/** Extract scripted ask_user answers (matched and unused rules) from a run_end frame when present. */
function readScriptedAnswers(frame: Readonly<Record<string, unknown>> | null): CampaignScriptedAnswer[] {
	if (frame === null || !Array.isArray(frame.scriptedAnswers)) return [];
	const out: CampaignScriptedAnswer[] = [];
	for (const item of frame.scriptedAnswers) {
		if (!isRecord(item) || typeof item.rule !== "string") continue;
		if (item.unused === true) {
			out.push({
				rule: item.rule,
				unused: true,
				...(typeof item.file === "string" ? { file: item.file } : {}),
			});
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

async function runEntry(
	runs: ExtensionRuns,
	verify: ExtensionVerify | undefined,
	signal: AbortSignal,
	input: CampaignInput,
	entry: RosterEntry,
	index: number,
	repetition: number,
): Promise<CampaignEntryResult> {
	const dir = join(input.out, entryDirName(index, entry.label, repetition, input.repeat));
	const project = join(dir, "project");
	const home = join(dir, "home");
	const routeSet = entry.routeSet ?? input.routeSet;
	const result: CampaignEntryResult = {
		schemaVersion: CAMPAIGN_SCHEMA_VERSION,
		arm: input.arm,
		index,
		repetition,
		label: entry.label,
		connection: entry.connection,
		model: entry.model,
		thinking: entry.thinking,
		...(routeSet !== undefined ? { routeSet } : {}),
		status: "canceled",
		exitCode: null,
		startedAt: null,
		wallMs: null,
		dir,
		metrics: emptyDigest(),
		completion: null,
		verification: null,
		grade: null,
		context: null,
		desk: null,
		error: null,
	};
	mkdirSync(dir, { recursive: true });
	if (signal.aborted) {
		result.error = "canceled before it started";
		saveEntry(result);
		return result;
	}
	try {
		copyFixture(input.fixture, project);
		mkdirSync(home, { mode: 0o700 });
		result.startedAt = new Date().toISOString();
		const started = Date.now();
		const { id } = await runs.start({
			prompt: input.prompt,
			connection: entry.connection,
			model: entry.model,
			...(routeSet !== undefined ? { routeSet } : {}),
			...(entry.thinking !== null ? { thinking: entry.thinking } : {}),
			cwd: { path: project },
			home,
			autonomy: input.autonomy,
			answers: input.answers,
			timeoutSeconds: input.timeoutSeconds,
		});
		const end = await followRun(runs, id, join(dir, "run.stdout.log"), signal);
		result.wallMs = Date.now() - started;
		const stderrText = rewriteTempAnswersPath(end.stderrTail, input.answersFile);
		writeFileSync(join(dir, "run.stderr.log"), stderrText);
		result.exitCode = end.exitCode;
		result.status = statusOf(end, signal.aborted);
		if (result.status !== "completed") {
			const rawError = end.error ?? stderrTail(stderrText);
			result.error = rawError === null ? null : rewriteTempAnswersPath(rawError, input.answersFile);
		}
		Object.assign(result, readRunEnd(end.end));
		const scriptedAnswers = readScriptedAnswers(end.end);
		if (scriptedAnswers.length > 0) result.scriptedAnswers = scriptedAnswers;
		try {
			result.metrics = await runs.digest(id);
		} catch (error) {
			result.error = result.error ?? `metrics: ${errorText(error)}`;
		}
		if (result.status === "unscripted") {
			const unscripted = parseUnscriptedQuestion(stderrText);
			if (unscripted !== undefined) result.unscripted = unscripted;
			if (result.metrics.gates.unscripted === 0) {
				result.metrics = {
					...result.metrics,
					gates: { ...result.metrics.gates, unscripted: 1 },
				};
			}
		}
		if (input.probe !== null && result.status !== "canceled") {
			try {
				const answer = await runs.command({
					extension: input.probe.extension,
					command: input.probe.command,
					cwd: { path: project },
					home,
					timeoutSeconds: PROBE_TIMEOUT_SECONDS,
				});
				result.desk = readProbe(input.probe, answer);
			} catch (error) {
				result.desk = { ...input.probe, exitCode: null, text: null, data: null, error: errorText(error) };
			}
		}
		result.context = readContextFacts(home);
		if (input.grader !== null && result.status !== "canceled")
			result.grade = await gradeEntry(verify, input.grader, project, signal);
		const declaredNotDone = result.completion?.claimed === "not_done" || result.completion?.assessed === "not_done";
		const probeIssue = result.desk !== null ? probeFailureReason(result.desk) : null;
		if (result.status !== "canceled" && (declaredNotDone || probeIssue !== null)) {
			const reasons = [declaredNotDone ? "entry declared not_done" : null, probeIssue].filter(
				(item): item is string => item !== null,
			);
			const summary = reasons.join("; ");
			if (result.status === "completed") result.status = "failed";
			if (result.verification !== null && result.verification.outcome === "succeeded") {
				result.verification = {
					...result.verification,
					outcome: "failed",
					outcomeDetail: result.verification.outcomeDetail ?? summary,
				};
			}
			result.error = result.error ?? summary;
		}
	} catch (error) {
		result.status = "error";
		result.error = errorText(error);
	}
	saveEntry(result);
	return result;
}

/**
 * Run one fixture across a roster, one entry at a time so wall times do not contend, and the whole roster `repeat`
 * times, one pass after another, so a route's variance shows across passes. Each entry gets a fresh copy of the
 * fixture and its own run home, runs headless through the runs service, and is folded from what that run persisted.
 * An entry that fails, times out or cannot start is recorded and the campaign moves on; a stop cancels the running
 * entry and the rest.
 */
export async function runCampaign(
	runs: ExtensionRuns,
	signal: AbortSignal,
	input: CampaignInput,
	onProgress: (line: string) => void,
	verify?: ExtensionVerify,
): Promise<CampaignResult> {
	mkdirSync(input.out, { recursive: true });
	const startedAt = new Date().toISOString();
	const entries: CampaignEntryResult[] = [];
	for (let repetition = 0; repetition < input.repeat; repetition++) {
		const pass = input.repeat > 1 ? `pass ${repetition + 1}/${input.repeat} ` : "";
		for (const [index, entry] of input.roster.entries()) {
			const lead = `${pass}entry ${index + 1}/${input.roster.length} ${entry.label}`;
			onProgress(`${lead}: running`);
			const result = await runEntry(runs, verify, signal, input, entry, index, repetition);
			const seconds = result.wallMs === null ? "" : ` in ${(result.wallMs / 1000).toFixed(1)}s`;
			onProgress(`${lead}: ${result.status}${seconds}`);
			entries.push(result);
		}
	}
	return {
		schemaVersion: CAMPAIGN_SCHEMA_VERSION,
		fixture: input.fixture,
		answers: input.answersFile,
		prompt: input.prompt,
		out: input.out,
		timeoutSeconds: input.timeoutSeconds,
		repeat: input.repeat,
		autonomy: input.autonomy,
		grader: input.grader,
		arm: input.arm,
		...(input.routeSet !== undefined ? { routeSet: input.routeSet } : {}),
		startedAt,
		completedAt: new Date().toISOString(),
		canceled: signal.aborted,
		entries,
	};
}

function runsOf(ctx: ExtensionContextV2): ExtensionRuns {
	if (ctx.runs === undefined) throw new Error("this host did not provide the runs service");
	return ctx.runs;
}

/**
 * The host side of `pancode campaign`: the paths the operator named on its command line, the host's YAML parser, and
 * the runs service, which starts each entry in its fixture copy with its own home and folds what it persisted.
 */
export function campaignHost(ctx: ExtensionContextV2): CampaignHost {
	return {
		path(flag) {
			const grant = ctx.paths?.find((entry) => entry.flag === flag);
			if (grant === undefined)
				throw new CampaignUsageError(
					`${flag} names a path only as \`pancode campaign\` grants it; run \`pancode campaign run\` from a shell`,
				);
			return grant.path;
		},
		readText: (file) => readFileSync(file, "utf8"),
		async yaml(text) {
			if (ctx.yaml === undefined) throw new Error("this host parses no YAML for extensions");
			return ctx.yaml(text);
		},
		answersRefusal: (text) => runsOf(ctx).refusal({ answers: text }),
		yoloRefusal: () => runsOf(ctx).refusal({ autonomy: "yolo" }),
		run: (input) =>
			runCampaign(
				runsOf(ctx),
				ctx.signal,
				input,
				(line) => {
					ctx.progress?.(line);
				},
				ctx.verify,
			),
		interrupted: () => ctx.signal.aborted,
	};
}
