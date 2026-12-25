// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import path from "node:path";
import { THINKING_LEVELS, type ThinkingLevel } from "../core/defaults.js";
import { parseDuration } from "../core/duration.js";
import { relativePathEscapes } from "../core/path-containment.js";
import { parseRouteFlag } from "../core/route-layers.js";
import { MAX_TIMER_DELAY_MS } from "../core/timers.js";
import { parseToolLimitList, toolLimitConflict, toolLimitConstraints } from "../core/tool-limit-flags.js";
import type { TurnConstraints } from "../core/turn-constraints.js";
import type { StartupAttach } from "../entry/boot-options.js";
import { type AutonomyLevel, autonomyFromUserInput } from "../lib/autonomy/autonomy.js";
import { globalFlagPositionHint, parseAttachFlag, parseMaxContextTokens } from "./argv.js";
import { didYouMean } from "./lib/did-you-mean.js";
import type { ErrorSlug } from "./lib/slugs.js";
import type { RunLimitsV2 } from "./modes/run-json-schema-v2.js";
import { RUN_FLAGS } from "./specs/run.js";

export interface CliArgDiagnostic {
	type: "warning" | "error";
	message: string;
	/** The C17 slug of an error, when it is more specific than `usage`. */
	slug?: ErrorSlug;
}

/** `--output-format`: the schema v2 headless surfaces. Without the flag every v1 surface stays as it was. */
export type RunOutputFormat = "text" | "json" | "stream-json";

const OUTPUT_FORMATS: ReadonlyArray<RunOutputFormat> = ["text", "json", "stream-json"];

function isRunOutputFormat(value: string): value is RunOutputFormat {
	return (OUTPUT_FORMATS as ReadonlyArray<string>).includes(value);
}

export interface RunSamplingArgs {
	temperature?: number;
	topP?: number;
	topK?: number;
	minP?: number;
	presencePenalty?: number;
	frequencyPenalty?: number;
	repeatPenalty?: number;
}

export interface RunCliArgs {
	attach?: StartupAttach;
	/** Explicit display capture for --agent dispatch; omitted preserves the default. */
	record?: boolean;
	constraints?: TurnConstraints;
	help: boolean;
	/**
	 * The run writes JSON (`--output-format json|stream-json`). The parser leaves it false: runPancodeRun sets it for schema
	 * v2, whose writer reframes the JSON stream underneath. `--json` and `--json-events` were removed in 0.8.5.
	 */
	json: boolean;
	/** `--route role=target` (repeatable): call-scope route overrides. */
	routes?: Record<string, string>;
	/** `--routes <set>`: call-scope route set. */
	routeSet?: string;
	model?: string;
	thinking?: ThinkingLevel;
	autonomy?: AutonomyLevel;
	/** The one System One setting for this run: an engine name or `off`. */
	systemOne?: string;
	/** A bare `-`: read the task text from stdin until it ends, beside any prompt words. */
	stdin?: boolean;
	readOnly: boolean;
	sampling?: RunSamplingArgs;
	agentId?: string;
	agentRuntime?: string;
	toolProfile?: string;
	required: string[];
	noSkills: boolean;
	skillPaths: string[];
	maxContextTokens?: number;
	steerChannel?: string;
	/** `--resume <id|prefix|name>`: resume this session and append the turn to it. */
	sessionId?: string;
	/** Resume the most recent session for this workspace. */
	continueSession: boolean;
	/** `--agent <id> --continue <runId>`: the earlier ACP delegation whose peer session this dispatch continues. */
	continueRunId?: string;
	/** `--fork`: branch a new session from the resumed one, which is read and never written (SPEC L3). */
	forkSession: boolean;
	/** `--name <text>`: the session's name, set when the run's session is created, forked or resumed. */
	sessionName?: string;
	/** Directory the run enters before it resolves anything against the working directory. */
	cwd?: string;
	/** Fail a main-agent run whose receipt records a no-op. */
	failOnNoop: boolean;
	/** `--fail-on-verify`: a failed or timed-out `--verify` check fails the run. */
	failOnVerify?: boolean;
	/** `--exit-code` (SPEC C19): a run that ends 0 with a declared completion `partly_done` or `not_done` exits 1. */
	exitCodeVerdict?: boolean;
	/** `--on-permission`: `fail` ends the run with exit 3 at the first ask a headless run refuses. */
	onPermission?: "deny" | "fail";
	/** `--dry-run`: print what the run would do, with no session, model call or `--verify` command. */
	dryRun?: boolean;
	/** `--show-system-prompt`: the `--dry-run` plan carries the whole system prompt (#115). */
	showSystemPrompt?: boolean;
	/** Priced spend this run may add, in US dollars; with `--agent`, the bound on that one worker run. */
	maxCostUsd?: number;
	/** `--max-requests`: main-loop provider requests this run may send. */
	maxRequests?: number;
	/** `--sandbox required`: tighten-only one-run `safety.sandbox` (main and `--agent`). */
	sandboxRequired?: true;
	/** `--require-priced`: refuse unpriced routes the run can reach, at preflight and at each dispatch admission. */
	requirePriced?: true;
	/** `--max-tool-calls`: tool calls the main agent may make or have refused in this run. */
	maxToolCalls?: number;
	/** `--worktree` (`--agent` only): run the worker in a task worktree kept for review. */
	worktree?: boolean;
	/** `--review <run>` (`--agent` only): run the worker read-only in that run's kept task worktree, its subject prepended. */
	review?: string;
	/** Wall-clock limit for the whole run, in seconds. */
	timeoutSeconds?: number;
	/** `--verify`: shell commands the run declares as its acceptance checks, in flag order. */
	verify: string[];
	/** `--verify-timeout`: the limit for each `--verify` check, in seconds. */
	verifyTimeoutSeconds?: number;
	/** `--answers`: the file that scripts the author's answers for a headless run. */
	answersFile?: string;
	/** `--output-format`: schema v2 output; absent keeps text output unchanged. */
	outputFormat?: RunOutputFormat;
	/** `--full-usage`: the envelope's usage scopes as the read model folded them, not the compact form. */
	fullUsage?: boolean;
	/** `-o/--output-last-message`: the file that receives the final answer when the run exits 0. */
	outputLastMessage?: string;
	/** `--output <path>`, repeatable: each is an `output: <path>` line of the prompt, a file the run owes (M-4). */
	outputs: string[];
	/**
	 * `--output-schema <file.json>`: the JSON Schema the final answer must validate against (SPEC 6.8), or the task
	 * envelope's inline `output.schema` object, checked with the same refusals.
	 */
	outputSchema?: string | InlineOutputSchema;
	/** `--task-file <path|->`: the task envelope (SPEC 6.3); `-` reads it from stdin. Set, the run never reads stdin for task text. */
	taskFile?: string;
	/**
	 * `--trust-task-file`: accept envelope keys that widen what the host does (`verify`, yolo, `cwd`,
	 * `output.lastMessage`, `steerChannel`, and `attachments` outside the run directory).
	 */
	trustTaskFile?: boolean;
	/** `--idempotency-key`: a start with a key already used returns the earlier run instead of running again (#106). */
	idempotencyKey?: string;
	/** `--idempotency-ttl`: how long a keyed run is kept after it ends, in seconds. */
	idempotencyTtlSeconds?: number;
	/** `--status` or `--result`: read a keyed run; nothing is started. */
	lookup?: RunLookup;
	fileArgs: string[];
	messages: string[];
	diagnostics: CliArgDiagnostic[];
}

/** A task envelope's `output.schema`: the object itself, and the dotted path that names it in diagnostics. */
export interface InlineOutputSchema {
	readonly inline: unknown;
	readonly label: string;
}

/** Which keyed run to read. The key reads its status; the result takes the handle its submitter was given. */
export type RunLookup =
	| { readonly want: "status"; readonly key: string }
	| { readonly want: "status" | "result"; readonly handle: string };

function parseRunLookup(flag: "--status" | "--result", value: string, alone: boolean, parsed: RunCliArgs): void {
	const handle = /^handle:([0-9a-f]{32}\.[0-9a-f]{32})$/u.exec(value)?.[1];
	const key = /^key:(.+)$/su.exec(value)?.[1];
	if (!alone) parsed.diagnostics.push({ type: "error", message: `${flag} takes no other arguments` });
	else if (handle !== undefined) parsed.lookup = { want: flag === "--result" ? "result" : "status", handle };
	else if (key !== undefined && flag === "--status") parsed.lookup = { want: "status", key };
	else
		parsed.diagnostics.push({
			type: "error",
			message: value.startsWith("handle:")
				? `${flag}: ${value.slice("handle:".length)} is not a run handle; copy the handle from the run_accepted line the submitting run wrote to stderr (32 hex digits, a dot, 32 hex digits)`
				: flag === "--status"
					? "--status takes key:<key> or handle:<handle>"
					: "--result takes handle:<handle>, which the submitting run wrote to stderr; a key reads only --status",
		});
}

const VALID_THINKING: ReadonlyArray<ThinkingLevel> = THINKING_LEVELS;

const IMAGE_ATTACHMENT = /\.(?:png|jpe?g|gif|webp)$/i;

/** The fleet dispatch flags a run without `--agent` was given, named in the refusal, or null when there are none. */
function dispatchOnlyFlagConflict(parsed: RunCliArgs): string | null {
	const flags = [
		parsed.record === true ? "--record" : null,
		parsed.agentRuntime !== undefined ? "--runtime" : null,
		parsed.toolProfile !== undefined ? "--tool-profile" : null,
		parsed.worktree === true ? "--worktree" : null,
		parsed.review !== undefined ? "--review" : null,
		parsed.required.length > 0 ? "--require" : null,
	].filter((flag): flag is string => flag !== null);
	const last = flags.at(-1);
	if (last === undefined) return null;
	if (flags.length === 1) return `${last} is a fleet dispatch flag and requires --agent <recipe-id>`;
	return `${flags.slice(0, -1).join(", ")} and ${last} are fleet dispatch flags and require --agent <recipe-id>`;
}

/**
 * The run leaf/mode matrix, checked by the light parser so a refusal exits 2 before `run.js` loads.
 * Main mode is no `--agent`; agent mode is `--agent <recipe>` dispatch to a worker.
 *
 * | input                                                          | main  | agent |
 * | -------------------------------------------------------------- | ----- | ----- |
 * | --record, --slot, --agent-runtime, --tool-profile, --require, --worktree, --review | usage | ok |
 * | --review with --worktree                                       | usage | usage |
 * | --turn-mode, --allow-tools, --deny-tools, --delegate-tools, --no-delegate | ok | usage |
 * | --resume, --continue, --fork, --name                           | ok    | usage |
 * | --continue <runId> (an ACP delegation run to continue)         | text  | ok    |
 * | --fail-on-noop, --verify, --answers, --output                  | ok    | usage |
 * | --systemone                                                    | ok    | usage |
 * | @<image> (png, jpeg, gif, webp)                                | ok    | usage |
 * | --autonomy                                                     | ok    | usage |
 * | --idempotency-key (needs --output-format json, no -o)          | ok    | usage |
 * | --resume with --continue                                       | usage | usage |
 * | --fork without --resume or --continue                          | usage | usage |
 */

function runModeMatrixErrors(parsed: RunCliArgs): CliArgDiagnostic[] {
	const errors: CliArgDiagnostic[] = [];
	const conflict = (message: string): void => {
		errors.push({ type: "error", slug: "flag_conflict", message });
	};
	if (parsed.sessionId !== undefined && parsed.continueSession) {
		errors.push({ type: "error", message: "--resume and --continue name different sessions; pass one" });
	}
	if (parsed.forkSession && parsed.sessionId === undefined && !parsed.continueSession) {
		errors.push({
			type: "error",
			message: "--fork branches the session --resume <id> or --continue names; pass one of them",
		});
	}
	if (parsed.showSystemPrompt === true && parsed.dryRun !== true)
		errors.push({ type: "error", message: "--show-system-prompt applies only with --dry-run" });
	if (parsed.idempotencyKey === undefined) {
		if (parsed.idempotencyTtlSeconds !== undefined)
			errors.push({ type: "error", message: "--idempotency-ttl applies only with --idempotency-key" });
	} else if (parsed.outputFormat !== "json" || parsed.outputLastMessage !== undefined) {
		conflict("--idempotency-key keeps the run_end document; pass --output-format json, and no --output-last-message");
	}
	if (parsed.agentId === undefined) {
		if (parsed.attach === "pair" && parsed.steerChannel !== undefined)
			conflict("--attach pair and --steer-channel both control the run; choose one input source");
		const dispatchOnly = dispatchOnlyFlagConflict(parsed);
		if (dispatchOnly !== null) conflict(dispatchOnly);
		return errors;
	}
	if (parsed.review !== undefined && parsed.worktree === true) {
		conflict("--review runs in the run's kept task worktree; --worktree would create a new one, so pass one of them");
	}
	if (parsed.constraints) {
		conflict(
			"--turn-mode, --allow-tools, --deny-tools, --delegate-tools, and --no-delegate apply to the main-agent task",
		);
	}
	if (
		parsed.sessionId !== undefined ||
		parsed.continueSession ||
		parsed.forkSession ||
		parsed.sessionName !== undefined
	) {
		conflict("--resume, --continue, --fork and --name apply to the main agent; a worker has its own transcript");
	}
	const mainOnly: Array<[boolean, string]> = [
		[parsed.attach !== undefined, "--attach"],
		[parsed.failOnNoop, "--fail-on-noop"],
		[parsed.failOnVerify === true, "--fail-on-verify"],
		[parsed.exitCodeVerdict === true, "--exit-code"],
		[parsed.onPermission !== undefined, "--on-permission"],
		[parsed.dryRun === true, "--dry-run"],
		[parsed.maxRequests !== undefined, "--max-requests"],
		[parsed.maxToolCalls !== undefined, "--max-tool-calls"],
		[parsed.verify.length > 0, "--verify"],
		[parsed.answersFile !== undefined, "--answers"],
		[parsed.outputs.length > 0, "--output"],
		[parsed.systemOne !== undefined, "--systemone"],
		[parsed.idempotencyKey !== undefined, "--idempotency-key"],
	];
	for (const [present, flag] of mainOnly) {
		if (present) conflict(`${flag} applies to the main agent, not --agent dispatch`);
	}
	for (const file of parsed.fileArgs) {
		if (IMAGE_ATTACHMENT.test(file)) {
			conflict(`@${file}: image attachments go to the main agent, not --agent dispatch`);
		}
	}
	return errors;
}

/**
 * The `--trust-task-file` gate (SPEC 6.3, review H06). A task envelope is data a
 * supervisor may have got from elsewhere; `verify` (host bash outside the agent's
 * permissions and sandbox), `permissions.autonomy: "yolo"`, `cwd`, `output.lastMessage`,
 * `steerChannel`, and `attachments` outside the run directory widen what the host does.
 * Returns the refusal (exit 2 `task_authority`) when the envelope carries any of them
 * untrusted, else undefined. The same for a file and stdin.
 */
export function taskFileAuthorityRefusal(
	envelope: Readonly<Record<string, unknown>>,
	trusted: boolean,
): string | undefined {
	if (trusted) return undefined;
	const permissions = envelope.permissions;
	const yolo =
		typeof permissions === "object" &&
		permissions !== null &&
		(permissions as Record<string, unknown>).autonomy === "yolo";
	const output = envelope.output;
	const outputLastMessage =
		typeof output === "object" &&
		output !== null &&
		(output as Record<string, unknown>).lastMessage !== undefined &&
		(output as Record<string, unknown>).lastMessage !== null;
	const attachments =
		Array.isArray(envelope.attachments) &&
		envelope.attachments.some((entry) => {
			if (typeof entry !== "object" || entry === null) return false;
			const target = (entry as Record<string, unknown>).path;
			return typeof target === "string" && (path.isAbsolute(target) || relativePathEscapes(path.normalize(target)));
		});
	const widening = [
		...(envelope.verify !== undefined ? ["verify"] : []),
		...(yolo ? ["permissions.autonomy yolo"] : []),
		...(envelope.cwd !== undefined ? ["cwd"] : []),
		...(outputLastMessage ? ["output.lastMessage"] : []),
		...(envelope.steerChannel !== undefined && envelope.steerChannel !== null ? ["steerChannel"] : []),
		...(attachments ? ["attachments"] : []),
	];
	if (widening.length === 0) return undefined;
	return `task file carries ${widening.join(", ")}, which widen what the host does; pass --trust-task-file to accept ${widening.length === 1 ? "it" : "them"}`;
}

/** `--sandbox required` on a host with no OS sandbox: the exit-2 refusal before boot, else undefined. */
export function sandboxRequiredRefusal(availability: {
	available: boolean;
	reason: string | null;
}): string | undefined {
	if (availability.available) return undefined;
	return `--sandbox required, but no OS sandbox is available on this host (${availability.reason ?? "no backend"}); install bubblewrap or drop --sandbox required`;
}

/** SPEC 6.9: the limits this run was given, as the v2 envelope and `--dry-run` list them under `limits.requested`. */
export function requestedRunLimits(parsed: RunCliArgs): RunLimitsV2["requested"] {
	return {
		...(parsed.maxCostUsd !== undefined ? { maxCostUsd: parsed.maxCostUsd } : {}),
		...(parsed.maxRequests !== undefined ? { maxRequests: parsed.maxRequests } : {}),
		...(parsed.maxToolCalls !== undefined ? { maxToolCalls: parsed.maxToolCalls } : {}),
		...(parsed.timeoutSeconds !== undefined ? { timeoutSeconds: parsed.timeoutSeconds } : {}),
		...(parsed.requirePriced === true ? { requirePriced: true as const } : {}),
	};
}

export function parseRunCliArgs(argv: ReadonlyArray<string>): RunCliArgs {
	const parsed: RunCliArgs = {
		help: false,
		readOnly: false,
		json: false,
		required: [],
		noSkills: false,
		continueSession: false,
		forkSession: false,
		failOnNoop: false,
		verify: [],
		outputs: [],
		skillPaths: [],
		fileArgs: [],
		messages: [],
		diagnostics: [],
	};
	let continueOperand: { index: number; value: string } | null = null;

	for (let i = 0; i < argv.length; i += 1) {
		const arg = argv[i];
		const need = (flag: string): string | null => {
			const value = argv[i + 1];
			if (value === undefined || (value.startsWith("-") && !isNumericLiteral(value))) {
				parsed.diagnostics.push({ type: "error", message: `${flag} requires a value` });
				return null;
			}
			i += 1;
			return value;
		};
		// End of options: everything after "--" is message text, verbatim, so a prompt
		// that starts with a dash or an "@" is never read as a flag or a file.
		if (arg === "--") {
			parsed.messages.push(...argv.slice(i + 1));
			break;
		}
		if (arg === "--help" || arg === "-h") {
			parsed.help = true;
			continue;
		}
		if (arg === "--record") {
			parsed.record = true;
			continue;
		}
		if (arg === "--worktree") {
			parsed.worktree = true;
			continue;
		}
		if (arg === "--review") {
			const value = need(arg);
			if (value !== null) parsed.review = value;
			continue;
		}
		// Read where it stands, before any other flag is judged, so a run whose other flags fail still frames that
		// failure in the format it asked for.
		if (arg === "--output-format" || arg?.startsWith("--output-format=")) {
			const value = arg === "--output-format" ? need(arg) : arg.slice("--output-format=".length);
			if (value !== null) {
				if (isRunOutputFormat(value)) parsed.outputFormat = value;
				else parsed.diagnostics.push({ type: "error", message: "--output-format must be one of: text|json|stream-json" });
			}
			continue;
		}
		if (arg === "--output" || arg?.startsWith("--output=")) {
			const value = arg === "--output" ? need(arg) : arg.slice("--output=".length);
			if (value !== null && value.trim().length > 0) {
				if (!parsed.outputs.includes(value.trim())) parsed.outputs.push(value.trim());
			} else if (value !== null) parsed.diagnostics.push({ type: "error", message: "--output requires a path" });
			continue;
		}
		if (arg === "--output-last-message" || arg === "-o" || arg?.startsWith("--output-last-message=")) {
			const value = arg.startsWith("--output-last-message=") ? arg.slice("--output-last-message=".length) : need(arg);
			if (value !== null && value.length > 0) parsed.outputLastMessage = value;
			else if (value !== null) parsed.diagnostics.push({ type: "error", message: `${arg} requires a path` });
			continue;
		}
		if (arg === "--output-schema" || arg?.startsWith("--output-schema=")) {
			const value = arg === "--output-schema" ? need(arg) : arg.slice("--output-schema=".length);
			if (value !== null && value.length > 0) parsed.outputSchema = value;
			else if (value !== null) parsed.diagnostics.push({ type: "error", message: "--output-schema requires a path" });
			continue;
		}
		// `-` is a value here (the envelope from stdin), so this flag reads its value itself rather than through need().
		if (arg === "--task-file" || arg?.startsWith("--task-file=")) {
			const value = arg === "--task-file" ? argv[i + 1] : arg.slice("--task-file=".length);
			if (arg === "--task-file" && value !== undefined && (value === "-" || !value.startsWith("-"))) i += 1;
			if (value === undefined || value.length === 0 || (value !== "-" && value.startsWith("-")))
				parsed.diagnostics.push({ type: "error", message: "--task-file requires a path, or - for stdin" });
			else if (parsed.taskFile !== undefined)
				parsed.diagnostics.push({ type: "error", message: "--task-file names one envelope; pass it once" });
			else parsed.taskFile = value;
			continue;
		}
		if (arg === "--trust-task-file") {
			parsed.trustTaskFile = true;
			continue;
		}
		if (arg === "--route" || arg?.startsWith("--route=")) {
			const value = arg === "--route" ? need(arg) : arg.slice("--route=".length);
			if (value !== null) {
				const spec = parseRouteFlag(value);
				if (typeof spec === "string") parsed.diagnostics.push({ type: "error", message: `--route: ${spec}` });
				else parsed.routes = { ...parsed.routes, [spec.role]: spec.target };
			}
			continue;
		}
		if (arg === "--routes" || arg?.startsWith("--routes=")) {
			const value = arg === "--routes" ? need(arg) : arg.slice("--routes=".length);
			if (value !== null && value.trim().length > 0) parsed.routeSet = value;
			else if (value !== null) parsed.diagnostics.push({ type: "error", message: "--routes requires a route set name" });
			continue;
		}
		if (arg === "--model") {
			const value = need(arg);
			if (value !== null) parsed.model = value;
			continue;
		}
		if (arg === "--thinking") {
			const value = need(arg);
			if (value !== null) {
				if (VALID_THINKING.includes(value as ThinkingLevel)) parsed.thinking = value as ThinkingLevel;
				else
					parsed.diagnostics.push({
						type: "error",
						message: "--thinking must be one of: off|minimal|low|medium|high|xhigh|max",
					});
			}
			continue;
		}
		const admission = parseAttachFlag(argv, i, parsed.attach);
		if (admission) {
			if ("error" in admission) parsed.diagnostics.push({ type: "error", message: admission.error });
			else {
				parsed.attach = admission.value;
				i = admission.index;
			}
			continue;
		}
		if (arg === "--read-only") {
			parsed.readOnly = true;
			continue;
		}
		if (arg === "--autonomy") {
			const value = need(arg);
			if (value !== null) {
				const autonomy = autonomyFromUserInput(value);
				if (autonomy) parsed.autonomy = autonomy;
				else
					parsed.diagnostics.push({
						type: "error",
						message: "--autonomy must be default|yolo",
					});
			}
			continue;
		}
		if (arg === "--systemone") {
			const value = need(arg);
			if (value !== null) parsed.systemOne = value;
			continue;
		}
		if (arg === "--temperature") {
			const value = need(arg);
			if (value !== null) setNumberOption(parsed, "temperature", value, { min: 0 });
			continue;
		}
		if (arg === "--top-p") {
			const value = need(arg);
			if (value !== null) setNumberOption(parsed, "topP", value, { min: 0, max: 1 });
			continue;
		}
		if (arg === "--top-k") {
			const value = need(arg);
			if (value !== null) setNumberOption(parsed, "topK", value, { min: 0, integer: true });
			continue;
		}
		if (arg === "--min-p") {
			const value = need(arg);
			if (value !== null) setNumberOption(parsed, "minP", value, { min: 0, max: 1 });
			continue;
		}
		if (arg === "--presence-penalty") {
			const value = need(arg);
			if (value !== null) setNumberOption(parsed, "presencePenalty", value);
			continue;
		}
		if (arg === "--frequency-penalty") {
			const value = need(arg);
			if (value !== null) setNumberOption(parsed, "frequencyPenalty", value);
			continue;
		}
		if (arg === "--repeat-penalty") {
			const value = need(arg);
			if (value !== null) setNumberOption(parsed, "repeatPenalty", value);
			continue;
		}
		if (arg === "--agent") {
			const value = need(arg);
			if (value !== null) parsed.agentId = value;
			continue;
		}
		if (arg === "--runtime") {
			const value = need(arg);
			if (value !== null) parsed.agentRuntime = value;
			continue;
		}
		if (arg === "--tool-profile") {
			const value = need(arg);
			if (value !== null) parsed.toolProfile = value;
			continue;
		}
		if (arg === "--require") {
			const value = need(arg);
			if (value !== null) parsed.required.push(value);
			continue;
		}
		if (arg === "--no-skills") {
			parsed.noSkills = true;
			continue;
		}
		if (arg === "--turn-mode") {
			const value = need(arg);
			if (value === "answer" || value === "proposal" || value === "change")
				parsed.constraints = { ...parsed.constraints, mode: value };
			else if (value !== null)
				parsed.diagnostics.push({ type: "error", message: "--turn-mode must be answer, proposal, or change" });
			continue;
		}
		if (arg === "--no-delegate") {
			parsed.constraints = { ...parsed.constraints, delegation: "forbidden" };
			continue;
		}
		if (arg === "--allow-tools" || arg === "--delegate-tools" || arg === "--deny-tools") {
			const value = need(arg);
			if (value !== null) {
				const names = parseToolLimitList(arg, value);
				if ("error" in names) parsed.diagnostics.push({ type: "error", message: names.error });
				else
					parsed.constraints = {
						...parsed.constraints,
						...toolLimitConstraints(arg, names),
					};
			}
			continue;
		}
		if (arg === "--skill") {
			const value = need(arg);
			if (value !== null) parsed.skillPaths.push(value);
			continue;
		}
		if (arg === "--max-context-tokens" || arg?.startsWith("--max-context-tokens=")) {
			const value = arg === "--max-context-tokens" ? need(arg) : arg.slice("--max-context-tokens=".length);
			const n = value === null ? null : parseMaxContextTokens(value);
			if (typeof n === "number") parsed.maxContextTokens = n;
			else if (n !== null) parsed.diagnostics.push({ type: "error", message: n.error });
			continue;
		}
		if (arg === "--resume" || arg === "-r" || arg?.startsWith("--resume=")) {
			const value = arg.startsWith("--resume=") ? arg.slice("--resume=".length) : need(arg);
			if (value === "") parsed.diagnostics.push({ type: "error", message: "--resume requires a session" });
			else if (value !== null) parsed.sessionId = value;
			continue;
		}
		if (arg === "--fork") {
			parsed.forkSession = true;
			continue;
		}
		if (arg === "--name" || arg?.startsWith("--name=")) {
			const value = arg === "--name" ? need(arg) : arg.slice("--name=".length);
			if (value !== null && value.trim() === "")
				parsed.diagnostics.push({ type: "error", message: "--name requires a non-empty name" });
			else if (value !== null) parsed.sessionName = value.trim();
			continue;
		}
		if (arg === "--continue") {
			parsed.continueSession = true;
			// With --agent, which may come later, the next word is the run to continue; in main mode it stays task text.
			const operand = argv[i + 1];
			if (operand !== undefined && !operand.startsWith("-") && !operand.startsWith("@"))
				continueOperand = { index: parsed.messages.length, value: operand };
			continue;
		}
		if (arg === "--answers") {
			const value = need(arg);
			if (value !== null) parsed.answersFile = value;
			continue;
		}
		if (arg === "--steer-channel") {
			const value = need(arg);
			if (value !== null) {
				parsed.steerChannel = value;
			}
			continue;
		}
		if (arg === "--timeout" || arg?.startsWith("--timeout=")) {
			const value = arg === "--timeout" ? need(arg) : arg.slice("--timeout=".length);
			if (value !== null) {
				const seconds = durationSeconds("--timeout", value, parsed);
				if (seconds !== null) parsed.timeoutSeconds = seconds;
			}
			continue;
		}
		if (arg === "--verify") {
			const value = argv[i + 1];
			// The command is shell text, so it may start with a dash; only its absence or a blank is an error.
			if (value === undefined || value.trim().length === 0) {
				parsed.diagnostics.push({ type: "error", message: "--verify requires a shell command" });
			} else {
				i += 1;
				parsed.verify.push(value);
			}
			continue;
		}
		if (arg === "--verify-timeout" || arg?.startsWith("--verify-timeout=")) {
			const value = arg === "--verify-timeout" ? need(arg) : arg.slice("--verify-timeout=".length);
			if (value !== null) {
				const seconds = durationSeconds("--verify-timeout", value, parsed);
				if (seconds !== null) parsed.verifyTimeoutSeconds = seconds;
			}
			continue;
		}
		if (arg === "--fail-on-noop") {
			parsed.failOnNoop = true;
			continue;
		}
		if (arg === "--fail-on-verify") {
			parsed.failOnVerify = true;
			continue;
		}
		if (arg === "--exit-code") {
			parsed.exitCodeVerdict = true;
			continue;
		}
		if (arg === "--full-usage") {
			parsed.fullUsage = true;
			continue;
		}
		if (arg === "--on-permission" || arg?.startsWith("--on-permission=")) {
			const value = arg === "--on-permission" ? need(arg) : arg.slice("--on-permission=".length);
			if (value === "deny" || value === "fail") parsed.onPermission = value;
			else if (value !== null)
				parsed.diagnostics.push({ type: "error", message: `--on-permission must be deny or fail, not ${value}` });
			continue;
		}
		if (arg === "--idempotency-key" || arg?.startsWith("--idempotency-key=")) {
			const value = arg === "--idempotency-key" ? need(arg) : arg.slice("--idempotency-key=".length);
			if (value !== null && value.trim().length > 0) parsed.idempotencyKey = value;
			else if (value !== null) parsed.diagnostics.push({ type: "error", message: "--idempotency-key requires a key" });
			continue;
		}
		if (arg === "--idempotency-ttl" || arg?.startsWith("--idempotency-ttl=")) {
			const value = arg === "--idempotency-ttl" ? need(arg) : arg.slice("--idempotency-ttl=".length);
			const seconds = value === null ? null : durationSeconds("--idempotency-ttl", value, parsed);
			if (seconds !== null) parsed.idempotencyTtlSeconds = seconds;
			continue;
		}
		if (arg === "--status" || arg === "--result") {
			const value = need(arg);
			if (value !== null) parseRunLookup(arg, value, argv.length === 2, parsed);
			continue;
		}
		if (arg === "--dry-run") {
			parsed.dryRun = true;
			continue;
		}
		if (arg === "--show-system-prompt") {
			parsed.showSystemPrompt = true;
			continue;
		}
		if (arg === "--require-priced") {
			parsed.requirePriced = true;
			continue;
		}
		if (arg === "--sandbox") {
			const value = need(arg);
			if (value === "required") parsed.sandboxRequired = true;
			else if (value !== null)
				parsed.diagnostics.push({
					type: "error",
					message: `--sandbox accepts only required (a one-run tightening of safety.sandbox), not ${value}`,
				});
			continue;
		}
		if (arg === "--max-requests" || arg === "--max-tool-calls") {
			const value = need(arg);
			if (value !== null) {
				const count = /^[0-9]+$/.test(value) ? Number(value) : Number.NaN;
				if (!Number.isSafeInteger(count) || count < 1)
					parsed.diagnostics.push({ type: "error", message: `${arg} must be a positive whole number, not ${value}` });
				else if (arg === "--max-requests") parsed.maxRequests = count;
				else parsed.maxToolCalls = count;
			}
			continue;
		}
		if (arg === "--max-cost-usd") {
			const value = need(arg);
			if (value !== null) {
				const usd = Number(value);
				if (Number.isFinite(usd) && usd > 0) parsed.maxCostUsd = usd;
				else parsed.diagnostics.push({ type: "error", message: "--max-cost-usd must be a positive number of US dollars" });
			}
			continue;
		}
		if (arg === "--cwd") {
			const value = need(arg);
			if (value !== null) parsed.cwd = value;
			continue;
		}
		if (arg === "-") {
			parsed.stdin = true;
			continue;
		}
		if (arg === "--json" || arg?.startsWith("--json=")) {
			parsed.diagnostics.push({
				type: "error",
				slug: "unknown_flag",
				message: `unknown option: ${arg}; use --output-format json (or stream-json)`,
			});
			continue;
		}
		if (arg?.startsWith("-")) {
			// C17 `unknown_flag`, a global or interactive-only flag written after `run` included.
			parsed.diagnostics.push({
				type: "error",
				slug: "unknown_flag",
				message:
					globalFlagPositionHint(arg, "run") ??
					`unknown option: ${arg}${didYouMean(
						arg,
						RUN_FLAGS.map((flag) => flag.name),
					)}`,
			});
			continue;
		}
		if (arg !== undefined) {
			if (arg.startsWith("@") && arg.length > 1) parsed.fileArgs.push(arg.slice(1));
			else parsed.messages.push(arg);
		}
	}

	// `--agent <id> --continue <runId>` continues that run's peer session instead of the main session.
	if (parsed.agentId !== undefined && parsed.continueSession) {
		parsed.continueSession = false;
		if (continueOperand !== null && parsed.messages[continueOperand.index] === continueOperand.value) {
			parsed.messages.splice(continueOperand.index, 1);
			parsed.continueRunId = continueOperand.value;
		} else
			parsed.diagnostics.push({
				type: "error",
				message: "--continue with --agent needs the run to continue: --continue <runId>",
			});
	}

	// SPEC 6.2: the envelope carries the task and its attachments, so argv may carry neither.
	if (
		parsed.taskFile !== undefined &&
		(parsed.messages.length > 0 || parsed.fileArgs.length > 0 || parsed.stdin === true)
	) {
		parsed.diagnostics.push({
			type: "error",
			slug: "task_file_conflict",
			message: "--task-file carries the task and its attachments; drop the task text, @file and - from the command line",
		});
	}
	if (parsed.trustTaskFile === true && parsed.taskFile === undefined) {
		parsed.diagnostics.push({ type: "error", message: "--trust-task-file applies only with --task-file" });
	}
	// With --task-file the cross-flag checks run once, on the command line merged with the envelope (task-envelope.ts),
	// so a flag here and its partner in the envelope are judged together.
	if (parsed.taskFile !== undefined) return parsed;
	parsed.diagnostics.push(...runModeMatrixErrors(parsed));
	if (parsed.agentId !== undefined && parsed.autonomy !== undefined) {
		parsed.diagnostics.push({
			type: "error",
			slug: "flag_conflict",
			message: "--autonomy applies to the main agent; use --read-only to restrict --agent dispatch",
		});
	}
	if (parsed.verifyTimeoutSeconds !== undefined && parsed.verify.length === 0) {
		parsed.diagnostics.push({ type: "error", message: "--verify-timeout applies only with --verify" });
	}
	if (parsed.failOnVerify === true && parsed.verify.length === 0) {
		parsed.diagnostics.push({ type: "error", message: "--fail-on-verify applies only with --verify" });
	}
	if (parsed.fullUsage === true && parsed.outputFormat !== "json" && parsed.outputFormat !== "stream-json") {
		parsed.diagnostics.push({
			type: "error",
			message: "--full-usage applies only with --output-format json|stream-json",
		});
	}
	const toolConflict = parsed.constraints === undefined ? undefined : toolLimitConflict(parsed.constraints);
	if (toolConflict !== undefined)
		parsed.diagnostics.push({ type: "error", slug: "flag_conflict", message: toolConflict });
	return parsed;
}

/**
 * A `--timeout`-style value (C11): `90`, `90s`, `15m`, `2h` or `500ms`; a bare number stays seconds. The run's
 * timers cap what a value may be, so a larger one is refused rather than clamped.
 */
function durationSeconds(flag: string, value: string, parsed: RunCliArgs): number | null {
	const duration = parseDuration(value, { bareUnit: "s" });
	if (duration.ok && duration.ms <= MAX_TIMER_DELAY_MS) return duration.ms / 1000;
	parsed.diagnostics.push({
		type: "error",
		message: duration.ok
			? `${flag} must be no longer than ${Math.floor(MAX_TIMER_DELAY_MS / 1000)} seconds`
			: `${flag}: ${duration.message}`,
	});
	return null;
}

function setNumberOption(
	parsed: RunCliArgs,
	key: keyof NonNullable<RunCliArgs["sampling"]>,
	raw: string,
	limits: { min?: number; max?: number; integer?: boolean } = {},
): void {
	const value = Number(raw);
	if (!Number.isFinite(value)) {
		parsed.diagnostics.push({ type: "error", message: `--${kebab(key)} must be a number` });
		return;
	}
	if (limits.min !== undefined && value < limits.min) {
		parsed.diagnostics.push({ type: "error", message: `--${kebab(key)} must be >= ${limits.min}` });
		return;
	}
	if (limits.max !== undefined && value > limits.max) {
		parsed.diagnostics.push({ type: "error", message: `--${kebab(key)} must be <= ${limits.max}` });
		return;
	}
	const normalized = limits.integer === true ? Math.floor(value) : value;
	parsed.sampling = { ...(parsed.sampling ?? {}), [key]: normalized };
}

function kebab(value: string): string {
	return value.replace(/[A-Z]/g, (match) => `-${match.toLowerCase()}`);
}

function isNumericLiteral(value: string): boolean {
	return value.startsWith("-") && !value.startsWith("--") && Number.isFinite(Number(value));
}
