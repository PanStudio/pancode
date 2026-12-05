// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { realpathSync } from "node:fs";
import path from "node:path";
import { performance } from "node:perf_hooks";
import { type PancodeSettings, readSettings } from "../core/config.js";
import { loadDomains } from "../core/domain-loader.js";
import { setAutonomousCommitProcess } from "../core/git-commit-attribution.js";
import { parseJsonObjectPayload } from "../core/json-payload.js";
import { readPancodeVersion } from "../core/package-root.js";
import { relativePathEscapes } from "../core/path-containment.js";
import { agentRoute, presetNames, presetRoute, WORKER_SLOTS } from "../core/presets.js";
import { keepConnectionOrigins } from "../core/project-connection-urls.js";
import { requirePricedRefusal, withRunOverrides } from "../core/run-overrides.js";
import { SESSION_COST_CEILING_EXIT_CODE } from "../core/session-cost-ceiling.js";
import { readStrictLayeredSettings, settingsSourceFor } from "../core/settings-layers.js";
import { telemetryHub } from "../core/telemetry/hub.js";
import { getTerminationCoordinator } from "../core/termination.js";
import { setRunDeadline } from "../core/termination-phase.js";
import { pancodeDataDir } from "../core/xdg.js";
import { autonomyCeilingRefusal, yoloRootRefusal } from "../core/yolo-host.js";
import type { isUserOriginAudienceRefusal } from "../domains/agents/spec.js";
import type { DispatchRequest } from "../domains/dispatch/contract.js";
import { defaultRoutingIntent } from "../domains/dispatch/routing-intent.js";
import type { RunResult } from "../domains/dispatch/types.js";
import { forcedAcpAgentId } from "../domains/interop/peer-modes.js";
import { runtimeNotRegistered } from "../domains/providers/runtime-not-registered.js";
import { SessionCostCeilingError } from "../domains/scheduling/budget.js";
import type { ImageContent } from "../engine/types.js";
import type { HeadlessRunDeadline } from "../entry/boot-options.js";
import { applyRouteOverlay } from "../entry/route-overlay.js";
import { redactUrlCredentials } from "../lib/secrets/redaction.js";
import { FileReferenceError, readFileArgsAsync } from "../tools/file-references.js";
import { isToolProfileName } from "../tools/profiles.js";
import { dispatchOnlyFlagConflict, type RunCliArgs, requestedRunLimits, sandboxRequiredRefusal } from "./args.js";
import { classifyDefaultConnection } from "./default-connection.js";
import { buildInitialMessage, readPipedStdin } from "./initial-message.js";
import { writeFrame } from "./modes/jsonl.js";
import type { RunJsonAdmissionRefusedFrame, RunJsonAgentFrame } from "./modes/run-json-schema.js";
import { RUN_JSON_SCHEMA_VERSION } from "./modes/run-json-schema.js";
import { flushRawStdout, handleRunStdoutErrors, restoreStdout, takeOverStdout } from "./output-guard.js";
import { loadScriptedAnswers } from "./run-answers.js";
import {
	completionExitCode,
	noteAgentAnswer,
	noteAgentRunCompletion,
	noteMainRunV2,
	noteStructuredV2,
	noteTextAnswer,
	requestRunTextSummary,
	startRunOutput,
	withRunFailureReporting,
	withRunResultV2,
	writeLocalAnswer,
	writeRunDiagnostic,
} from "./run-failure.js";
import { RUN_HELP as HELP, RUN_USAGE as USAGE } from "./run-help.js";
import { setupSteerChannel } from "./steer-channel.js";
import { parseRunArgsWithTaskFile } from "./task-envelope.js";

/**
 * Enter the directory `--cwd` names, the way `acp --cwd` does. Everything a run
 * resolves against the working directory reads `process.cwd()`: layered
 * settings, context files, skill discovery, `@file` references, the session
 * ledger, and every tool path (`src/tools/path-utils.ts`). So the chdir happens
 * before any of that, and the path is canonicalized first so the run ledger and
 * every later comparison name the same physical directory. Returns null on
 * success, or the resolved path that could not be entered.
 */
function enterRunCwd(value: string): string | null {
	const resolved = path.resolve(value);
	try {
		process.chdir(realpathSync(resolved));
		return null;
	} catch {
		return resolved;
	}
}

/** timeout(1)'s status, and the one code-step already uses for a timeout. */
const RUN_TIMEOUT_EXIT_CODE = 124;

/**
 * Arm `--timeout`. On expiry the timer starts the process's coordinated
 * shutdown, the path a SIGTERM takes, so the headless drain hook aborts the
 * turn, bash-exec signals any running tool's process group, and the run is
 * recorded before exit. A shutdown that is already under way (a signal, or the
 * run settling on its own) owns the exit code, so the timer then does nothing.
 * The timer is unref'd: it bounds the run and never keeps the process alive.
 */
function armRunTimeout(seconds: number): HeadlessRunDeadline {
	const coordinator = getTerminationCoordinator();
	let expired = false;
	// The budget counts from process start (performance.now() is measured from the time origin), so module
	// load and boot spend it too and `--timeout N` bounds the caller's wall time.
	const endsAt = seconds * 1000;
	const timer = setTimeout(
		() => {
			if (coordinator.getPhase() !== "idle") return;
			expired = true;
			writeRunDiagnostic(`pancode run: timed out after ${seconds}s (--timeout)\n`);
			void coordinator.shutdown(RUN_TIMEOUT_EXIT_CODE);
		},
		Math.max(0, Math.ceil(endsAt - performance.now())),
	);
	timer.unref();
	// Tools arm their own waits against it, so no shell wait outlives the run (XR-12).
	setRunDeadline(endsAt);
	return {
		seconds,
		expired: () => expired,
		settle: () => {
			clearTimeout(timer);
			setRunDeadline(null);
		},
		remainingMs: () => Math.max(0, endsAt - performance.now()),
	};
}

/**
 * True when an explicit --connection override names a connection that is not in
 * effective settings.connections. Include project overlays just as the runtime
 * resolver does (providers.getConnection), so this mirrors its `connection-not-found`
 * verdict without booting the providers domain. Unreadable/invalid settings
 * fall through (returns false) so the normal boot path surfaces that error
 * instead of a misleading "connection not found".
 */
export function explicitConnectionMissing(connectionId: string): boolean {
	try {
		return !readStrictLayeredSettings(process.cwd()).settings.connections.some(
			(connection) => connection.id === connectionId,
		);
	} catch {
		return false;
	}
}

/** Why `--preset <name>` cannot apply, or null when the layered settings define it. */
export function unknownPresetError(name: string): string | null {
	let names: string[];
	try {
		names = presetNames(readStrictLayeredSettings(process.cwd()).settings);
	} catch {
		// Unreadable settings keep the boot path's own diagnostic.
		return null;
	}
	if (names.includes(name)) return null;
	return `preset '${name}' is not defined; ${names.length > 0 ? `defined: ${names.join(", ")}` : "settings define no presets"}`;
}

/**
 * A home with no saved chat route borrows the one usable credentialed route for this run only (S-74),
 * in memory, so a CI job with one key in its environment runs without a setup step. Null leaves the
 * run to its established path; a number is the exit code for a choice the operator has to make.
 */
export async function borrowHeadlessRoute(
	connectionId: string | undefined,
	model: string | undefined,
	preset?: string,
): Promise<{ settings: PancodeSettings; notice: string } | number | null> {
	let settings: PancodeSettings;
	let projectConnections: boolean;
	try {
		const layered = readStrictLayeredSettings(process.cwd());
		// The routes the run will take: the active preset (`--preset`, else `presets.use`) over the saved leaves.
		settings = applyRouteOverlay(layered.settings, preset !== undefined ? { preset } : undefined);
		// `connections` replaces wholesale across layers, so a project origin means every saved connection is the project's.
		projectConnections = settingsSourceFor(layered.sources, "connections").startsWith("project");
	} catch {
		// The boot path reports unreadable settings with its own diagnostic.
		return null;
	}
	// A project that chose its connections chose the route too; borrowing anything else would override that choice.
	if (projectConnections) return null;
	if (classifyDefaultConnection(settings).kind !== "no-connection") return null;
	if (connectionId !== undefined && settings.connections.some((connection) => connection.id === connectionId))
		return null;
	const { headlessChatRoute } = await import("./detect-chat-routes.js");
	const found = await headlessChatRoute(settings, connectionId, {
		...(model !== undefined ? { model } : {}),
		projectConnections,
	});
	if (found.kind === "none") {
		// The memory refusal is the whole answer; booting on would add the generic no-connection line after it.
		if (found.reservedForMemory !== undefined && model === undefined) {
			writeRunDiagnostic(
				`pancode run: the only usable saved connection, ${found.reservedForMemory}, is reserved for memory (context.memory.connection); add a chat connection or pass --connection <id>\n`,
			);
			return 2;
		}
		return null;
	}
	if (found.kind === "several") {
		const list = found.routes.map((route) => `${route.connection.id} from ${route.source}`).join(", ");
		writeRunDiagnostic(`pancode run: several routes are usable (${list}); choose one with --connection <id>\n`);
		return 2;
	}
	if (found.kind === "needs-model") {
		const { route } = found;
		writeRunDiagnostic(
			`pancode run: using ${route.connection.id} from ${route.source} needs --model <id> (no default model for ${route.runtime.id})\n`,
		);
		return 2;
	}
	const { route } = found;
	return {
		settings: found.settings,
		notice: `no chat route is saved; using ${route.connection.id} / ${route.model} from ${route.source} for this run`,
	};
}

/** Exit code for a run interrupted before its first request, by the 128+SIGINT convention. */
const RUN_INTERRUPTED_EXIT = 130;

/**
 * A dispatch without declared intent infers its path scope from the task text,
 * and that inference refuses any absolute path token, so `run --agent ... @file`
 * failed on the attachment's own `<file name="/abs/...">` opener. An attachment
 * inside the workspace is named by its workspace-relative path instead; one
 * outside keeps its absolute name and is refused as before.
 */
function workspaceRelativeFileNames(text: string, referencedPaths: ReadonlyArray<string>, cwd: string): string {
	let named = text;
	for (const absolute of new Set(referencedPaths)) {
		const local = path.relative(cwd, absolute);
		if (local === "" || relativePathEscapes(local)) continue;
		named = named.replaceAll(`<file name="${absolute}">`, `<file name="${local.split(path.sep).join("/")}">`);
	}
	return named;
}

async function assemblePrompt(parsed: RunCliArgs): Promise<
	| {
			prompt: string;
			images?: ReadonlyArray<ImageContent>;
			workingContextPaths?: ReadonlyArray<string>;
	  }
	| number
> {
	const messages = parsed.messages.length > 0 ? [parsed.messages.join(" ")] : [];
	if (parsed.stdin === true && process.stdin.isTTY) {
		writeRunDiagnostic("pancode run: `-` reads the task from stdin, but stdin is a terminal\n", "empty_task");
		process.stderr.write(USAGE);
		return 2;
	}
	// SPEC 6.2 (maintainer ruling of 2026-11-20): stdin is read only for a bare `-`, never implicitly and with no
	// wait; a --task-file run never reads it for task text, since the envelope carries the task.
	const stdinContent = parsed.taskFile === undefined && parsed.stdin === true ? await readPipedStdin() : undefined;
	// Boot has not armed the termination coordinator yet, so without this listener
	// SIGINT killed the process by default while a PDF extraction ran on.
	const interrupt = new AbortController();
	const onInterrupt = (): void => interrupt.abort();
	process.on("SIGINT", onInterrupt);
	let fileRefs: Awaited<ReturnType<typeof readFileArgsAsync>>;
	try {
		fileRefs = await readFileArgsAsync(parsed.fileArgs, {
			cwd: process.cwd(),
			missing: "error",
			signal: interrupt.signal,
		});
	} catch (err) {
		if (!interrupt.signal.aborted) throw err;
		writeRunDiagnostic("pancode run: interrupted while reading file attachments; nothing was sent\n");
		return RUN_INTERRUPTED_EXIT;
	} finally {
		process.off("SIGINT", onInterrupt);
	}
	// A SIGINT that landed after the last read still counts; the operator asked for nothing to be sent.
	if (interrupt.signal.aborted) {
		writeRunDiagnostic("pancode run: interrupted while reading file attachments; nothing was sent\n");
		return RUN_INTERRUPTED_EXIT;
	}
	for (const diagnostic of fileRefs.diagnostics) {
		writeRunDiagnostic(`${diagnostic.type}: ${diagnostic.message}\n`);
	}
	if (fileRefs.diagnostics.some((diagnostic) => diagnostic.type === "error")) return 2;
	const fileText =
		parsed.agentId === undefined
			? fileRefs.text
			: workspaceRelativeFileNames(fileRefs.text, fileRefs.referencedPaths, process.cwd());
	const initial = buildInitialMessage({
		messages,
		...(stdinContent !== undefined ? { stdinContent } : {}),
		...(fileText.length > 0 ? { fileText } : {}),
		...(fileRefs.images.length > 0 ? { fileImages: fileRefs.images } : {}),
	});
	if (!initial.initialMessage || initial.initialMessage.trim().length === 0) {
		writeRunDiagnostic(
			'pancode run: empty task; give it as text (run "<task>") or pass - to read it from stdin\n',
			"empty_task",
		);
		process.stderr.write(USAGE);
		return 2;
	}
	return {
		prompt:
			parsed.outputs.length > 0
				? `${initial.initialMessage}\n\n${parsed.outputs.map((path) => `output: ${path}`).join("\n")}`
				: initial.initialMessage,
		...(initial.initialImages && initial.initialImages.length > 0 ? { images: initial.initialImages } : {}),
		...(fileRefs.referencedPaths.length > 0 ? { workingContextPaths: fileRefs.referencedPaths } : {}),
	};
}

/**
 * Preflight every explicit --skill path. Returns one message per path that
 * yields no usable skill, built from the loader's own diagnostics (missing
 * path, not a skill package, or validation failure such as a missing
 * description). Exported for contracts tests.
 */
async function explicitSkillPathErrors(skillPaths: ReadonlyArray<string>): Promise<string[]> {
	const errors: string[] = [];
	// The skill loader's graph loads only when a --skill path is given.
	if (skillPaths.length === 0) return errors;
	const { loadSkills } = await import("../domains/hub/index.js");
	for (const skillPath of skillPaths) {
		const list = loadSkills({ disableDiscovery: true, explicitSkillPaths: [skillPath] });
		if (list.items.length > 0) continue;
		const detail = list.diagnostics.map((diagnostic) => diagnostic.message).join("; ");
		errors.push(detail.length > 0 ? detail : `explicit skill path loaded no skills: ${skillPath}`);
	}
	return errors;
}

/**
 * Refuse commands the headless prompt path cannot execute. Skill invocations
 * and prompt templates have production expansion paths; interactive commands
 * do not, so accepting them would send their literal text to the model.
 *
 * `parseSlashCommand` is the canonical shape test and the canonical registry
 * walk, so a token that is one word of letters, digits, hyphens, or colons and
 * names no command lands here exactly as it does in the editor. Prose keeps
 * reaching the model: an absolute path such as `/home/user/notes` carries a
 * separator and is not one word, and `\/tmp is full` is the same escape the
 * editor honors.
 *
 * A prompt template claims the token before the refusal does. Only membership
 * is checked, not expansion: a template that exists but refuses (an untrusted
 * project root, an unreadable body) has its own message, which the headless
 * boot path already prints from the expansion itself. Deciding that here would
 * duplicate the trust rules and put two refusals on one token. A display-only
 * template is the one expansion decided here, because it needs no boot at all.
 *
 * Both modules are imported lazily, so a task that does not start with a slash
 * pays for neither. The laziness is a startup-cost choice and nothing more: for
 * bundle partitioning a dynamic import is worse than a static one, because a
 * dynamically imported module becomes a chunk split point by itself. What keeps
 * this edge safe is the other end. `slash-commands.ts` is a declared CLI seam
 * whose own imports stay off the interactive render graph, so reaching it does
 * not make this file a second reacher of the chunk the instant shell's Stage 0
 * closure sits on. Boundaries rule6 in `tests/boundaries/check-boundaries.ts`
 * holds both halves of that.
 */
type HeadlessSlashPreflight = { refusal: string } | { display: string } | null;

async function headlessSlashPreflight(
	task: string,
	skillOptions: { disableDiscovery: boolean; explicitSkillPaths: ReadonlyArray<string> },
): Promise<HeadlessSlashPreflight> {
	if (!task.trim().startsWith("/")) return null;
	const { parseSlashCommand } = await import("../session-control/slash-commands.js");
	const command = parseSlashCommand(task);
	if (command.kind === "skill-invocation") {
		const { expandPromptTemplateInput, loadPromptTemplates, loadSkills, parsePendingSkillRequests } = await import(
			"../domains/hub/index.js"
		);
		const skillRequest = parsePendingSkillRequests(task, loadSkills({ cwd: process.cwd(), ...skillOptions }), {
			cwd: process.cwd(),
		});
		const expansion = expandPromptTemplateInput(skillRequest.text, loadPromptTemplates({ cwd: process.cwd() }));
		if (expansion.expanded === false && expansion.display) return { display: expansion.display.text };
		return null;
	}
	if (command.kind === "unknown" || command.kind === "empty") return null;
	if (command.kind !== "unknown-command") {
		return {
			refusal:
				"interactive commands are not supported by pancode run; use interactive chat or the corresponding CLI command",
		};
	}
	// An extension command or a takeover is answered by the runtime the boot path starts (WTF-P F04).
	const { installedExtensionClaims } = await import("../domains/extensions/index.js");
	if (installedExtensionClaims(command.token, process.cwd())) return null;
	const { expandPromptTemplateInput, loadPromptTemplates } = await import("../domains/hub/index.js");
	const templates = loadPromptTemplates({ cwd: process.cwd() });
	if (!templates.items.some((template) => template.name === command.token)) {
		// `/<id>:<prompt>` names a trusted MCP server's recorded prompt; the boot path asks the server for it.
		const { recordedMcpPromptCommands } = await import("./mcp.js");
		if (recordedMcpPromptCommands(process.cwd()).has(command.token)) return null;
		return { refusal: `/${command.token} is not a command. Type /help for the list.` };
	}
	// A display-only template is for the operator, so it is answered here and
	// costs no boot: no provider, no session, no model. Everything else, the
	// refusals included, stays with the boot path as described above.
	const expansion = expandPromptTemplateInput(task, templates);
	if (expansion.expanded === false && expansion.display) return { display: expansion.display.text };
	return null;
}

export async function runPancodeRun(
	args: ReadonlyArray<string>,
	options: {
		apiKey?: string;
		noContextFiles?: boolean;
		noSkills?: boolean;
		noMcp?: boolean;
		skillPaths?: ReadonlyArray<string>;
	} = {},
): Promise<number> {
	const parsed = await parseRunArgsWithTaskFile(args);
	const coordinator = getTerminationCoordinator();
	handleRunStdoutErrors((code) => coordinator.shutdown(code));
	// Nobody attends a headless run, so its commits are autonomous (integrations.git.commitAuthor).
	setAutonomousCommitProcess(true);
	const v2Format =
		parsed.outputFormat === "json" || parsed.outputFormat === "stream-json" ? parsed.outputFormat : undefined;
	if (v2Format !== undefined) {
		// Schema v2 runs the JSON machinery as a full stream and reframes it at the writer (run-failure.ts).
		parsed.json = true;
	} else if (parsed.agentId === undefined) {
		// Text is the default format, so a run without --output-format ends with the same summary line.
		requestRunTextSummary();
	}
	const execute = async (): Promise<number> => {
		try {
			return await executeRunCommand(parsed, options);
		} catch (error) {
			if (!(error instanceof FileReferenceError)) throw error;
			writeRunDiagnostic(`${error.message}\n`);
			return 2;
		}
	};
	if (v2Format !== undefined) {
		return withRunResultV2(
			{
				format: v2Format,
				mode: parsed.agentId !== undefined ? "agent" : "main",
				...(parsed.agentId !== undefined ? { agentId: parsed.agentId } : {}),
				verify: parsed.verify,
				...(parsed.outputLastMessage !== undefined ? { outputLastMessage: parsed.outputLastMessage } : {}),
				...(parsed.steerChannel !== undefined ? { steerChannel: parsed.steerChannel } : {}),
				...(parsed.cwd !== undefined ? { cwd: parsed.cwd } : {}),
				...(parsed.timeoutSeconds !== undefined ? { timeoutSeconds: parsed.timeoutSeconds } : {}),
				limits: requestedRunLimits(parsed),
				...(parsed.exitCodeVerdict === true ? { exitCode: true as const } : {}),
				...(parsed.fullUsage === true ? { fullUsage: true as const } : {}),
			},
			execute,
		);
	}
	// Text output: the v2 writer is the only JSON writer, so this wrapper adds only text mode's `-o`. `-o` is written
	// only on exit 0, so `--exit-code` maps the run's exit before the wrapper settles it.
	return withRunFailureReporting(
		async () => completionExitCode(await execute(), parsed.exitCodeVerdict === true),
		parsed.outputLastMessage !== undefined
			? { path: parsed.outputLastMessage, ...(parsed.cwd !== undefined ? { cwd: parsed.cwd } : {}) }
			: undefined,
		parsed.exitCodeVerdict === true,
	);
}

async function executeRunCommand(
	parsed: RunCliArgs,
	options: {
		apiKey?: string;
		noContextFiles?: boolean;
		noSkills?: boolean;
		noMcp?: boolean;
		skillPaths?: ReadonlyArray<string>;
	},
): Promise<number> {
	// One-run overrides ride the scoped run-overrides transport (restored on
	// exit) so dispatched worker subprocesses inherit them; see
	// core/run-overrides.ts. The main agent applies its sampling flags per turn
	// (cli/modes/print.ts), so only `--agent` carries them here, where the
	// worker is the only reader.
	return withRunOverrides(
		{
			...(parsed.maxContextTokens !== undefined ? { maxContextTokens: parsed.maxContextTokens } : {}),
			...(parsed.agentId !== undefined && parsed.sampling !== undefined ? { sampling: { ...parsed.sampling } } : {}),
			// Tighten-only; workers inherit it with the rest of the transport.
			...(parsed.sandboxRequired === true ? { sandbox: "required" as const } : {}),
			...(parsed.requirePriced === true ? { requirePriced: true as const } : {}),
		},
		async () => {
			if (parsed.help) {
				(parsed.json ? process.stderr : process.stdout).write(HELP);
				return 0;
			}
			for (const diagnostic of parsed.diagnostics) {
				writeRunDiagnostic(`pancode run: ${diagnostic.message}\n`, diagnostic.slug);
			}
			if (parsed.diagnostics.some((diagnostic) => diagnostic.type === "error")) {
				process.stderr.write(USAGE);
				return 2;
			}
			const dispatchOnly = parsed.agentId === undefined ? dispatchOnlyFlagConflict(parsed) : null;
			if (dispatchOnly !== null) {
				writeRunDiagnostic(`pancode run: ${dispatchOnly}\n`, "flag_conflict");
				process.stderr.write(USAGE);
				return 2;
			}
			if (parsed.sandboxRequired === true) {
				// Decided before boot: a required sandbox the host lacks is a usage error, not a run that refuses every command.
				const { sandboxAvailability } = await import("../core/sandbox/availability.js");
				const refusal = sandboxRequiredRefusal(sandboxAvailability());
				if (refusal !== undefined) {
					writeRunDiagnostic(`pancode run: ${refusal}\n`);
					return 2;
				}
			}
			// Without --agent, --read-only is the main agent's enforced ceiling,
			// carried in the task scope so every continuation keeps it.
			if (parsed.readOnly && parsed.agentId === undefined) parsed.constraints = { ...parsed.constraints, readOnly: true };
			// The per-run caps ride the task scope too, so a later turn of the run still counts.
			if ((parsed.maxRequests !== undefined || parsed.maxToolCalls !== undefined) && parsed.agentId === undefined)
				parsed.constraints = {
					...parsed.constraints,
					runCaps: {
						...(parsed.maxRequests !== undefined ? { maxRequests: parsed.maxRequests } : {}),
						...(parsed.maxToolCalls !== undefined ? { maxToolCalls: parsed.maxToolCalls } : {}),
					},
				};
			if (parsed.constraints && parsed.agentId !== undefined) {
				writeRunDiagnostic(
					"pancode run: --turn-mode, --allow-tools, --delegate-tools, and --no-delegate apply to the main-agent task\n",
					"flag_conflict",
				);
				return 2;
			}
			if (parsed.sessionId !== undefined && parsed.continueSession) {
				writeRunDiagnostic("pancode run: --resume and --continue name different sessions; pass one\n");
				process.stderr.write(USAGE);
				return 2;
			}
			// A dispatched agent runs in its own worker with its own transcript,
			// so there is no main-agent session for it to continue.
			if ((parsed.sessionId !== undefined || parsed.continueSession) && parsed.agentId !== undefined) {
				writeRunDiagnostic(
					"pancode run: --resume, --continue, --fork and --name apply to the main agent; a worker has its own transcript\n",
					"flag_conflict",
				);
				process.stderr.write(USAGE);
				return 2;
			}
			// A worker's run settles inside the dispatch domain, where a
			// failed outcome also feeds retry policy, so the no-op verdict stays a
			// main-agent contract rather than a flag --agent would silently ignore.
			if (parsed.failOnNoop && parsed.agentId !== undefined) {
				writeRunDiagnostic(
					"pancode run: --fail-on-noop applies to the main agent, not --agent dispatch\n",
					"flag_conflict",
				);
				process.stderr.write(USAGE);
				return 2;
			}
			if (parsed.verify.length > 0 && parsed.agentId !== undefined) {
				writeRunDiagnostic("pancode run: --verify applies to the main agent, not --agent dispatch\n", "flag_conflict");
				process.stderr.write(USAGE);
				return 2;
			}
			if (parsed.answersFile !== undefined && parsed.agentId !== undefined) {
				writeRunDiagnostic("pancode run: --answers applies to the main agent, not --agent dispatch\n", "flag_conflict");
				process.stderr.write(USAGE);
				return 2;
			}
			// Yolo as root outside a container is refused before boot (#407), as is
			// yolo above the autonomy ceiling of the session that started this run.
			if (parsed.autonomy === "yolo") {
				const refusal = yoloRootRefusal() ?? autonomyCeilingRefusal();
				if (refusal !== null) {
					writeRunDiagnostic(`pancode run: ${refusal}\n`);
					return 2;
				}
			}
			// Armed before anything that can block (piped stdin, boot, the
			// provider), so the limit covers the whole run. Every return below
			// settles it: the CLI sets process.exitCode and lets the event loop
			// drain, so a timer left armed behind a usage error and any lingering
			// handle would fire shutdown(124) over that error's exit 2.
			const deadline = parsed.timeoutSeconds === undefined ? undefined : armRunTimeout(parsed.timeoutSeconds);
			try {
				if (parsed.cwd !== undefined) {
					const unusable = enterRunCwd(parsed.cwd);
					if (unusable !== null) {
						writeRunDiagnostic(`pancode run: --cwd is not a directory this process can enter: ${unusable}\n`);
						return 2;
					}
				}
				const reviewSubject = parsed.agentId === undefined ? undefined : await enterReviewSubject(parsed, parsed.agentId);
				if (typeof reviewSubject === "number") return reviewSubject;

				const noSkills = options.noSkills === true || parsed.noSkills === true;
				const skillPaths = Array.from(new Set([...(options.skillPaths ?? []), ...parsed.skillPaths]));
				// An explicit --skill path is a contract: a path that is missing or loads
				// no valid skill fails the run before any model invocation instead of
				// silently degrading to whatever skills discovery finds.
				const skillPathErrors = await explicitSkillPathErrors(skillPaths);
				if (skillPathErrors.length > 0) {
					for (const message of skillPathErrors) {
						writeRunDiagnostic(`pancode run: --skill ${message}\n`);
					}
					return 2;
				}

				// Read after --cwd, so a relative path names a file in the run's directory, and before any model call.
				const answers = parsed.answersFile === undefined ? undefined : loadScriptedAnswers(parsed.answersFile);
				if (answers !== undefined && "error" in answers) {
					writeRunDiagnostic(`pancode run: ${answers.error}\n`);
					return 2;
				}

				// SPEC 6.8: the schema is read after --cwd and checked before any model call; a schema the host cannot
				// enforce is exit 2 schema_unsupported. The module loads only when the flag is given.
				let outputSchema: Record<string, unknown> | undefined;
				const structured =
					parsed.outputSchema === undefined ? undefined : await import("../session-control/chat-loop/messages.js");
				if (structured !== undefined && parsed.outputSchema !== undefined) {
					const loaded = await structured.loadOutputSchema(parsed.outputSchema);
					if (!loaded.ok) {
						const prefix =
							typeof parsed.outputSchema === "string"
								? structured.OUTPUT_SCHEMA_REFUSAL_PREFIX
								: `pancode run: task file ${parsed.outputSchema.label}: `;
						writeRunDiagnostic(`${prefix}${loaded.reason}\n`, loaded.slug);
						return 2;
					}
					outputSchema = loaded.schema;
					// result.enforcedBy is present for every run given the flag, whatever ends it (SPEC 6.6).
					noteStructuredV2({ enforcedBy: "host" });
				}

				const assembled = await assemblePrompt(parsed);
				if (typeof assembled === "number") return assembled;
				const presetError = parsed.preset === undefined ? null : unknownPresetError(parsed.preset);
				if (presetError !== null) {
					writeRunDiagnostic(`pancode run: ${presetError}\n`);
					return 2;
				}

				if (parsed.agentId === undefined) {
					// Reject unknown and unsupported interactive commands before boot;
					// neither has a headless handler that could honor the request.
					const preflight = await headlessSlashPreflight(assembled.prompt, {
						disableDiscovery: noSkills,
						explicitSkillPaths: skillPaths,
					});
					if (preflight !== null && "refusal" in preflight) {
						writeRunDiagnostic(`pancode run: ${preflight.refusal}\n`);
						return 2;
					}
					if (preflight !== null) {
						writeLocalAnswer(preflight.display, parsed.json === true);
						return 0;
					}
					// An explicit --connection override is a one-run connection; a missing id is an
					// operator config error, not an assistant response. Reject it before the
					// headless turn so the resolver diagnostic never streams to stdout as a
					// message_end/agent_end assistant turn.
					const borrowed = await borrowHeadlessRoute(parsed.connection, parsed.model, parsed.preset);
					const presetRouted = (settings: PancodeSettings): PancodeSettings =>
						applyRouteOverlay(settings, parsed.preset !== undefined ? { preset: parsed.preset } : undefined);
					if (typeof borrowed === "number") return borrowed;
					if (borrowed !== null) process.stderr.write(`pancode run: ${borrowed.notice}\n`);
					// --dry-run (CLI-L4): resolve and print, before any session, model call or --verify command.
					if (parsed.dryRun === true) {
						const { buildRunPlan, dryRunPricingRefusal, writeRunPlan } = await import("./run-plan.js");
						// The same layered stack the real run boots from, so a trusted project's chat route is the one previewed.
						const settings = borrowed?.settings ?? presetRouted(readStrictLayeredSettings(process.cwd()).settings);
						// CLI-P16: a run the require-priced preflight would refuse is refused here too, not previewed.
						const pricing = await dryRunPricingRefusal(parsed, settings);
						if (pricing !== undefined) {
							writeRunDiagnostic(pricing.message, pricing.slug);
							return 2;
						}
						const plan = buildRunPlan(parsed, settings, parsed.verifyTimeoutSeconds ?? DEFAULT_VERIFY_TIMEOUT_SECONDS);
						// SPEC 6.8: the enforcement the run would use, before any spend.
						const shown: typeof plan & { outputSchema?: { enforcedBy: "host" } } =
							outputSchema !== undefined ? { ...plan, outputSchema: { enforcedBy: "host" } } : plan;
						return writeRunPlan(parsed, shown);
					}
					// No route at all is a configuration refusal before any work: exit 2 under every output format.
					if (borrowed === null && parsed.connection === undefined) {
						let unconfigured = false;
						try {
							unconfigured =
								classifyDefaultConnection(presetRouted(readStrictLayeredSettings(process.cwd()).settings)).kind ===
								"no-connection";
						} catch {
							// Unreadable settings keep the boot path's own diagnostic.
						}
						if (unconfigured) {
							writeRunDiagnostic(
								"pancode run: not configured: no model connection is saved; run `pancode configure` or pass --connection <id>\n",
								"not_configured",
							);
							return 2;
						}
					}
					if (borrowed === null && parsed.connection !== undefined && explicitConnectionMissing(parsed.connection)) {
						writeRunDiagnostic(`pancode run: connection '${parsed.connection}' not found in settings.connections\n`);
						return 2;
					}
					// The boot path's graph loads here, after every pre-boot refusal above has had its say.
					const { runPancodeCommand } = await import("./pancode.js");
					takeOverStdout();
					try {
						const code = await runPancodeCommand({
							...(options.apiKey === undefined ? {} : { apiKey: options.apiKey }),
							...(options.noContextFiles ? { noContextFiles: true } : {}),
							...(noSkills ? { noSkills: true } : {}),
							...(options.noMcp ? { noMcp: true } : {}),
							...(skillPaths.length > 0 ? { skillPaths } : {}),
							...(borrowed !== null ? { startupSettings: borrowed.settings } : {}),
							headless: {
								// SPEC 6.8 step 1: the schema and one line ride the task text; no tool or system fragment varies.
								prompt:
									structured !== undefined && outputSchema !== undefined
										? `${assembled.prompt}\n\n${structured.outputSchemaInstruction(outputSchema)}`
										: assembled.prompt,
								...(outputSchema !== undefined ? { outputSchema } : {}),
								...(borrowed !== null && parsed.json ? { routeNotice: borrowed.notice } : {}),
								...(parsed.constraints ? { constraints: parsed.constraints } : {}),
								mode: parsed.json ? "json" : "text",
								...(noSkills ? { noSkills: true } : {}),
								...(skillPaths.length > 0 ? { skillPaths } : {}),
								...(assembled.images && assembled.images.length > 0 ? { images: assembled.images } : {}),
								...(assembled.workingContextPaths && assembled.workingContextPaths.length > 0
									? { workingContextPaths: assembled.workingContextPaths }
									: {}),
								...(parsed.connection !== undefined ? { connection: parsed.connection } : {}),
								...(parsed.model !== undefined ? { model: parsed.model } : {}),
								...(parsed.preset !== undefined ? { preset: parsed.preset } : {}),
								...(parsed.thinking !== undefined ? { thinking: parsed.thinking } : {}),
								...(parsed.autonomy !== undefined ? { autonomy: parsed.autonomy } : {}),
								...(parsed.systemOne !== undefined ? { systemOne: parsed.systemOne } : {}),
								...(parsed.sampling !== undefined ? { sampling: parsed.sampling } : {}),
								...(parsed.steerChannel !== undefined ? { steerChannel: parsed.steerChannel } : {}),
								...(parsed.failOnNoop ? { failOnNoop: true } : {}),
								...(parsed.failOnVerify === true ? { failOnVerify: true } : {}),
								...(parsed.onPermission === "fail" ? { onPermission: "fail" as const } : {}),
								...(parsed.maxCostUsd !== undefined ? { maxCostUsd: parsed.maxCostUsd } : {}),
								...(parsed.verify.length > 0
									? {
											verify: {
												checks: runVerifyChecks(parsed.verify),
												timeoutMs: (parsed.verifyTimeoutSeconds ?? DEFAULT_VERIFY_TIMEOUT_SECONDS) * 1000,
											},
										}
									: {}),
								...(deadline !== undefined ? { deadline } : {}),
								...(answers !== undefined ? { answers } : {}),
								...(parsed.sessionId !== undefined
									? {
											resumeSession: {
												kind: "id" as const,
												id: parsed.sessionId,
												...(parsed.forkSession ? { fork: true } : {}),
											},
										}
									: parsed.continueSession
										? { resumeSession: { kind: "latest" as const, ...(parsed.forkSession ? { fork: true } : {}) } }
										: {}),
								...(parsed.sessionName !== undefined ? { sessionName: parsed.sessionName } : {}),
							},
						});
						await flushRawStdout();
						return code;
					} finally {
						restoreStdout();
					}
				}

				if (parsed.json) takeOverStdout();
				try {
					// The worker is told the shape in its task text once its recipe's contract is known (runDispatch); its
					// request never carries the caller's schema (6.8).
					const task = reviewSubject !== undefined ? `${reviewSubject}\n\n${assembled.prompt}` : assembled.prompt;
					const code = await runDispatch(parsed as RunCliArgs & { agentId: string }, task, {
						...options,
						noSkills,
						skillPaths,
						...(structured !== undefined && outputSchema !== undefined
							? { outputSchema: { schema: outputSchema, finish: structured } }
							: {}),
					});
					if (parsed.json) await flushRawStdout();
					return code;
				} finally {
					if (parsed.json) restoreStdout();
				}
			} finally {
				deadline?.settle();
			}
		},
	);
}

/**
 * `--review <run>`: enter the run's kept task worktree, read-only, and return the subject to prepend to the task. An
 * `--agent` task naming a task branch this directory does not have checked out is refused naming `--review`. Both
 * refusals are exit 2 before boot. Undefined when there is no subject to prepend.
 */
async function enterReviewSubject(parsed: RunCliArgs, agentId: string): Promise<string | number | undefined> {
	let subject: string | undefined;
	if (parsed.review !== undefined) {
		const [{ resolveReviewSubject }, { parentsFor }] = await Promise.all([
			import("./run-review.js"),
			import("./fleet-land.js"),
		]);
		const parents = parentsFor(process.cwd());
		const resolved = resolveReviewSubject({
			root: process.cwd(),
			ref: parsed.review,
			agentId,
			...(parents !== undefined ? { allowedParents: parents } : {}),
		});
		if ("refusal" in resolved) {
			writeRunDiagnostic(`pancode run: ${resolved.refusal}\n`);
			return 2;
		}
		const unusable = enterRunCwd(resolved.worktree);
		if (unusable !== null) {
			writeRunDiagnostic(`pancode run: --review cannot enter the task worktree ${unusable}\n`);
			return 2;
		}
		parsed.readOnly = true;
		subject = resolved.task;
	}
	const text = parsed.messages.join(" ");
	if (text.includes("pancode/task/")) {
		const { taskBranchRefusal } = await import("./run-review.js");
		const refusal = taskBranchRefusal(text, process.cwd(), agentId);
		if (refusal !== null) {
			writeRunDiagnostic(`pancode run: ${refusal}\n`);
			return 2;
		}
	}
	return subject;
}

const DEFAULT_VERIFY_TIMEOUT_SECONDS = 300;

/** `--verify` commands as this run's checks: run-acceptance, then run-acceptance-2 and on. */
function runVerifyChecks(commands: ReadonlyArray<string>): Array<{ id: string; command: string }> {
	return commands.map((command, index) => ({
		id: index === 0 ? "run-acceptance" : `run-acceptance-${index + 1}`,
		command,
	}));
}

/**
 * Where a recipe's sealed result holds the object `--output-schema` asks for: the whole final text for a contract that
 * takes any text, a mutation report's `summary` (the contract's "requested explanation or deliverable"), else nowhere.
 */
function outputSchemaSlot(kind: string): "answer" | "summary" | null {
	if (kind === "text-report" || kind === "external-delegation") return "answer";
	return kind === "mutation-report" ? "summary" : null;
}

/** A sealed mutation report's `summary` string, or empty when the text is no report or holds none. */
function sealedReportSummary(text: string): string {
	const parsed = parseJsonObjectPayload(text);
	return parsed.ok && typeof parsed.value.summary === "string" ? parsed.value.summary : "";
}

async function runDispatch(
	parsed: RunCliArgs & { agentId: string },
	task: string,
	options: {
		apiKey?: string;
		noContextFiles?: boolean;
		noSkills?: boolean;
		noMcp?: boolean;
		skillPaths?: ReadonlyArray<string>;
		/** `--output-schema` (SPEC 6.8): validate the sealed final answer once; no repair, no schema on the request. */
		outputSchema?: {
			schema: Record<string, unknown>;
			finish: typeof import("../session-control/chat-loop/messages.js");
		};
	},
): Promise<number> {
	if (parsed.toolProfile !== undefined && !isToolProfileName(parsed.toolProfile)) {
		writeRunDiagnostic("pancode run: --tool-profile must be one of: minimal-local|science-local|full-agent\n");
		process.stderr.write(USAGE);
		return 2;
	}
	for (const [flag, value] of [
		["--slot", parsed.slot],
		["--agent-runtime", parsed.agentRuntime],
	] as const) {
		if (parsed.connection && value)
			process.stderr.write(
				`pancode run: --connection ${parsed.connection} takes precedence; ${flag} ${value} will be ignored\n`,
			);
	}

	// The dispatch graph loads after the usage checks above, in the order these were once static imports.
	const { readDispatchScopeNotice } = await import("../core/dispatch-scope-notice.js");
	const { setShutdownTextWrapper } = await import("../core/termination.js");
	const { wrapTextWithAnsi } = await import("../engine/text-wrap.js");
	setShutdownTextWrapper(wrapTextWithAnsi);
	const { createAgentsDomainModule } = await import("../domains/agents/module.js");
	const { loadSkills: loadSkillCatalog } = await import("../domains/hub/skills/loader.js");
	const { audienceRefusalStandIn } = await import("../domains/agents/spec.js");
	const { ConfigDomainModule } = await import("../domains/config/module.js");
	const { createContextDomainModule } = await import("../domains/context/module.js");
	const { agentRoleFactsResolver, withRunRole } = await import("../domains/dispatch/execution-role.js");
	const { createDispatchDomainModule } = await import("../domains/dispatch/module.js");
	const { renderFleetInventory } = await import("../domains/dispatch/fleet-inventory.js");
	const { configureRunEventJournal } = await import("../domains/dispatch/run-event-journal.js");
	const { WORKER_PROCESS_CLEANUP_BOUND_MS } = await import("../domains/dispatch/worker-spawn.js");
	const { createExtensionsDomainModule } = await import("../domains/extensions/module.js");
	const { InteropDomainModule } = await import("../domains/interop/module.js");
	const { PluginsDomainModule } = await import("../domains/plugins/module.js");
	const { readServedPlugins } = await import("../domains/plugins/index.js");
	const { ensurePancodeState } = await import("../domains/install/index.js");
	const { buildDispatchMemorySection, memoryRecordCount } = await import("../domains/memory/index.js");
	const { createPromptsDomainModule } = await import("../domains/prompts/module.js");
	const { resolveEffectivePricing } = await import("../domains/providers/catalog.js");
	const { ProvidersDomainModule } = await import("../domains/providers/module.js");
	const { HubDomainModule } = await import("../domains/hub/module.js");
	const { SafetyDomainModule } = await import("../domains/safety/module.js");
	const { SchedulingDomainModule } = await import("../domains/scheduling/module.js");
	const { SessionDomainModule } = await import("../domains/session/module.js");
	const { createTelemetryDomainModule } = await import("../domains/telemetry/module.js");
	const { retentionPruners } = await import("../entry/retention-pruners.js");
	const { assistantTextFromEvent } = await import("../tools/dispatch-event-text.js");
	const { createJsonCredentialScrub, projectDispatchJsonEvent } = await import("./modes/json-stream.js");
	const { agentRunCompletion, dispatchAnswerText, formatDispatchHumanOutput, verifierVerdict } = await import(
		"./run-output.js"
	);
	const { createCliWorkerHooks } = await import("./worker-extension-hooks.js");

	ensurePancodeState();
	let effectiveSettings: Readonly<PancodeSettings> | undefined;
	const workerHooks = createCliWorkerHooks("run");
	const loaded = await loadDomains([
		ConfigDomainModule,
		createExtensionsDomainModule({ servedPlugins: readServedPlugins }),
		PluginsDomainModule,
		InteropDomainModule,
		HubDomainModule,
		createContextDomainModule({
			memoryCount: memoryRecordCount,
			noContextFiles: options.noContextFiles === true,
			startupHintHost: {
				initCommand: "pancode context init",
				suggest: !parsed.json && process.stderr.isTTY === true,
				sink: (hint) => process.stderr.write(`pancode: ${hint.text}\n`),
			},
		}),
		ProvidersDomainModule,
		SafetyDomainModule,
		createPromptsDomainModule({ fleetInventory: renderFleetInventory, noContextFiles: options.noContextFiles === true }),
		createAgentsDomainModule({ loadSkills: loadSkillCatalog }),
		workerHooks.middlewareModule,
		SessionDomainModule,
		// Telemetry subscribes to the dispatch terminal events so a headless
		// run auto-builds its forensic evidence bundle and sidecar index, the same
		// as an interactive session. It depends only on providers + session, both
		// loaded above.
		createTelemetryDomainModule({ retention: retentionPruners }),
		SchedulingDomainModule,
		createDispatchDomainModule({
			getSettings: () => effectiveSettings,
			// This path iterates `handle.events` itself and builds no dispatch
			// event registry, so the domain is the only thing that can write the
			// run's durable transcript.
			journalRunEvents: true,
			workerSteering: parsed.steerChannel !== undefined,
			workerHooks: workerHooks.workerHooks,
			...(options.noMcp ? { noMcp: true } : {}),
		}),
	]);
	// The process journal records the status this command returns, which no shutdown coordinator sets here (#434).
	const stopDomains = async (code: number): Promise<number> => {
		loaded.getContract("telemetry")?.setExitStatus?.(code);
		await loaded.stop();
		return code;
	};
	const config = loaded.getContract("config");
	const baseSettings = config?.get() ?? readSettings();
	// Install `fleet.history.journal` the same way the interactive composition root
	// does. The journal never reads settings.yaml itself: it sits on the
	// dispatch event path, where a settings read would be both a cost and a
	// throw site.
	configureRunEventJournal(baseSettings.fleet.history.journal);
	effectiveSettings = applyRouteOverlay(
		baseSettings,
		parsed.preset !== undefined ? { preset: parsed.preset } : undefined,
	);
	keepConnectionOrigins(baseSettings.connections, effectiveSettings.connections);
	// D1: headless takes yolo only from --autonomy on the command line, and the
	// parser rejects --autonomy with --agent, so this path never takes it. Pin
	// the clone to default so a settings-file yolo cannot reach it either.
	effectiveSettings.safety.autonomy = "default";
	const dispatch = loaded.getContract("dispatch");
	if (!dispatch) {
		writeRunDiagnostic("dispatch domain unavailable\n");
		return await stopDomains(1);
	}

	if (options.apiKey) {
		const providers = loaded.getContract("providers");
		if (!providers) {
			writeRunDiagnostic("pancode run: --api-key supplied but providers domain unavailable\n");
			return await stopDomains(1);
		}
		const settings = effectiveSettings;
		const slotConnectionId = agentRoute(settings, parsed.agentId, parsed.slot).route?.connection;
		const runtimeByConnection = new Map(settings.connections.map(({ id, runtime }) => [id, runtime] as const));
		const runtimeConnectionId = parsed.agentRuntime
			? [settings.fleet?.default, ...WORKER_SLOTS.map((slot) => presetRoute(settings, slot))].find(
					(profile) => profile?.connection && runtimeByConnection.get(profile.connection) === parsed.agentRuntime,
				)?.connection
			: undefined;
		const connectionId =
			parsed.connection ??
			slotConnectionId ??
			runtimeConnectionId ??
			settings.fleet?.default?.connection ??
			settings.chat?.connection;
		if (!connectionId) {
			writeRunDiagnostic("pancode run: --api-key supplied but no connection resolved; pass --connection <id>\n");
			return await stopDomains(2);
		}
		const connection = providers.getConnection(connectionId);
		if (!connection) {
			writeRunDiagnostic(`pancode run: --api-key supplied but connection '${connectionId}' not found\n`);
			return await stopDomains(2);
		}
		// Dispatch refuses this connection the same way, with exit 1, when no key is supplied.
		const runtime = providers.getRuntime(connection.runtime);
		if (!runtime) {
			const reason = runtimeNotRegistered(connection.runtime);
			writeRunDiagnostic(`pancode run: cannot use connection '${connection.id}': ${reason}\n`);
			return await stopDomains(1);
		}
		providers.auth.setRuntimeOverrideForConnection(connection, runtime, options.apiKey);
	}

	const noSkills = options.noSkills === true || parsed.noSkills === true;
	const skillPaths = Array.from(new Set([...(options.skillPaths ?? []), ...parsed.skillPaths]));

	const runAgents = loaded.getContract("agents");
	// --output-schema on --agent (CLI audit 16): the recipe's sealed result contract wins. The worker runtime seals that
	// report as the run's final output and quality, verification and landing read it, so a schema riding the task text
	// cannot replace it. The caller's object is checked where the contract carries a deliverable, and a recipe whose
	// report has no such slot is refused here, before any model call.
	const schemaCheck = options.outputSchema;
	const recipeKind = schemaCheck === undefined ? undefined : runAgents?.getSpec(parsed.agentId)?.resultContract.kind;
	const schemaSlot = recipeKind === undefined ? "answer" : outputSchemaSlot(recipeKind);
	if (schemaCheck !== undefined && schemaSlot === null) {
		writeRunDiagnostic(
			`${schemaCheck.finish.OUTPUT_SCHEMA_REFUSAL_PREFIX}agent '${parsed.agentId}' seals its own ${recipeKind} result, which has no field for another schema's object; drop --output-schema and read the sealed report, or use a recipe whose result is free text or a mutation-report\n`,
			"schema_unsupported",
		);
		return stopDomains(2);
	}
	const workerTask =
		schemaCheck === undefined
			? task
			: `${task}\n\n${
					schemaSlot === "summary"
						? schemaCheck.finish.outputSchemaSummaryInstruction(schemaCheck.schema)
						: schemaCheck.finish.outputSchemaInstruction(schemaCheck.schema)
				}`;
	// `--agent acp:<id>` names the external peer outright, as `/run acp:<id>` does.
	const forcedPeer = forcedAcpAgentId(parsed.agentId);
	const dispatchReq: DispatchRequest = withRunRole(
		{
			agentId: forcedPeer ?? parsed.agentId,
			...(forcedPeer !== null ? { delegationAgentId: forcedPeer } : {}),
			task: workerTask,
			requestOrigin: "user",
			...(parsed.readOnly ? { readOnly: true } : {}),
		},
		runAgents ? agentRoleFactsResolver((id: string) => runAgents.getSpec(id)) : undefined,
	);
	if (parsed.record === true) dispatchReq.record = true;
	if (parsed.slot) dispatchReq.slot = parsed.slot;
	if (parsed.agentRuntime) dispatchReq.workerRuntime = parsed.agentRuntime;
	if (parsed.connection) dispatchReq.connection = parsed.connection;
	if (parsed.model) dispatchReq.model = parsed.model;
	if (parsed.thinking) dispatchReq.thinkingLevel = parsed.thinking;
	if (parsed.continueRunId !== undefined) dispatchReq.continueRunId = parsed.continueRunId;
	if (parsed.toolProfile) dispatchReq.toolProfile = parsed.toolProfile;
	if (parsed.required.length > 0) dispatchReq.requiredCapabilities = parsed.required;
	if (noSkills) dispatchReq.noSkills = true;
	if (skillPaths.length > 0) dispatchReq.skillPaths = skillPaths;
	// As `/run --worktree`: an isolated task worktree, kept for review rather than merged.
	if (parsed.worktree) Object.assign(dispatchReq, { worktree: true as const, apply: "preserve" as const });
	// The one worker run's spend bound, checked at route admission against the route's conservative estimate.
	if (parsed.maxCostUsd !== undefined)
		dispatchReq.routingIntent = { ...defaultRoutingIntent(dispatchReq), maxCostUsd: parsed.maxCostUsd };
	try {
		const settings = effectiveSettings;
		if (settings.integrations.hub?.trustProjectImports) {
			dispatchReq.trustProjectCompatRoots = true;
		}
	} catch {
		// Ignore configuration read errors
	}

	let memorySection = "";
	try {
		memorySection = buildDispatchMemorySection({
			dataDir: pancodeDataDir(),
			cwd: process.cwd(),
			settings: effectiveSettings,
			route: {
				agentId: parsed.agentId,
				...(parsed.connection !== undefined ? { connection: parsed.connection } : {}),
				...(parsed.slot !== undefined ? { slot: parsed.slot } : {}),
				...(parsed.agentRuntime !== undefined ? { workerRuntime: parsed.agentRuntime } : {}),
			},
		});
	} catch (err) {
		process.stderr.write(
			`pancode run: memory load failed: ${err instanceof Error ? err.message : String(err)}; continuing without memory\n`,
		);
	}
	if (memorySection.length > 0) dispatchReq.memorySection = memorySection;

	// --require-priced (SPEC 6.9): refuse before the worker starts. Dispatch lists a cold
	// Copilot cache itself, as it does for every worker route.
	const runProviders = loaded.getContract("providers");
	if (runProviders) {
		try {
			const preview = dispatch.preview?.(dispatchReq);
			// The one previewed route; admission rechecks the route it resolves.
			const connection = preview !== undefined ? runProviders.getConnection(preview.connectionId) : null;
			const runtime = connection ? runProviders.getRuntime(connection.runtime) : null;
			const refusal =
				preview !== undefined && connection && runtime
					? requirePricedRefusal(
							resolveEffectivePricing(connection, runtime, preview.wireModelId).pricedBy,
							`${preview.connectionId}/${preview.wireModelId}`,
						)
					: undefined;
			if (refusal !== undefined) {
				// SPEC 6.9: declaring the route's pricing is the fix.
				writeRunDiagnostic(`pancode run: ${refusal}\n`, "not_configured");
				return stopDomains(2);
			}
		} catch {
			// Admission reports the refusal itself when the run starts.
		}
	}

	// Narrower than the writer's parameter so a frame built here is checked
	// against the agent-mode stream, not the main-agent one.
	const writeAgentFrame = (frame: RunJsonAgentFrame): void => writeFrame(frame);
	// The header is the stream's first line. A scope notice can fire during
	// admission, before the run id exists, so the header goes out with whichever
	// comes first and carries the run id only when it is known.
	let jsonHeaderWritten = false;
	const writeJsonHeader = (runId?: string): void => {
		if (!parsed.json || jsonHeaderWritten) return;
		jsonHeaderWritten = true;
		writeAgentFrame({
			type: "session",
			schemaVersion: RUN_JSON_SCHEMA_VERSION,
			mode: "agent",
			agentId: dispatchReq.agentId,
			timestamp: new Date().toISOString(),
			cwd: process.cwd(),
			pancodeVersion: readPancodeVersion(),
			...(runId !== undefined ? { runId } : {}),
		});
	};

	let cleanupSteer: (() => void) | undefined;
	// A dispatch's scope entry can change what the worker may touch without saying
	// so in the request, so the headless run reports it where an operator would see
	// it: stderr in text mode, a `dispatch_scope_notice` line in the JSON stream.
	const unsubscribeScopeNotices = telemetryHub().subscribe("run.scope_notice_raised", (payload) => {
		const notice = readDispatchScopeNotice(payload);
		if (notice === null) return;
		if (parsed.json) {
			writeJsonHeader();
			writeAgentFrame({ type: "dispatch_scope_notice", ...notice });
		} else process.stderr.write(`pancode run: ${notice.message}\n`);
	});
	try {
		// Started after every early exit, so a refused run never starts a runtime it
		// would have to stop, and refused like fleet run when a blocking hook cannot run.
		const hookRefusal = await workerHooks.start(loaded);
		if (hookRefusal !== null) {
			unsubscribeScopeNotices();
			await workerHooks.dispose();
			writeRunDiagnostic(`pancode run: ${hookRefusal}\n`);
			return await stopDomains(1);
		}
		const handle = await dispatch.dispatch(dispatchReq);
		startRunOutput();
		writeJsonHeader(handle.runId);
		if (parsed.steerChannel) {
			cleanupSteer = setupSteerChannel(parsed.steerChannel, (line) => {
				try {
					dispatch.steer(handle.runId, line);
				} catch {
					// Ignore delivery errors (e.g., run already finished)
				}
			});
		}
		// Every terminating signal aborts the worker and lets the run settle, so the result frame is always written;
		// the process then exits 128 plus the signal number, as a main-agent run does.
		let signalExit: number | null = null;
		const onSignal = (signal: NodeJS.Signals): void => {
			signalExit ??= signal === "SIGHUP" ? 129 : signal === "SIGINT" ? 130 : 143;
			dispatch.abort(handle.runId);
		};
		process.on("SIGINT", onSignal);
		process.on("SIGTERM", onSignal);
		process.on("SIGHUP", onSignal);
		// Any coordinated shutdown (--timeout expiry, EPIPE on stdout) aborts the
		// worker and lets it settle so the run is recorded as "canceled" before exit.
		// The budget covers the worker's own abort bound.
		getTerminationCoordinator().onDrain(
			async () => {
				try {
					dispatch.abort(handle.runId);
				} catch {
					// The run already finished.
				}
				await handle.finalPromise.catch(() => undefined);
			},
			{ timeoutMs: WORKER_PROCESS_CLEANUP_BOUND_MS + 1000 },
		);

		// Human output is the worker's final answer, settled limits, and result line. Native
		// workers carry the answer in the last assistant message_end event;
		// acp-delegation runs stream it as text_delta increments instead, so the
		// accumulated deltas serve as the fallback. Raw event names are noise for
		// a human reader and stay --json-only.
		let accumulatedText = "";
		let lastAssistantText = "";
		const credentials = createJsonCredentialScrub();
		for await (const event of handle.events) {
			if (parsed.json) {
				for (const frame of credentials.scrub(projectDispatchJsonEvent(event))) writeAgentFrame(frame);
				continue;
			}
			const e = event as { type?: string; text?: string };
			// A failover hop supersedes the previous attempt: its text is not the
			// assignment's answer, and the terminal result describes the last one.
			if (e.type === "attempt_start") {
				accumulatedText = "";
				lastAssistantText = "";
				continue;
			}
			if (e.type === "text_delta" && typeof e.text === "string") {
				accumulatedText += e.text;
			}
			const assistantText = assistantTextFromEvent(event);
			if (assistantText.length > 0) lastAssistantText = assistantText;
		}

		const receipt = await handle.finalPromise;
		unsubscribeScopeNotices();
		if (cleanupSteer) {
			cleanupSteer();
			cleanupSteer = undefined;
		}
		const recording = parsed.record === true ? dispatch.getRun(receipt.runId)?.recording : undefined;
		// A failed run says why its assignment ran no further attempt; settlement lands with the durable writes (row 371).
		if (receipt.exitCode !== 0) await dispatch.assignments?.flushWrites?.();
		// Loaded here, after boot: assignment.ts reaches execution-role.ts and its recipe rules, which a top-level import
		// pulled into the pre-boot closure (1,745,013 > 1,300,000 bytes, instant-shell-import-graph).
		const { assignmentNotRetried } = await import("../domains/dispatch/assignment.js");
		const notRetried = assignmentNotRetried(dispatch.assignments?.get(receipt.runId), receipt);
		// SPEC 6.8 (review H02): the host validates the sealed receipt's final answer once. A worker that already failed
		// keeps its own cause; a mismatch is exit 1 schema_mismatch and the receipt stays the one attempt.
		const sealedText = receipt.output?.state === "final" ? receipt.output.text : "";
		const structuredVerdict =
			schemaCheck === undefined || receipt.exitCode !== 0
				? null
				: await schemaCheck.finish.validateStructuredAnswer(
						schemaCheck.schema,
						redactUrlCredentials(schemaSlot === "summary" ? sealedReportSummary(sealedText) : sealedText),
					);
		const schemaMismatch = structuredVerdict !== null && !structuredVerdict.ok;
		if (schemaCheck !== undefined) {
			noteStructuredV2({
				enforcedBy: "host",
				...(structuredVerdict?.ok === true ? { structured: structuredVerdict.value, json: structuredVerdict.json } : {}),
				...(structuredVerdict !== null && !structuredVerdict.ok ? { errors: structuredVerdict.errors } : {}),
			});
		}
		const answer = lastAssistantText.length > 0 ? lastAssistantText : accumulatedText.trim();
		if (parsed.json) {
			noteAgentRunCompletion(agentRunCompletion(receipt));
			noteAgentAnswer(dispatchAnswerText(answer, receipt));
			for (const frame of credentials.finish<RunJsonAgentFrame>(receipt.exitCode === 0)) writeAgentFrame(frame);
			const verifier = verifierVerdict(receipt);
			for (const frame of credentials.scrub<RunJsonAgentFrame>({
				type: "result",
				result: receipt,
				...(verifier !== null ? { verdict: verifier.verdict, failedChecks: verifier.failedChecks } : {}),
				...(notRetried !== null ? { notRetried: redactUrlCredentials(notRetried) } : {}),
				...(recording !== undefined ? { recording } : {}),
			}))
				writeAgentFrame(frame);
		} else {
			// CLI-P22: `-o` holds the validated JSON or the worker's redacted answer, as it does under v2.
			noteTextAnswer(structuredVerdict?.ok === true ? structuredVerdict.json : redactUrlCredentials(answer));
			if (structuredVerdict?.ok === true) process.stdout.write(`${structuredVerdict.json}\n`);
			else if (schemaCheck !== undefined && structuredVerdict !== null && !structuredVerdict.ok)
				process.stderr.write(`${schemaCheck.finish.schemaMismatchMessage(structuredVerdict.errors)}\n`);
			else process.stdout.write(formatDispatchHumanOutput(answer, receipt, notRetried));
			if (recording) process.stderr.write(`Recording manifest (relative to PanCode state): ${recording.manifestPath}\n`);
		}

		process.off("SIGINT", onSignal);
		process.off("SIGTERM", onSignal);
		process.off("SIGHUP", onSignal);

		await dispatch.drain();
		// The envelope's route and usage, as `telemetry cost --run` reads them: the run's own calls from its journal.
		if (parsed.json) {
			const [{ settledRunUsage }, { pancodeStateDir }] = await Promise.all([
				import("./modes/headless-dispatched-runs.js"),
				import("../core/xdg.js"),
			]);
			const usage = settledRunUsage([receipt.runId], pancodeStateDir()).get(receipt.runId);
			noteMainRunV2({
				route: { connection: receipt.connectionId, model: receipt.wireModelId },
				...(usage !== undefined ? { usage: { main: usage } } : {}),
			});
		}
		await workerHooks.drain();
		await workerHooks.dispose();
		return await stopDomains(signalExit ?? (schemaMismatch ? 1 : await mapExitCode(receipt)));
	} catch (err) {
		unsubscribeScopeNotices();
		if (cleanupSteer) {
			cleanupSteer();
		}
		// A disposed host declares no hooks, so a retry admitted after dispose would run unhooked; drain first.
		await dispatch.drain();
		await workerHooks.drain();
		await workerHooks.dispose();
		const msg = err instanceof Error ? err.message : String(err);
		writeRunDiagnostic(`pancode run failed: ${msg}\n`);
		const failedSpec = runAgents?.getSpec(parsed.agentId);
		// Name the stand-in only when dispatch's admission check named it for this route.
		const standIn = failedSpec?.audience === "shadow" ? audienceRefusalStandIn(msg) : null;
		if (standIn !== null) {
			process.stderr.write(`pancode run: instead run: ${shadowStandInCommand(parsed, standIn)}\n`);
		}
		const refused =
			// Asking for an agent reserved for internal orchestration is an admission
			// refusal like any other, and no model was called. Matched against the
			// refusal the spec's own audience produces, not against failure text at large.
			await isAdmissionRefusal(msg, failedSpec);
		const exitCode = err instanceof SessionCostCeilingError ? SESSION_COST_CEILING_EXIT_CODE : refused ? 2 : 1;
		const refusedFrame = admissionRefusedFrame(parsed, msg, refused, exitCode);
		if (refusedFrame !== null) {
			writeJsonHeader();
			writeAgentFrame(refusedFrame);
		}
		return await stopDomains(exitCode);
	}
}

/** Whether a dispatch failure is an admission refusal: no worker started and no model was called. */
async function isAdmissionRefusal(
	msg: string,
	failedSpec: Parameters<typeof isUserOriginAudienceRefusal>[0] | null | undefined,
): Promise<boolean> {
	const spec = await import("../domains/agents/spec.js");
	return (
		(failedSpec ? spec.isUserOriginAudienceRefusal(failedSpec, msg) : false) ||
		/connection '.+' not found/.test(msg) ||
		msg.includes("unknown agent recipe") ||
		msg.includes("admission") ||
		msg.includes("capability") ||
		msg.includes("budget")
	);
}

/** The structured frame a `run --agent --json` stream carries for a refused admission; null otherwise. */
export function admissionRefusedFrame(
	parsed: Pick<RunCliArgs, "json" | "agentId">,
	message: string,
	refused: boolean,
	exitCode: number,
): RunJsonAdmissionRefusedFrame | null {
	if (!parsed.json || !refused) return null;
	return {
		type: "admission_refused",
		agentId: parsed.agentId ?? "",
		message: redactUrlCredentials(message),
		exitCode,
	};
}

/** The refused shadow run as the user-facing command that covers it, keeping the route flags (DF-3). */
function shadowStandInCommand(parsed: RunCliArgs, standIn: string): string {
	const quote = (value: string): string => (/^[\w./@:=+-]+$/u.test(value) ? value : JSON.stringify(value));
	const parts = ["pancode run", "--agent", standIn, "--read-only"];
	if (parsed.cwd !== undefined) parts.push("--cwd", quote(parsed.cwd));
	if (parsed.review !== undefined) parts.push("--review", quote(parsed.review));
	if (parsed.connection !== undefined) parts.push("--connection", quote(parsed.connection));
	if (parsed.model !== undefined) parts.push("--model", quote(parsed.model));
	if (parsed.thinking !== undefined) parts.push("--thinking", parsed.thinking);
	parts.push('"<task>"');
	return parts.join(" ");
}

/**
 * A dispatched run's exit status. Exit codes the result passes to the shell unchanged are 0, 2, the worker's
 * permission-required code and the session cost ceiling; every other failure is 1. Async because the worker contract
 * loads only once a dispatched run has settled.
 */
export async function mapExitCode(r: RunResult): Promise<number> {
	const { WORKER_EXIT_PERMISSION_REQUIRED } = await import("../lib/worker-wire/spec-contract.js");
	const { compromisedSuccess } = await import("../domains/dispatch/gate-verdict.js");
	// The run's assurance is the one value read here (fleet design 4.8): a compromised result (a verifier's failed
	// verdict, a check the run saw fail after its last edit, a validation claimed and never run) makes
	// `run --agent ... && deploy` stop, though its run succeeded. A baseline red from before any edit seals no failure.
	if (compromisedSuccess(r) !== null) return 1;
	const passThrough = new Set([0, 2, WORKER_EXIT_PERMISSION_REQUIRED, SESSION_COST_CEILING_EXIT_CODE]);
	return passThrough.has(r.exitCode) ? r.exitCode : 1;
}
