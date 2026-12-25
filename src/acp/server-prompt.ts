// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
/** The ACP server's session/prompt method: admits a client turn, runs it through the chat loop, and settles its end. */

import { setImmediate } from "node:timers/promises";
import { missingRuntimeComponent } from "../domains/install/components.js";
import type { TelemetryView } from "../domains/telemetry/contract.js";
import { RATE_MIN_WINDOW_MS } from "../session-control/assistant-generation-timing.js";
import type { AttachScreenPorts } from "../session-control/attach-host.js";
import { tokenizeLoopLine } from "../session-control/loop-command.js";
import type { AcpCommandTurnRunner } from "./commands.js";
import { AcpRequestError, acpErrorMessage, acpTurnFailedMessage, sessionNotActive } from "./errors.js";
import { compactUsage, sessionUsageTotals, turnUsageMeta } from "./live-telemetry.js";
import { safeStoredString } from "./server-bounds.js";
import { assertCeilingEnforceable } from "./server-guards.js";
import { routingSnapshot } from "./server-open.js";
import type { AcpPromptExpansion } from "./server-options.js";
import {
	attachedNote,
	ceilingMeta,
	promptImages,
	promptResources,
	promptText,
	requestCeiling,
	validatePromptBlocks,
	withResources,
} from "./server-prompt-input.js";
import type { AcpServerScope } from "./server-scope.js";
import type { ActivePrompt } from "./server-tool-updates.js";
import {
	acpTurnEnding,
	createActivePromptState,
	ORCHESTRATOR_UPDATE_META,
	reportConsentAsk,
	selfSentMeta,
	sendTextChunks,
	settleOpenToolCalls,
} from "./server-tool-updates.js";
import { handlerErrorFrame } from "./transport.js";
import type { AcpErrorDetail, AcpPromptResponse, AcpSelfTurn } from "./types.js";
import { ACP_MAX_CHUNK_BYTES, ACP_NOTICE_META_KEY, ACP_TURN_META_KEY, ACP_USAGE_META_KEY } from "./types.js";

/** PromptResponse is `{ stopReason, _meta? }`; usage is not an ACP v1 field. */
function promptResponse(
	stopReason: string,
	active: ActivePrompt,
	session: TelemetryView | null,
	fullUsage: boolean,
	ceiling?: Record<string, unknown>,
): AcpPromptResponse {
	// The settled block is the final usage_update's snapshot; only a prompt that never settled reads live.
	const usage = active.settledUsage ?? {
		...turnUsageMeta(session, active.turn),
		...(session ? { session: sessionUsageTotals(session) } : {}),
	};
	// A rate over less than RATE_MIN_WINDOW_MS of generation measured the delivery, not the model, so it is left out.
	const outputTokensPerSecond =
		active.generationMs !== undefined && active.generationMs >= RATE_MIN_WINDOW_MS && active.timedOutputTokens
			? active.timedOutputTokens / (active.generationMs / 1000)
			: undefined;
	const resolved = acpTurnEnding({
		stopReason,
		...(active.model ? { model: active.model } : {}),
		...(active.connection ? { connection: active.connection } : {}),
		...(active.ttftMs !== undefined ? { ttftMs: active.ttftMs } : {}),
		...(outputTokensPerSecond !== undefined ? { outputTokensPerSecond } : {}),
		...(active.noAnswer !== undefined ? { noAnswer: active.noAnswer } : {}),
	});
	return {
		stopReason: resolved.stopReason ?? stopReason,
		_meta: {
			...ceiling,
			[ACP_USAGE_META_KEY]: fullUsage ? usage : compactUsage(usage),
			[ACP_TURN_META_KEY]: resolved.turnMeta ?? {},
		},
	};
}

/**
 * Structured pre-model failure fields for ACP `error.data`, derived solely from
 * typed host refusal/failure records (never from model-written or provider prose).
 */
function preModelFailureData(active: ActivePrompt): Pick<AcpErrorDetail, "reason" | "stage" | "errorClass"> | null {
	if (active.modelRouteRefusal !== undefined) {
		return { reason: active.modelRouteRefusal.code };
	}
	const failure = active.failure;
	if (failure === undefined || failure.invoked !== false) return null;
	const errorClass = /^[A-Za-z0-9_.:-]{1,64}$/u.test(failure.errorClass) ? failure.errorClass : "";
	return {
		stage: failure.stage,
		...(errorClass.length > 0 ? { errorClass } : {}),
	};
}

/** A turn a person started without a `session/prompt`. */
interface UnaskedTurn {
	submit: () => Promise<void>;
	/** Shows the turn to the client; absent for one that shows no such turns. */
	bracket?: NonNullable<ActivePrompt["scheduled"]>;
}

function promptRunner(scope: AcpServerScope) {
	const { options } = scope;
	return async (params: unknown, unasked?: UnaskedTurn): Promise<AcpPromptResponse> => {
		scope.guards.requireInitialized();
		const session = scope.guards.getSession(params);
		if (scope.closingSessions.has(session.id)) throw sessionNotActive(session.id, "session is closing");
		if (scope.openingSession !== null)
			throw new AcpRequestError(-32602, "session is still opening", { code: "session_open" });
		// Whoever started an unasked turn was allowed to: the attach host checks its own grant, a command had one.
		const capturedGrant = unasked ? null : scope.guards.requireInputGrant(params, "message");
		const promptCeiling = requestCeiling(params, "ACP prompt ceiling");
		assertCeilingEnforceable(options, promptCeiling);
		if (scope.contextCommandInFlight !== null || session.activePrompt || options.chat.isStreaming()) {
			// A job holds the session before its turn's first frame. Its client hears of the job first, so it can tell a
			// message that waits for the job from one that failed.
			session.activePrompt?.scheduled?.open();
			throw new AcpRequestError(-32602, "this session already has an active prompt", { code: "prompt_active" });
		}
		// The line rebuilds the chat's context when it settles, which aborts a
		// run in flight, so a turn waits for it exactly as it waits for a turn.
		if (scope.contextCommandInFlight !== null || scope.activeShell !== null) {
			throw new AcpRequestError(-32602, "a shell line is running; wait for it or cancel it first", {
				code: "shell_active",
			});
		}
		validatePromptBlocks(params);
		const text = promptText(params);
		const plainText = promptText(params, false);
		const resources = promptResources(params);
		if (text.length === 0 && resources.names.length === 0)
			throw new AcpRequestError(-32602, "prompt text is required", { code: "invalid_params" });
		const images = promptImages(params);
		// A line that names an admitted command is invoked below; anything else
		// that looks like one is screened before it can reach the model.
		const commandMatch = /^\/([a-z][a-z0-9_-]*)(?:\s+([\s\S]*))?$/u.exec(text.trim());
		const typed = commandMatch?.[1];
		// Before the resume below: a job line for any other session must not move this process's current session first.
		if (typed === "loop" && session.id !== scope.boundSessionId) {
			throw sessionNotActive(session.id, "session is not the bound session");
		}
		const command =
			typed !== undefined && scope.commands.availableCommands().some((entry) => entry.name === typed) ? typed : undefined;
		if (command !== undefined && (resources.names.length > 0 || images.length > 0 || plainText !== text)) {
			throw new AcpRequestError(
				-32602,
				`/${command} is an operator command and does not accept attached resources or images. Start the line with \\/ to send it as text.`,
				{ code: "invalid_params" },
			);
		}
		const screened =
			unasked || text.length === 0 || command !== undefined ? undefined : options.commands?.screenPrompt?.(text);
		if (screened?.kind === "refuse") throw new AcpRequestError(-32602, screened.message, { code: screened.code });
		const sentText = screened?.kind === "send" ? screened.text : text;
		if (images.length > 0 && options.expandPrompt === undefined)
			throw new AcpRequestError(-32602, "this agent does not accept image blocks", { code: "invalid_params" });
		// Check the same credential authority as the runtime, without resolving or
		// echoing a secret. Desktop services do not inherit a terminal's API keys.
		const connectionId = routingSnapshot(options).connection;
		const connection = connectionId ? options.providers?.getConnection(connectionId) : undefined;
		const runtime = connection ? options.providers?.getRuntime(connection.runtime) : undefined;
		if (
			connection &&
			runtime &&
			options.providers &&
			!options.providers.auth.statusForConnection(connection, runtime).available
		) {
			throw new AcpRequestError(-32000, "credentials for the selected connection are unavailable", {
				code: "prompt_not_admitted",
				reason: "authentication-required",
			});
		}
		if (options.session?.current()?.id !== session.id && options.session) options.session.resume(session.id);
		// A reviewed document describes the conversation as it stood; a new request moves it.
		scope.pendingHandoff = null;
		scope.promptSerial++;
		const active = createActivePromptState({ enabled: scope.handshake.toolProgressEnabled, now: scope.now });
		if (unasked?.bracket) active.scheduled = unasked.bracket;
		session.activePrompt = active;
		scope.activePromptState = active;
		scope.activeSessionId = session.id;
		// Transport close waits on this so the session store never stops while the
		// chat loop is still persisting an aborted turn.
		let settle: () => void = () => {};
		scope.promptSettled = new Promise<void>((resolveSettled) => {
			settle = resolveSettled;
		});
		options.onActiveSessionAutonomyChange?.(session.autonomy);
		// Prompt admission also bounds command-injected turns and resubmits,
		// while the session schema ceiling stays fixed (#423).
		const ceilingEcho =
			options.chat.setToolCeiling !== undefined
				? ceilingMeta(scope.guards.applyCeilings([session.ceiling, promptCeiling], "prompt"))
				: undefined;
		const respond = (stopReason: string): AcpPromptResponse =>
			promptResponse(stopReason, active, scope.guards.liveSessionView(), scope.handshake.fullUsageEnabled, ceilingEcho);
		scope.telemetry.turnStarted(active.turn);
		const unsubscribe = scope.machine.attachTurnObserver(session.id, active);
		try {
			// Startup notices are operator advice about the project, not the
			// answer, so they cross as session_info_update metadata the way the
			// memory and eggs state does: a client that ignores `_meta` shows a
			// reply carrying only the model's text. They wait for the first prompt
			// so the client has bound the session id, and they do not count toward
			// admission: a refused prompt must still fail as prompt_not_admitted.
			if (scope.startupHintsSessionId !== session.id) {
				scope.startupHintsSessionId = session.id;
				for (const hint of options.startupHints?.() ?? []) {
					options.transport.notify("session/update", {
						sessionId: session.id,
						update: {
							sessionUpdate: "session_info_update",
							_meta: {
								[ACP_NOTICE_META_KEY]: { level: hint.level, text: safeStoredString(hint.text, ACP_MAX_CHUNK_BYTES) },
							},
						},
					});
				}
			}
			scope.events.runtimeNotices.flush(session.id);
			if (unasked) {
				// Keep the sender's literal text, attribution and admission callback inside ACP's prompt lifetime (#72).
				await unasked.submit();
			} else if (screened?.kind === "reference") {
				// A display-only template is for the operator: no turn, no session entry, no tokens.
				sendTextChunks(options.transport, session.id, active, "agent_message_chunk", screened.lines.join("\n"));
				active.sawTurnEnd = true;
			} else if (screened?.kind === "extension") {
				// The extension's runtime answers, as in the terminal: no turn, no tokens (WTF-P F04).
				const abort = new AbortController();
				active.expansionAbort = abort;
				if (active.cancelled) abort.abort();
				try {
					const answer = await screened.run(abort.signal);
					if (!active.cancelled)
						sendTextChunks(
							options.transport,
							session.id,
							active,
							"agent_message_chunk",
							answer.ok ? answer.text : answer.message,
						);
				} finally {
					delete active.expansionAbort;
				}
				active.sawTurnEnd = true;
			} else if (command !== undefined) {
				let argv = commandMatch?.[2]?.trim().split(/\s+/u) ?? [];
				// `/tasks` and `/loop` parse the typed line itself, so quoting and verbatim rest text match the terminal;
				// argv keeps the words, whose first is the subcommand the guards read.
				const rawArgs = command === "tasks" || command === "loop" ? (commandMatch?.[2] ?? "").trim() : undefined;
				if (command === "loop") {
					// A whitespace split would cut a quoted task or program argument into words and keep the quotes.
					const words = tokenizeLoopLine(rawArgs ?? "");
					if ("error" in words) throw new AcpRequestError(-32602, words.error, { code: "invalid_params" });
					argv = words.tokens;
				}
				if (options.commands !== undefined) scope.guards.assertCommandWithinCeiling(options.commands, command, argv);
				const noticed = new Set<string>();
				active.commandNoticeLines = noticed;
				let result: Awaited<ReturnType<NonNullable<typeof options.commands>["invoke"]>> | undefined;
				try {
					result = await options.commands?.invoke({
						command,
						argv,
						...(command === "attach" && capturedGrant ? { holder: capturedGrant } : {}),
						...(rawArgs !== undefined ? { rawArgs } : {}),
						askConsent: reportConsentAsk(options.transport, session.id),
						// What the command submits is this prompt's own turn; a result shared after it ended is a turn of its own.
						runTurn: (text, submit) =>
							active.acceptsContinuation ? submit({}) : runCommandTurn(scope, session.id, text, submit),
					});
					if (options.commands?.injectsUserTurn(command, argv)) await options.chat.whenSettled?.();
				} finally {
					active.commandNoticeLines = null;
				}
				// A notice the command raised already went out as reply text; the result does not say it again.
				const unsent = result === undefined ? [] : result.lines.filter((line) => !noticed.has(line.trimEnd()));
				if (unsent.length > 0)
					sendTextChunks(
						options.transport,
						session.id,
						active,
						"agent_message_chunk",
						`${active.sentAssistantChars > 0 ? "\n\n" : ""}${unsent.join("\n")}`,
						// The turn ran and ends normally, so the mark is what says the command failed.
						result?.level === "error"
							? { ...ORCHESTRATOR_UPDATE_META, [ACP_NOTICE_META_KEY]: { level: "error" } }
							: undefined,
					);
				active.sawTurnEnd = true;
			} else if (options.chat.discoverOperatorEgg && (await options.chat.discoverOperatorEgg(plainText))) {
				active.sawTurnEnd = true;
			} else if (options.expandPrompt === undefined) {
				scope.guards.recheckInputGrant(capturedGrant);
				let admitted = false;
				await options.chat.submit(withResources(sentText, resources), {
					...(resources.names.length > 0
						? {
								display: { text: sentText, note: attachedNote(resources.names) },
								...(resources.paths.length > 0 ? { workingContextPaths: resources.paths } : {}),
							}
						: {}),
					...(capturedGrant !== null
						? {
								isAdmissionCurrent: () => admitted || scope.guards.isInputGrantCurrent(capturedGrant),
								onAdmitted: () => {
									admitted = true;
								},
							}
						: {}),
				});
				if (capturedGrant !== null && !admitted && !active.cancelled) {
					scope.guards.recheckInputGrant(capturedGrant);
				}
			} else {
				let expansion: AcpPromptExpansion | undefined;
				const expansionAbort = new AbortController();
				active.expansionAbort = expansionAbort;
				// A cancel that landed while the egg discovery above awaited has no controller to reach yet.
				if (active.cancelled) expansionAbort.abort();
				try {
					expansion = await options.expandPrompt(sentText, images, expansionAbort.signal);
				} catch (err) {
					// A cancel during expansion is the operator's, not a bad prompt: the
					// response below reports it cancelled and nothing reaches the chat.
					if (!active.cancelled)
						throw new AcpRequestError(-32602, err instanceof Error ? err.message : String(err), {
							code: "invalid_params",
						});
				} finally {
					delete active.expansionAbort;
				}
				if (expansion !== undefined && !active.cancelled) {
					// The transcript paints what the operator typed and names attached files, not their bodies. The typed
					// text is also what the record keeps as the operator's words, so a file attached alone is none.
					if (resources.names.length > 0) {
						const attached = attachedNote(resources.names);
						expansion = {
							...expansion,
							text: withResources(expansion.text, resources),
							workingContextPaths: [...expansion.workingContextPaths, ...resources.paths],
							display: {
								text: expansion.display?.text ?? sentText,
								note: expansion.display?.note ? `${expansion.display.note}; ${attached}` : attached,
							},
						};
					}
					scope.guards.recheckInputGrant(capturedGrant);
					let admitted = false;
					await options.chat.submit(expansion.text, {
						...(expansion.images.length > 0 ? { images: expansion.images } : {}),
						...(expansion.workingContextPaths.length > 0 ? { workingContextPaths: expansion.workingContextPaths } : {}),
						...(expansion.pendingSkillRequests.length > 0 ? { pendingSkillRequests: expansion.pendingSkillRequests } : {}),
						...(expansion.display ? { display: expansion.display } : {}),
						...(expansion.constraints ? { constraints: expansion.constraints } : {}),
						...(capturedGrant !== null
							? {
									isAdmissionCurrent: () => admitted || scope.guards.isInputGrantCurrent(capturedGrant),
									onAdmitted: () => {
										admitted = true;
									},
								}
							: {}),
					});
					if (capturedGrant !== null && !admitted && !active.cancelled) {
						scope.guards.recheckInputGrant(capturedGrant);
					}
				}
			}
			// A queue send-now or a triage stop interrupts the run this request started, and the run that delivers the
			// message can be interrupted in turn. Each holds the phase from its submit on, so the request carries every one
			// to its end and none is a turn with no request to report its reply and stop reason on (bt-41).
			await options.chat.whenIdle?.();
		} catch (err) {
			if (err instanceof AcpRequestError) throw err;
			active.errored = true;
			active.errorMessage = err instanceof Error ? err.message : String(err);
		} finally {
			if (promptCeiling !== undefined) scope.guards.applyCeilings([session.ceiling], "prompt");
			active.acceptsContinuation = false;
			unsubscribe();
			// The last meter and plan frames precede the response they total, and the response repeats their usage.
			active.settledUsage = await scope.telemetry.turnSettled();
			if (session.activePrompt === active) session.activePrompt = null;
			if (scope.activePromptState === active) scope.activePromptState = null;
			if (scope.activeSessionId === session.id) {
				// The turn's closing frame follows its last update and reads the window while the session still holds it.
				const closing = scope.readoutFeed.readoutsSession(session.id);
				if (closing !== null) scope.readoutFeed.readouts.turnEnd(closing);
				scope.activeSessionId = null;
				options.onActiveSessionAutonomyChange?.(null);
			}
			scope.promptSettled = null;
			settle();
		}
		// Expiry is not a delayed denial or an operator cancellation. It aborts
		// the run and fails the prompt so the model cannot react to/retry it.
		if (active.permissionExpired) {
			settleOpenToolCalls(options.transport, session.id, active, "permission approval expired");
			throw new AcpRequestError(-32800, "permission approval expired", { code: "permission_expired" });
		}
		// W001-A1: a peer that holds bounded per-turn state must never see a
		// 129th tool start. This is a normal ACP agent-side request ceiling, not a
		// provider failure or an operator cancellation.
		if (active.toolCallLimitReached) {
			settleOpenToolCalls(options.transport, session.id, active, "tool call limit exceeded");
			return respond("max_turn_requests");
		}
		// Operator cancellation takes precedence over ordinary turn outcomes.
		if (active.cancelled) {
			settleOpenToolCalls(options.transport, session.id, active, "cancelled");
			return respond("cancelled");
		}
		// The empty-success defect: PanCode refused to start the turn, the notice
		// carrying the reason has no ACP equivalent, and nothing else in the turn
		// distinguishes the refusal from a model that chose to say nothing. The
		// reason travels as a code; the notice text carries the settings path and
		// stays off the wire.
		if (active.admissionReason !== undefined && !active.sawTurnEnd && active.updatesSent === 0) {
			throw new AcpRequestError(
				active.admissionReason === "authentication-required" ? -32000 : -32603,
				`PanCode could not admit this prompt: ${active.admissionReason}`,
				{
					code: "prompt_not_admitted",
					reason: active.admissionReason,
				},
			);
		}
		// ACP has no error StopReason: a failed turn is signalled by failing the
		// session/prompt request itself.
		if (active.errored) {
			settleOpenToolCalls(options.transport, session.id, active, "turn failed");
			// Provider prose never reaches the wire. Bounding it was not enough: a
			// provider error body legitimately quotes a request URL, a filesystem
			// path, or the credential it was rejected for, and a bounded copy of a
			// secret is still the secret. The client gets host-authored text built
			// from the typed failure plus the `turn_failed` code; the original goes
			// to the stderr tail.
			if (active.errorMessage !== undefined) {
				options.diagnostics?.(`turn failed: ${acpErrorMessage(active.errorMessage)}`);
			}
			// A missing runtime component is the host's own refusal, so its id and remedy may cross (gui-verify 2).
			const component = missingRuntimeComponent(active.errorMessage);
			const preModel = component === null ? preModelFailureData(active) : null;
			throw new AcpRequestError(-32603, acpTurnFailedMessage(active.failure, active.connection), {
				code: "turn_failed",
				...(component !== null ? { reason: "component-missing", component } : (preModel ?? {})),
			});
		}
		if (
			active.guardStopped === true &&
			(active.stopReason === "end_turn" || active.stopReason === "cancelled" || active.stopReason === "max_tokens")
		)
			return respond("max_turn_requests");
		return respond(active.stopReason);
	};
}

/** Only a client that asked for `job.changed` shows a turn it did not send. */
const showsUnaskedTurns = (scope: AcpServerScope): boolean => scope.handshake.enabledEventKinds.has("job.changed");

/** Runs an attached terminal's message or a shared result as a prompt, in a bracket that says how it ended. */
async function runUnaskedTurn(scope: AcpServerScope, text: string, submit: () => Promise<void>): Promise<void> {
	const bracket: NonNullable<UnaskedTurn["bracket"]> = {
		opened: false,
		open: () => {
			if (bracket.opened) return;
			bracket.opened = true;
			scope.events.forwardSelfTurn({ open: true });
		},
	};
	const close = (end: Omit<AcpSelfTurn, "open">): void => {
		if (bracket.opened) scope.events.forwardSelfTurn({ open: false, ...end });
	};
	try {
		const { stopReason } = await promptRunner(scope)(
			{ sessionId: scope.boundSessionId, prompt: [{ type: "text", text }] },
			{ submit, ...(showsUnaskedTurns(scope) ? { bracket } : {}) },
		);
		close(stopReason === "cancelled" ? { cancelled: true } : {});
	} catch (error) {
		close({ error: handlerErrorFrame("", error, scope.options.diagnostics).error });
		throw error;
	}
}

/** Sends the words that started an unasked turn, which no client holds yet, once the turn is admitted. */
export function showUnaskedTurn(scope: AcpServerScope, text: string, origin?: string): void {
	const active = scope.activePromptState;
	if (!active?.scheduled || scope.activeSessionId === null) return;
	const meta = { ...ORCHESTRATOR_UPDATE_META, ...selfSentMeta(origin) };
	sendTextChunks(scope.options.transport, scope.activeSessionId, active, "user_message_chunk", text, meta);
}

/** Gives the agent what a command hands over after its reply: in the run that streams, or as the next turn. */
export async function runCommandTurn(
	scope: AcpServerScope,
	/** Where the command was typed: what it hands over never goes to a session opened since. */
	sessionId: string,
	...[text, submit]: Parameters<AcpCommandTurnRunner>
): Promise<void> {
	if (!showsUnaskedTurns(scope)) return await submit({});
	const { chat, transport } = scope.options;
	let admitted = false;
	const notSent = (reason: string): void => {
		if (admitted) return;
		const [lead] = text.split("\n", 1);
		scope.events.runtimeNotices.session(
			{ level: "error", text: `Not sent to the agent: ${lead} (${reason})`, key: "command-turn", surface: "transcript" },
			scope.boundSessionId,
		);
	};
	const heldBy = (): Promise<unknown> | null =>
		scope.openingSession ??
		scope.contextCommandInFlight ??
		scope.activeShell?.settled ??
		scope.promptSettled ??
		(chat.isStreaming() ? (chat.whenIdle?.() ?? null) : null);
	try {
		for (let held = heldBy(); held !== null; held = heldBy()) {
			const active = scope.activePromptState;
			if (active?.acceptsContinuation && !active.cancelled && chat.isStreaming()) return await submit({});
			await held.catch(() => {});
			// What held the session answers its own request before this turn's first frame.
			await setImmediate();
		}
		if (transport.closed || scope.boundSessionId !== sessionId) return notSent("the session changed");
		await runUnaskedTurn(scope, text, () =>
			submit({
				onAdmitted: () => {
					admitted = true;
					showUnaskedTurn(scope, text);
				},
			}),
		);
		notSent("it was stopped");
	} catch (error) {
		notSent(handlerErrorFrame("", error).error.message);
	}
}

export function registerAcpServerPrompt(scope: AcpServerScope): NonNullable<AttachScreenPorts["runPairTurn"]> {
	const runPrompt = promptRunner(scope);
	scope.options.transport.onRequest("session/prompt", (params) => runPrompt(params));
	return (text, _grant, submit) => runUnaskedTurn(scope, text, submit);
}
