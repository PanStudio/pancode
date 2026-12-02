// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
/**
 * `pancode research <verb>`: help, usage errors and every verb, as text the host prints. The host side (where
 * campaigns live, how one opens and runs) comes in as a {@link ResearchHost}, so the whole command runs against a fake
 * in tests.
 */
import { campaignStatusLines, describeGrade } from "./format.ts";
import type { ResearchRunOutcome } from "./loop.ts";
import {
	countedIterations,
	listCampaigns,
	type ResearchCampaignView,
	recomputeCampaign,
	summarizeCampaign,
} from "./report.ts";
import { isResearchCampaignId, readCampaign } from "./store.ts";
import {
	RESEARCH_DEFAULT_MIN_IMPROVEMENT,
	RESEARCH_DEFAULT_TRIALS,
	type ResearchAutonomy,
	type ResearchBudget,
	type ResearchCampaign,
	type ResearchDirection,
	type ResearchObjective,
} from "./types.ts";

export const HELP = `Usage:
  pancode research start --check <id> --metric <key> --direction min|max --max-iterations <N> [options]
  pancode research resume <id> [--json]
  pancode research status [<id>] [--json]
  pancode research report <id> [--json]
  pancode research list [--json]

Hill climbs an objective metric within a budget. The objective is one key of
the JSON payload a check in .pancode/verifiers.yaml prints (a perf-budget
check's wall_ms falls back to its measured duration). Each iteration runs
PanCode's own agent (pancode run, no dispatch) at --autonomy in a fresh
worktree under .pancode/worktrees/ at the current best commit, measures the
change against that commit with interleaved trials, and keeps it only when
the median moves by at least --min-improvement and a bootstrap 95% interval
(2,000 resamples, recorded seed) excludes zero, and every --gate check passes.
A judged objective (numeric-compare) is a gate too: it must match its reference.
A kept change moves the branch pancode/research/<id> by compare-and-swap; your
own branch is never touched.

Before the first iteration an A/A check measures the base against itself. A
campaign whose A/A check already calls a change refuses to run unless
--allow-noisy is given. A change that is a no-op, repeats an earlier tree,
touches a protected path (the verifier catalog and every file the checks
name), or changes a file outside --scope is archived without measuring.

start options:
  --check <id>              objective check id, or <sweep>/<run> for one run of a sweep (required)
  --metric <key>            payload key to optimize (required)
  --direction min|max       which way is better (required)
  --max-iterations <N>      hard stop on iterations (required)
  --min-improvement <frac>  relative improvement to clear (default ${RESEARCH_DEFAULT_MIN_IMPROVEMENT})
  --trials <N>              interleaved base/candidate pairs (default ${RESEARCH_DEFAULT_TRIALS})
  --scope <glob>            files a change may touch; repeatable (default: any unprotected file)
  --gate <id>               check that must pass on every candidate; <sweep>/<run> names one run,
                            a bare sweep id every run; repeatable
  --goal <text>             extra direction for the agent
  --autonomy default|yolo   the agent's autonomy (default: default); yolo is contained
  --max-wall-minutes <M>    campaign-wide deadline: ends the agent run in flight, a check
                            in flight runs out, and nothing after it is ratcheted
  --max-cost-usd <X>        hard stop on spend summed from each run's cost, passed down as run --max-cost-usd
  --allow-unpriced          keep going when a run's spend is unknown (the cost cap then cannot bind)
  --allow-noisy             run even when the A/A check calls a change
  --connection <id> --model <id>  connection and model for the agent runs
  --keep                    keep every worktree after grading
  --json                    print the final status as JSON

At --autonomy yolo each agent run is contained yolo inside its iteration
worktree: the OS sandbox, the safety judge and your autonomous caps
(safety.limits.autonomous*) stay on, and a call that would need you is refused
back to the agent instead of waiting. Each refusal is kept as an open decision
in the journal, and status and report list them. A run its caps or the judge
paused is archived as agent-failed. Unconfined yolo is refused here.

Unknown spend is never counted as zero: with --max-cost-usd and without
--allow-unpriced, a run whose cost is unknown stops the campaign as
budget-unenforceable. Ctrl-C, SIGTERM and SIGHUP stop the campaign cleanly:
the agent run is stopped and awaited, the stop is journaled and the worktrees
are removed.

Every worktree starts from a commit with the check inputs copied in as the
workspace holds them: the verifier catalog and the untracked files the checks
name. A tracked check input with uncommitted changes is refused; commit it.

resume picks a stopped campaign up again where its journal ends, with the
same spec and budget: the iteration count, spend and wall time already used
carry over, the A/A check is not run again (the objective runs once on the
best commit to learn what the checks create, and every gate does too), and an
iteration no run finished is archived as interrupted. It is refused while
another process runs the campaign, when its A/A check called a change, when
its budget is already spent, or when something else moved pancode/research/<id>.
One start or resume runs at most 23 hours 55 minutes, then stops so resume
can continue it.

Everything lands under .pancode/data/research/<id>/: campaign.json (the frozen
spec and checks), journal.jsonl (one event per step) and samples/ (the raw
measurements). report regrades every iteration from those samples with the
recorded seed and says whether each grade agrees with the journal. Judged gate
checks (numeric-compare, reproduce) also record claims, and each measured
iteration records the agent's plan as a hypothesis; see pancode claims.

Exit codes: 0 when a budget cap ended the campaign, 1 on an error, a noisy
A/A check, unenforceable spend or a refused resume, 2 on a usage error, 130 on Ctrl-C, 143 on SIGTERM, 129 on SIGHUP.`;

/** What `start` hands the host to open a campaign. */
export interface ResearchOpenRequest {
	objective: ResearchObjective;
	gates: string[];
	scope: string[];
	budget: ResearchBudget;
	allowNoisy: boolean;
	keep: boolean;
	agent: { connection?: string; model?: string; goal?: string; autonomy: ResearchAutonomy };
}

/** The host side of the command: where campaigns live and how one opens and runs. */
export interface ResearchHost {
	/** The extension's project directory, holding `<id>/campaign.json`. */
	root: string;
	/** The repository the campaigns belong to, as `list` and `status` name it. */
	project: string;
	/** Null when contained yolo can run here, else why not. */
	yoloRefusal(): Promise<string | null>;
	open(request: ResearchOpenRequest): Promise<ResearchCampaign>;
	run(campaign: ResearchCampaign, log: (line: string) => void): Promise<ResearchRunOutcome>;
	resume(campaign: ResearchCampaign, log: (line: string) => void): Promise<ResearchRunOutcome>;
	/** One progress line; the host shows the latest. */
	progress(line: string): void;
}

export interface ResearchCliResult {
	stdout: string;
	stderr: string;
	exitCode: number;
}

/** What an answer may weigh, JSON-escaped, under the 1 MiB a command may print. */
export const RESEARCH_ANSWER_BUDGET_BYTES = 1000 * 1024;
/** The host refuses a progress line longer than this. */
const PROGRESS_MAX_CHARS = 200;

type Slug = "usage" | "unknown_flag" | "unknown_command";

class ResearchUsageError extends Error {
	readonly path: ReadonlyArray<string>;
	readonly slug: Slug;
	constructor(path: ReadonlyArray<string>, message: string, slug?: Slug) {
		super(message);
		this.path = path;
		this.slug = slug ?? (message.startsWith("unknown flag") ? "unknown_flag" : "usage");
	}
}

/** A failure the command reports as `error: <message>` with the exit code it carries. */
class ResearchCommandError extends Error {
	readonly exitCode: number;
	constructor(message: string, exitCode = 1) {
		super(message);
		this.exitCode = exitCode;
	}
}

interface StartFlags {
	check?: string;
	metric?: string;
	direction?: ResearchDirection;
	maxIterations?: number;
	minImprovement: number;
	trials: number;
	scope: string[];
	gates: string[];
	goal?: string;
	autonomy: ResearchAutonomy;
	maxWallMinutes?: number;
	maxCostUsd?: number;
	allowUnpriced: boolean;
	allowNoisy: boolean;
	connection?: string;
	model?: string;
	keep: boolean;
}

const START_VALUE_FLAGS = new Set([
	"--check",
	"--metric",
	"--direction",
	"--goal",
	"--scope",
	"--gate",
	"--connection",
	"--model",
	"--autonomy",
	"--max-iterations",
	"--trials",
	"--min-improvement",
	"--max-wall-minutes",
	"--max-cost-usd",
]);

export function parseStart(args: ReadonlyArray<string>): StartFlags | string {
	const flags: StartFlags = {
		minImprovement: RESEARCH_DEFAULT_MIN_IMPROVEMENT,
		trials: RESEARCH_DEFAULT_TRIALS,
		scope: [],
		gates: [],
		allowUnpriced: false,
		allowNoisy: false,
		keep: false,
		autonomy: "default",
	};
	const positive = (flag: string, raw: string, integer: boolean): number | string => {
		const value = Number(raw);
		if (!Number.isFinite(value) || value <= 0 || (integer && !Number.isInteger(value)))
			return `${flag} needs a positive ${integer ? "integer" : "number"}, got '${raw}'`;
		return value;
	};
	for (let index = 0; index < args.length; index++) {
		const arg = args[index] as string;
		if (arg === "--allow-unpriced") flags.allowUnpriced = true;
		else if (arg === "--allow-noisy") flags.allowNoisy = true;
		else if (arg === "--keep") flags.keep = true;
		else if (arg.startsWith("--")) {
			if (!START_VALUE_FLAGS.has(arg)) return `unknown flag: ${arg}`;
			const value = args[index + 1];
			if (value === undefined || value.startsWith("--")) return `${arg} needs a value`;
			index += 1;
			switch (arg) {
				case "--check":
					flags.check = value;
					break;
				case "--metric":
					flags.metric = value;
					break;
				case "--direction":
					if (value !== "min" && value !== "max") return `--direction is min or max, got '${value}'`;
					flags.direction = value;
					break;
				case "--goal":
					flags.goal = value;
					break;
				case "--scope":
					flags.scope.push(value);
					break;
				case "--gate":
					flags.gates.push(value);
					break;
				case "--connection":
					flags.connection = value;
					break;
				case "--model":
					flags.model = value;
					break;
				case "--autonomy":
					if (value !== "default" && value !== "yolo") return `--autonomy is default or yolo, got '${value}'`;
					flags.autonomy = value;
					break;
				case "--max-iterations":
				case "--trials":
				case "--min-improvement":
				case "--max-wall-minutes":
				case "--max-cost-usd": {
					const parsed = positive(arg, value, arg === "--max-iterations" || arg === "--trials");
					if (typeof parsed === "string") return parsed;
					if (arg === "--max-iterations") flags.maxIterations = parsed;
					if (arg === "--trials") flags.trials = parsed;
					if (arg === "--min-improvement") flags.minImprovement = parsed;
					if (arg === "--max-wall-minutes") flags.maxWallMinutes = parsed;
					if (arg === "--max-cost-usd") flags.maxCostUsd = parsed;
					break;
				}
				default:
					return `unknown flag: ${arg}`;
			}
		} else return `unexpected argument '${arg}'`;
	}
	if (flags.check === undefined) return "--check <id> is required";
	if (flags.metric === undefined) return "--metric <key> is required";
	if (flags.direction === undefined) return "--direction min|max is required";
	if (flags.maxIterations === undefined) return "--max-iterations <N> is required";
	if (flags.trials < 2) return "--trials needs at least 2 pairs for an interval";
	if (flags.minImprovement >= 1 && flags.direction === "min")
		return "--min-improvement is a fraction; a min objective cannot fall by 100% or more";
	if ((flags.connection === undefined) !== (flags.model === undefined))
		return "--connection and --model go together; name both or neither";
	return flags;
}

export function viewJson(view: ResearchCampaignView): Record<string, unknown> {
	return {
		id: view.campaign.id,
		state: view.state,
		stop: view.stop,
		best: view.best,
		ratchets: view.ratchets,
		spend: view.spend,
		aa: view.aa,
		iterations: view.iterations,
		campaign: view.campaign,
		unreadableJournalLines: view.unreadableJournalLines,
	};
}

/** The completion block: which budget, signal or failure ended this run. */
function completionOf(outcome: ResearchRunOutcome): { state: "stopped"; stopReason: string } {
	const reasons: Record<string, string> = {
		"max-iterations": "max_iterations",
		"max-wall-minutes": "max_wall",
		"max-cost-usd": "max_cost",
		stopped: "signal",
	};
	return { state: "stopped", stopReason: reasons[outcome.reason] ?? outcome.reason.replaceAll("-", "_") };
}

/** A budget cap is a clean end; a stop by signal takes the host's signal exit code; anything else is 1. */
function exitFor(outcome: ResearchRunOutcome): number {
	if (outcome.reason === "max-iterations" || outcome.reason === "max-wall-minutes" || outcome.reason === "max-cost-usd")
		return 0;
	return 1;
}

const json2 = (value: unknown): string => `${JSON.stringify(value, null, 2)}\n`;

function campaignLog(host: ResearchHost, id: string): (line: string) => void {
	return (line) => {
		const text = `${id}: ${line}`;
		host.progress(text.length > PROGRESS_MAX_CHARS ? `${text.slice(0, PROGRESS_MAX_CHARS - 3)}...` : text);
	};
}

function errorText(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}

async function start(args: ReadonlyArray<string>, json: boolean, host: ResearchHost): Promise<[string, number]> {
	const flags = parseStart(args);
	if (typeof flags === "string") throw new ResearchUsageError(["start"], flags);
	if (flags.autonomy === "yolo") {
		const refusal = await host.yoloRefusal();
		if (refusal !== null) throw new ResearchCommandError(`research start: ${refusal}`, 2);
	}
	let campaign: ResearchCampaign;
	try {
		campaign = await host.open({
			objective: {
				check: flags.check as string,
				metric: flags.metric as string,
				direction: flags.direction as ResearchDirection,
				minImprovement: flags.minImprovement,
				trials: flags.trials,
			},
			gates: flags.gates,
			scope: flags.scope,
			budget: {
				maxIterations: flags.maxIterations as number,
				allowUnpriced: flags.allowUnpriced,
				...(flags.maxWallMinutes !== undefined ? { maxWallMinutes: flags.maxWallMinutes } : {}),
				...(flags.maxCostUsd !== undefined ? { maxCostUsd: flags.maxCostUsd } : {}),
			},
			allowNoisy: flags.allowNoisy,
			keep: flags.keep,
			agent: {
				...(flags.connection !== undefined ? { connection: flags.connection } : {}),
				...(flags.model !== undefined ? { model: flags.model } : {}),
				...(flags.goal !== undefined ? { goal: flags.goal } : {}),
				autonomy: flags.autonomy,
			},
		});
	} catch (error) {
		throw new ResearchCommandError(`research start: ${errorText(error)}`);
	}
	const log = campaignLog(host, campaign.id);
	log(
		`opened at ${campaign.base.slice(0, 12)} on ${campaign.ref.replace("refs/heads/", "")}, agent autonomy ${campaign.agent.autonomy === "yolo" ? "yolo (contained)" : "default"}`,
	);
	if (Array.isArray(campaign.protected) && campaign.protected.length > 0) {
		log(`protected (from catalog & check arguments): ${campaign.protected.join(", ")}`);
	}
	return drive(host, campaign, json, log, host.run);
}

/** Run or resume the campaign, then answer its status and map the outcome to an exit code. */
async function drive(
	host: ResearchHost,
	campaign: ResearchCampaign,
	json: boolean,
	log: (line: string) => void,
	run: ResearchHost["run"],
): Promise<[string, number]> {
	let outcome: ResearchRunOutcome;
	try {
		outcome = await run.call(host, campaign, log);
	} catch (error) {
		if (error instanceof Error && error.name === "ResearchResumeError")
			throw new ResearchCommandError(`research: ${error.message}`);
		throw error;
	}
	const view = summarizeCampaign(host.root, campaign.id);
	// `completion` is additive: the v1 document keeps every field it had.
	const text = json
		? json2({ ...viewJson(view), completion: completionOf(outcome) })
		: `${campaignStatusLines(view).join("\n")}\n`;
	return [text, exitFor(outcome)];
}

async function resume(operands: ReadonlyArray<string>, json: boolean, host: ResearchHost): Promise<[string, number]> {
	const flag = operands.find((arg) => arg.startsWith("-"));
	if (flag !== undefined) throw new ResearchUsageError(["resume"], `unknown flag: ${flag}`);
	const [id, extra] = operands;
	if (id === undefined || extra !== undefined) throw new ResearchUsageError(["resume"], "name one campaign id");
	if (!isResearchCampaignId(id))
		throw new ResearchUsageError(["resume"], `'${id}' is not a campaign id (r<yyyymmdd>-<hhmmss>-<hex>)`);
	let campaign: ResearchCampaign;
	try {
		campaign = readCampaign(host.root, id);
	} catch (error) {
		throw new ResearchCommandError(`research resume: ${errorText(error)}`);
	}
	if (campaign.agent.autonomy === "yolo") {
		const refusal = await host.yoloRefusal();
		if (refusal !== null) throw new ResearchCommandError(`research resume: ${refusal}`, 2);
	}
	return drive(host, campaign, json, campaignLog(host, campaign.id), host.resume);
}

function list(operands: ReadonlyArray<string>, json: boolean, host: ResearchHost): string {
	if (operands.length > 0) throw new ResearchUsageError(["list"], `unexpected argument '${operands[0]}'`);
	const views = listCampaigns(host.root);
	if (json)
		return json2({ project: host.project, campaigns: views.map((view) => ("error" in view ? view : viewJson(view))) });
	if (views.length === 0) return `no research campaigns in ${host.project}\n`;
	return views
		.map((view) => {
			if ("error" in view) return `${view.id}  unreadable: ${view.error}\n`;
			const objective = view.campaign.objective;
			return `${view.campaign.id}  ${view.state === "stopped" ? (view.stop?.reason ?? "stopped") : "running"}  ${objective.direction} ${objective.metric} (${objective.check})  ${countedIterations(view.iterations)}/${view.campaign.budget.maxIterations} iterations, ${view.ratchets} kept\n`;
		})
		.join("");
}

function statusOrReport(
	action: "status" | "report",
	operands: ReadonlyArray<string>,
	json: boolean,
	host: ResearchHost,
): [string, number] {
	if (operands.length > 1 || (action === "report" && operands.length === 0))
		throw new ResearchUsageError([action], `name ${action === "report" ? "one campaign id" : "at most one campaign id"}`);
	let id = operands[0];
	if (id === undefined) {
		const views = listCampaigns(host.root).filter((view) => !("error" in view));
		const latest = views.at(-1);
		if (latest === undefined || "error" in latest)
			return [json ? json2({ project: host.project, campaign: null }) : `no research campaigns in ${host.project}\n`, 0];
		id = latest.campaign.id;
	}
	if (!isResearchCampaignId(id))
		throw new ResearchUsageError([action], `'${id}' is not a campaign id (r<yyyymmdd>-<hhmmss>-<hex>)`);
	try {
		if (action === "status") {
			const view = summarizeCampaign(host.root, id);
			return [json ? json2(viewJson(view)) : `${campaignStatusLines(view).join("\n")}\n`, 0];
		}
		const report = recomputeCampaign(host.root, id);
		if (json)
			return [
				json2({ ...viewJson(report.view), recomputed: report.grades, agrees: report.agrees }),
				report.agrees ? 0 : 1,
			];
		const lines = campaignStatusLines(report.view);
		lines.push("", "recomputed from raw samples with the recorded seeds:");
		for (const entry of report.grades)
			lines.push(
				`  ${entry.of === "aa" ? "A/A    " : `it-${String(entry.of).padStart(4, "0")}`}  ${describeGrade(entry.recomputed, report.view.campaign.objective)}  ${entry.agrees ? "agrees with the journal" : "DISAGREES with the journal"}`,
			);
		if (report.grades.length === 0) lines.push("  nothing measured yet");
		return [`${lines.join("\n")}\n`, report.agrees ? 0 : 1];
	} catch (error) {
		throw new ResearchCommandError(`research ${action}: ${errorText(error)}`);
	}
}

/** Refuse an answer the host would not carry, naming where the whole record is. */
function fitted(text: string, root: string): string {
	if (Buffer.byteLength(JSON.stringify(text)) <= RESEARCH_ANSWER_BUDGET_BYTES) return text;
	throw new ResearchCommandError(
		`the answer is larger than ${RESEARCH_ANSWER_BUDGET_BYTES / 1024} KiB; read the campaign files under ${root} directly`,
	);
}

/** `pancode research <verb> ...`: help, usage errors and every verb, as text the host prints. */
export async function runResearchCli(
	args: ReadonlyArray<string>,
	host: () => ResearchHost,
): Promise<ResearchCliResult> {
	if (args.includes("--help") || args.includes("-h")) return { stdout: `${HELP}\n`, stderr: "", exitCode: 0 };
	const json = args.includes("--json");
	const rest = args.filter((arg) => arg !== "--json");
	const [action = "list", ...operands] = rest;
	try {
		if (action === "start" || action === "resume") {
			const resolved = host();
			const [text, exitCode] =
				action === "start" ? await start(operands, json, resolved) : await resume(operands, json, resolved);
			return { stdout: fitted(text, resolved.root), stderr: "", exitCode };
		}
		if (action.startsWith("-")) throw new ResearchUsageError([], `unknown flag: ${action}`);
		const flag = operands.find((arg) => arg.startsWith("-"));
		if (flag !== undefined && ["list", "status", "report"].includes(action))
			throw new ResearchUsageError([action], `unknown flag: ${flag}`);
		if (action === "list") {
			const resolved = host();
			return { stdout: fitted(list(operands, json, resolved), resolved.root), stderr: "", exitCode: 0 };
		}
		if (action === "status" || action === "report") {
			const resolved = host();
			const [text, exitCode] = statusOrReport(action, operands, json, resolved);
			return { stdout: fitted(text, resolved.root), stderr: "", exitCode };
		}
		throw new ResearchUsageError([], `unknown subcommand '${action}'`, "unknown_command");
	} catch (error) {
		if (error instanceof ResearchUsageError) {
			// One diagnostic and a pointer to help, never the whole page.
			const command = ["pancode research", ...error.path].join(" ");
			return {
				stdout: json
					? `${JSON.stringify({ version: 1, ok: false, error: { code: error.slug, message: error.message } })}\n`
					: "",
				stderr: `${command}: ${error.message}\nsee: ${command} --help\n`,
				exitCode: 2,
			};
		}
		return {
			stdout: "",
			stderr: `error: ${errorText(error)}\n`,
			exitCode: error instanceof ResearchCommandError ? error.exitCode : 1,
		};
	}
}
