// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas

import type { AcpRoutesSetParams } from "../../acp/types-settings.js";
import { readPancodeVersionLabel } from "../../core/build-info.js";
import { buildJobSnapshot, buildJobTable, writeRoutes } from "../../core/route-jobs.js";
import { mainRoute } from "../../core/route-layers.js";
import { routeConnectionLookup } from "../../core/route-rows.js";
import { sandboxAvailability } from "../../core/sandbox/availability.js";
import { mainShellContained } from "../../core/sandbox/main-session.js";
import { createRoutingNoticeGate } from "../../core/session-routing.js";
import { formatSettingsLayerWarning } from "../../core/settings-layer-diagnostics.js";
import { readLayeredSettings } from "../../core/settings-layers.js";
import { DEFAULT_DELEGATION_PERMISSION_TIMEOUT_MS } from "../../core/settings-schema.js";
import type { PluginsReloadedPayload } from "../../core/telemetry/live-events.js";
import { pancodeDataDir, pancodeStateDir } from "../../core/xdg.js";
import { heldLedger, onHostLedgerAppend } from "../../domains/agentives/index.js";
import { routedAgents } from "../../domains/agents/spec.js";
import { ATTACH_CEILING } from "../../domains/attach/protocol.js";
import {
	createMeasuredRouteOrderer,
	createRouteQuotaDenial,
	DispatchEngineUnavailableError,
} from "../../domains/dispatch/index.js";
import { expandSubmitText } from "../../domains/hub/submit-expansion.js";
import { pickerRowsForJobs, routeTableOptions } from "../../domains/providers/index.js";
import type { SessionEntry } from "../../domains/session/entries.js";
import { resumedSessionRoute } from "../../domains/session/resumed-route.js";
import { probeWorkspaceAsync, WORKSPACE_PROBE_REUSE_MS } from "../../domains/session/workspace/index.js";
import { effectiveYoloConfinement } from "../../lib/autonomy/autonomy.js";
import { resizeImage } from "../../lib/image/image-resize.js";
import { redactAllSecrets } from "../../lib/secrets/redact.js";
import {
	createCollectivesViewService,
	resolveSessionCollectivesScope,
} from "../../session-control/collectives-view.js";
import { detectSupportedImageMimeType } from "../../tools/file-references.js";
import type { BootOptions } from "../boot-options.js";
import type { BootResult } from "../orchestrator.js";
import { reloadPluginResourcesAndNotify } from "../plugin-reload.js";
import { createSessionExtensionHosting } from "../session-extension-hosting.js";
import { acpCommandHost } from "./acp-commands.js";
import { acpFleetControl } from "./acp-fleet.js";
import { pendingDistillationNotice } from "./session-start.js";
import type { BootSurfaceInput, BootSurfaceSeams } from "./surface.js";

function acpStartupHints(
	contextDomain: BootSurfaceInput["contextDomain"],
	attended: boolean,
	memoryEnabled: boolean,
): Array<{ level: "info" | "warning"; text: string }> {
	const hints = contextDomain ? [...contextDomain.startupHints()] : [];
	// The config domain writes this on stderr, which a client keeps only as a crash tail. The message can quote a value.
	const skipped = formatSettingsLayerWarning(readLayeredSettings(process.cwd()));
	if (skipped !== null) hints.push({ level: "warning", text: redactAllSecrets(skipped) });
	if (attended && memoryEnabled) {
		const notice = pendingDistillationNotice(pancodeDataDir());
		if (notice !== null) hints.push({ level: "info", text: notice });
	}
	return hints;
}

function createAcpRoutesControl(input: {
	getCurrentSettings: BootSurfaceInput["getCurrentSettings"];
	agents: BootSurfaceInput["agents"];
	providers: BootSurfaceInput["providers"];
	dispatch: BootSurfaceInput["dispatch"];
}) {
	/** Asked before the dispatch engine has loaded, no route is cooling: nothing has run on one yet. */
	const breakers = () => {
		try {
			return input.dispatch?.routeBreakers?.();
		} catch (error) {
			if (error instanceof DispatchEngineUnavailableError) return undefined;
			throw error;
		}
	};
	const source = () => {
		const settings = input.getCurrentSettings();
		const agents = routedAgents(input.agents?.listSpecs() ?? [], settings);
		const options = {
			...routeTableOptions(
				{ settings, statuses: input.providers.list(), agents, knowledgeBase: input.providers.knowledgeBase },
				breakers(),
				createRouteQuotaDenial(input.providers),
			),
			connectionFor: routeConnectionLookup(settings.connections, (id) => input.providers.getRuntime(id)?.tier),
			orderMeasured: createMeasuredRouteOrderer(),
		};
		return { settings, agents, options };
	};
	const snapshot = () => {
		const { settings, options } = source();
		return buildJobSnapshot(settings, options);
	};
	const jobTable = () => {
		const { settings, agents, options } = source();
		return { settings, agents, table: buildJobTable(settings, options) };
	};
	return {
		get: snapshot,
		models: () => {
			const { settings, agents, table } = jobTable();
			const jobs = table.jobs.flatMap((job) => [job, ...job.members]);
			return pickerRowsForJobs({ settings, providers: input.providers, agents }, jobs);
		},
		set: (params: AcpRoutesSetParams) => {
			const saved = writeRoutes(jobTable, params);
			return { ...snapshot(), ...(saved !== null ? { saved } : {}) };
		},
	};
}

/** An ACP-served session (and the GUI, which spawns `pancode acp`): serves the wired session over stdio. */
export async function runAcpSurface(
	surface: BootSurfaceInput,
	seams: BootSurfaceSeams,
	acp: NonNullable<BootOptions["acp"]>,
): Promise<BootResult> {
	const {
		acpElicitationChannel,
		acpInterviewChannel,
		acpInterviews,
		acpWorkerPermissions,
		agents,
		askUserBridge,
		backgroundWork,
		beforeShellEntryRecorded,
		beginChatSettlement,
		bindAcpHandoff,
		bus,
		captureRunIo,
		chat,
		chatIdle,
		clampAtScope,
		commitAcpSafeSettings,
		commitExtensionHooks,
		commitSetting,
		config,
		contextDomain,
		createRoutedSession,
		decisionBoard,
		dispatch,
		extensions,
		flowLedger,
		getCurrentSettings,
		jobHost,
		mcpSubmit,
		memoryIntervention,
		memoryOwner,
		options,
		persistCurrentThinkingLevel,
		providers,
		readAcpSafeSettings,
		readCurrentSessionEntries,
		readSessionEntriesForCompact,
		recordBoot,
		reloadClasses,
		reportSession,
		resolveBaselineAutonomy,
		resolveEffectiveAutonomy,
		resources,
		result,
		runContextInit,
		seedCurrentTaskMemoryFromHandoff,
		selectAtScope,
		session,
		startSessionExtensionHost,
		stopCommands,
		taskBoard,
		taskMemoryBank,
		taskMemoryTier,
		telemetry,
		timer,
		toolBootstrap,
		toolRegistry,
		unsubscribeChatShutdown,
		userTasks,
		wikiRuntime,
		yoloRefusal,
	} = surface;
	const { cells } = surface;
	const {
		bindBoardActions,
		buildModelReplayAgentMessagesFromTurns,
		continuityContextFromSession,
		createHostToolEvents,
		createStdioServerTransport,
		followWorkerRuns,
		oracleBriefingFromEntries,
		releasePancodeLoadedModelsOnExit,
		runHostDispatch,
		subscribeLoopGuardStop,
	} = seams;
	recordBoot();
	// ACP-served sessions get the same routing isolation as interactive
	// ones, but ACP v1 has no channel for agent-initiated advisory text:
	// the session/update union (agent_message_chunk, agent_thought_chunk,
	// tool_call*, plan, …) carries turn content, and notifications outside
	// an active session/prompt would break strict clients (see the matching
	// note in src/acp/server-tool-updates.ts). The external-divergence and
	// connection-removed notices therefore go to the session ledger as `custom`
	// entries, where /resume and session tooling can surface them.
	// ACP is operatorless too: bound a runaway turn with the shared
	// interrupt->stop subscriber, the same way the headless path does.
	const unsubscribeAcpLoopGuardStop = subscribeLoopGuardStop(bus, chat);
	const unsubscribeAcpLedgerWake = onHostLedgerAppend((ledger, seq) => {
		bus.emit("ledger.appended", { ledger, seq });
	});
	const routingNoticeGate = createRoutingNoticeGate();
	let noticedSessionId: string | null = null;
	const unsubscribeAcpRoutingNotices = bus.subscribe("config.next_turn_scheduled", (payload) => {
		const sessionId = session?.current()?.id ?? null;
		if (!sessionId) return;
		if (sessionId !== noticedSessionId) {
			noticedSessionId = sessionId;
			routingNoticeGate.reset();
		}
		for (const data of routingNoticeGate.next(payload, getCurrentSettings()).emit) {
			try {
				session?.appendEntry({ kind: "custom", customType: "pancode.routing-notice", parentTurnId: null, data });
			} catch {
				// Advisory only; a ledger write failure must not affect the ACP turn loop.
			}
		}
	});
	const acpWorkerRuns = followWorkerRuns(bus, undefined, (id) => agents?.getSpec(id)?.traits ?? []);
	const acpHostToolEvents = createHostToolEvents();
	// A client that answers no interviews gets each tool interview cancelled
	// with reason headless, the way a run without an operator does.
	const acpExtensionAsk = acpInterviews ? askUserBridge : undefined;
	const acpExtensions = createSessionExtensionHosting({
		start: () => startSessionExtensionHost("acp", acpExtensionAsk),
		commit: commitExtensionHooks,
		idle: chatIdle,
		bus,
		report: (line) => process.stderr.write(`[pancode:acp] ${line}\n`),
	});
	let acpQuotaService: import("../../domains/quota/service.js").QuotaService | undefined;
	let acpQuotaRead: Promise<void> | undefined;
	const refreshAcpQuota = (): Promise<void> => {
		acpQuotaRead ??= (async () => {
			const { createQuotaService } = await import("../../domains/quota/service.js");
			acpQuotaService ??= createQuotaService();
			await acpQuotaService.read();
		})().finally(() => {
			acpQuotaRead = undefined;
		});
		return acpQuotaRead;
	};
	// The session's fleets, the client's /fleet run and the main agent's playbooks alike. A second start is refused while
	// one runs, as the terminal's /fleet run refuses it, since two fleets would race over one workspace.
	const fleetRuns = toolBootstrap.fleetRuns;
	const [, { acpCommandControl }, { servePancodeAcpAgent }] = await Promise.all([
		acpExtensions.ensure(),
		seams.loadAcpCommands(),
		seams.loadAcpServer(),
	]);
	try {
		const transport = acp.transport ?? createStdioServerTransport();
		const code = await servePancodeAcpAgent({
			transport,
			...(options.attach !== undefined ? { startupAttach: ATTACH_CEILING[options.attach] } : {}),
			...(acp.handshake ? { handshake: acp.handshake } : {}),
			...(acp.onReady ? { onReady: acp.onReady } : {}),
			...(acpInterviewChannel ? { interviews: acpInterviewChannel } : {}),
			...(acpElicitationChannel ? { elicitation: acpElicitationChannel } : {}),
			...(acpWorkerPermissions && dispatch?.resolveWorkerPermission
				? {
						workerPermissions: {
							resolve: (runId: string, requestId: string, decision: "approve" | "deny") =>
								dispatch.resolveWorkerPermission?.(runId, requestId, decision),
						},
					}
				: {}),
			chat,
			...(session
				? {
						session: {
							...session,
							create(input) {
								const meta = session.create(input);
								persistCurrentThinkingLevel();
								return meta;
							},
						},
					}
				: {}),
			...(session
				? {
						readSessionEntries: readSessionEntriesForCompact,
						// Ownership is read at call time, not captured: an ACP client
						// can switch sessions between turns, and a fork opened this way
						// must separate its own transactions from the ones it inherited
						// exactly as the interactive path does.
						// `upto` is the /tree switch's historical cut, the same option the
						// terminal passes there; a live leaf keeps sidecars written after it.
						buildReplayMessages: (
							entries: ReadonlyArray<SessionEntry>,
							leafTurnId: string | null,
							scope: "leaf" | "upto" = "leaf",
						) =>
							buildModelReplayAgentMessagesFromTurns(entries, {
								...(leafTurnId === null
									? {}
									: scope === "upto"
										? { uptoTurnId: leafTurnId }
										: { activeLeafTurnId: leafTurnId }),
								continuity: continuityContextFromSession(session),
							}),
					}
				: {}),
			// /fleet run's approval, split across preview and run. Both compile
			// through the dispatch domain exactly as the terminal overlay does.
			...(agents && fleetRuns ? { fleet: acpFleetControl({ agents, chat, dispatch, launcher: fleetRuns, result }) } : {}),
			// /handoff runs the lifecycle the terminal runs. The successor is minted
			// the way session/new mints one, so its route matches a fresh session.
			...(session
				? {
						handoff: bindAcpHandoff({
							session,
							extract: (goal, extractOptions) => chat.extractHandoff(goal, extractOptions ?? {}),
							readEntries: readSessionEntriesForCompact,
							isTurnInFlight: () => chat.turnInFlight(),
							createSession: createRoutedSession,
							getDecisionBoard: () => decisionBoard.snapshot(),
							absorbFlow: (set) => flowLedger.absorb(set, { tool: "handoff" }),
						}),
					}
				: {}),
			providers,
			// The fleet controls `_pancode/dispatch/steer` reaches. The server
			// takes the two operations by structure, never the whole contract, so
			// no ACP client can enqueue or route dispatch work through it.
			dispatch: {
				steer: (runId, text) => {
					dispatch.steer(runId, text);
				},
				abort: (runId) => {
					dispatch.abort(runId);
				},
				snapshot: () => dispatch.snapshot(),
			},
			settings: {
				read: readAcpSafeSettings,
				commit: commitAcpSafeSettings,
			},
			routes: createAcpRoutesControl({ getCurrentSettings, agents, providers, dispatch }),
			// A request typed in an ACP client means what it means in the terminal: skills,
			// prompt templates and `@path` references expand the same way. Attached images
			// are judged by their bytes, never by the client's label, and resized like a
			// referenced image file before the model sees them.
			expandPrompt: async (text, attached, signal) => {
				const expansion = await expandSubmitText(text, resources, process.cwd(), {
					...(signal ? { signal } : {}),
					...(mcpSubmit ? { mcp: mcpSubmit } : {}),
				});
				// The literal `/name` line of a refused prompt is never sent to the model.
				if (expansion.promptRefusal !== undefined) throw new Error(expansion.promptRefusal);
				const images = [...expansion.images];
				for (const image of attached) {
					const mimeType = detectSupportedImageMimeType(Buffer.from(image.data, "base64"));
					if (!mimeType) throw new Error("An attached file is not a PNG, JPEG, GIF or WebP image.");
					const resized = await resizeImage({ type: "image", mimeType, data: image.data });
					images.push(
						resized
							? { type: "image", mimeType: resized.mimeType, data: resized.data }
							: { type: "image", mimeType, data: image.data },
					);
				}
				return { ...expansion, images };
			},
			backgroundWork: { chat, dispatch, fleetRuns, backgroundWork },
			bindJobNoticeSink: (sink) => jobHost.bindNoticeSink(sink),
			// The read half of the terminal's /tasks, /decisions and /memory views.
			board: () => {
				const memory = getCurrentSettings().context.memory;
				return {
					operatorTasks: userTasks.snapshot(),
					plan: taskBoard.cachedSnapshot(),
					decisions: decisionBoard.snapshot(),
					memory: {
						enabled: memory.enabled,
						tier: taskMemoryTier(),
						bank: taskMemoryBank.snapshot(),
						stepInFlight: memoryIntervention.stepInFlight(),
						observations: memoryOwner.contract.observationStatus(),
						retention: memoryOwner.contract.retentionStatus(),
					},
				};
			},
			// The operator-command host. Only the members the thirteen
			// allowlisted commands actually reach are passed; every TUI-only
			// member stays absent, which is what makes the registry take its
			// documented non-TUI fallback instead of trying to draw an overlay.
			//
			// A command that submits a user turn (`/share`, `/oracle`,
			// `/skill <name>`, `/tasks hand`) is refused by the server while a
			// prompt is active. Outside one, the turn is persisted to the ledger
			// and replayed on the next `session/load`, but it emits no live
			// `session/update`: ACP v1 has no channel for agent content outside a
			// prompt, the same constraint recorded above for routing notices.
			...(dispatch && providers
				? {
						commands: acpCommandControl(
							acpCommandHost({
								acpExtensions,
								acpHostToolEvents,
								acpWorkerRuns,
								agents,
								bus,
								captureRunIo,
								chat,
								commitSetting,
								config,
								contextDomain,
								decisionBoard,
								dispatch,
								getCurrentSettings,
								jobHost,
								mcpSubmit,
								oracleBriefingFromEntries,
								providers,
								readCurrentSessionEntries,
								readSessionEntriesForCompact,
								reloadClasses,
								reportSession,
								resolveBaselineAutonomy,
								resolveEffectiveAutonomy,
								resources,
								runContextInit,
								runHostDispatch,
								seedCurrentTaskMemoryFromHandoff,
								session,
								toolRegistry,
								userTasks,
								wikiRuntime,
							}),
						),
					}
				: {}),
			toolRegistry,
			labelOperatorCommand: flowLedger.labelCommand,
			beforeShellEntryRecorded,
			hostToolEvents: acpHostToolEvents,
			...(session
				? {
						boardActions: bindBoardActions({
							decisionBoard,
							taskBank: () => taskMemoryBank.snapshot(),
							currentSession: () => session.current(),
							dataDir: pancodeDataDir(),
							sessionFlowRestricted: (sessionId) => flowLedger.isRestricted(sessionId),
						}),
					}
				: {}),
			contextLedger: () => chat.contextLedger(),
			startupHints: () => acpStartupHints(contextDomain, acpInterviews, getCurrentSettings().context.memory.enabled),
			...(contextDomain
				? {
						cancelContextOperation: (sessionId: string, cwd: string, operationId?: string) =>
							contextDomain.cancelOperation?.(sessionId, cwd, operationId) || wikiRuntime.cancelOperation(operationId),
					}
				: {}),
			// The plan rows the standard `plan` update carries, and the Git facts
			// the terminal footer shows, pushed instead of polled.
			plan: () => taskBoard.snapshot(),
			workspace: (cwd, probeOptions) =>
				probeWorkspaceAsync(cwd, probeOptions?.reuse ? { reuseWithinMs: WORKSPACE_PROBE_REUSE_MS } : {}),
			// /views' providers, bound to the session this host is running.
			...(session
				? {
						artifacts: {
							deps: (sessionId: string) => {
								const meta = session.current();
								if (!meta || meta.id !== sessionId) return null;
								return {
									stateDir: pancodeStateDir(),
									dataDir: pancodeDataDir(),
									...(dispatch ? { dispatch } : {}),
									sessionMeta: meta,
									readSessionEntries: readCurrentSessionEntries,
								};
							},
						},
					}
				: {}),
			...(extensions
				? {
						extensions: {
							list: () => extensions.list(process.cwd(), { all: true }),
							// The runtimes restart on the generation this commit published.
							reload: () => acpExtensions.reload(),
						},
					}
				: {}),
			...(telemetry?.read
				? {
						telemetryReadModel: telemetry.read,
						bindTelemetrySession: (id: string) => telemetry.resetSession(id),
						refreshQuota: refreshAcpQuota,
					}
				: {}),
			collectives: {
				service: createCollectivesViewService({
					hub: bus,
					liveSource: (id) => heldLedger(id)?.source,
				}),
				resolveScope: (sessionId, reader) => resolveSessionCollectivesScope(pancodeStateDir(), sessionId, reader),
			},
			// /btw and /draft run the chat loop's own out-of-turn rounds.
			aside: {
				ask: (question, signal) => chat.askSideQuestion(question, { signal }),
				draft: (request, count, signal) => chat.draftCandidates(request, count, { signal }),
			},
			// The same reload /reload hub runs, with the generation change the
			// PluginsReloaded event reports. A throw is a failed reload.
			hubReload: () => {
				let reloaded: PluginsReloadedPayload | null = null;
				reloadPluginResourcesAndNotify(process.cwd(), (event) => {
					reloaded = event;
					bus.emit("plugin.reloaded", event);
				});
				const event = reloaded as PluginsReloadedPayload | null;
				if (event === null) throw new Error("plugin reload reported no generation");
				return { generation: event.generation, previousGeneration: event.previousGeneration, changed: event.changed };
			},
			...(toolBootstrap.mcpCapabilities ? { mcpCapabilities: toolBootstrap.mcpCapabilities } : {}),
			...(options.toolLimits ? { operatorToolLimits: options.toolLimits } : {}),
			bus,
			autonomy: resolveBaselineAutonomy,
			routing: () => {
				const main = mainRoute(getCurrentSettings());
				return {
					connection: main?.connection ?? null,
					model: main?.model ?? null,
				};
			},
			setSessionRouting: (patch, source) => {
				const currentMain = mainRoute(getCurrentSettings());
				const connection = patch.connection ?? currentMain?.connection ?? null;
				const model = patch.model ?? currentMain?.model ?? null;
				if (connection && model && (patch.connection !== undefined || patch.model !== undefined)) {
					selectAtScope({ connection, model, thinkingLevel: patch.thinkingLevel }, "session");
					// ACP acknowledges choices before a turn; resume must see them even without inference (Y4 finding 4).
					const meta = session?.current();
					if (session && meta) {
						const recorded = resumedSessionRoute(meta, session.readEntries());
						if (recorded.connection !== connection || recorded.model !== model) {
							session.appendEntry({
								kind: "modelChange",
								parentTurnId: session.leafId(meta.id),
								provider: providers.getConnection(connection)?.runtime ?? connection,
								connection: connection,
								modelId: model,
							});
							session.flushAppends?.();
						}
					}
				} else {
					clampAtScope(patch, "session", source);
				}
			},
			onActiveSessionAutonomyChange: (level) => {
				cells.activeAcpSessionAutonomy = level;
			},
			yoloRefusal: () => yoloRefusal,
			autonomyPosture: () => ({
				confinement: effectiveYoloConfinement(getCurrentSettings().safety),
				osSandbox: mainShellContained(getCurrentSettings().safety.sandbox, sandboxAvailability()),
			}),
			cwd: process.cwd(),
			version: readPancodeVersionLabel(),
			// Stdout belongs to JSON-RPC. Text this process did not author, such
			// as a provider's failure body, is kept off the wire and written to
			// the unstructured stderr tail instead.
			diagnostics: (line) => {
				process.stderr.write(`[pancode:acp] ${line}\n`);
			},
			permissionTimeoutMs:
				acp.permissionTimeoutMs ??
				config?.get().integrations.externalAgents.defaults.permissionTimeoutMs ??
				DEFAULT_DELEGATION_PERMISSION_TIMEOUT_MS,
		});
		// Same ordering the termination drain hook relies on: an aborted turn's
		// tool results still land and persist through the run's subscribers,
		// and the session writer stops in result.stop() below. Awaiting
		// settlement here makes a session append after session stop impossible
		// by ordering rather than by timing.
		await beginChatSettlement();
		// A client that closes the session ends ACP here, outside the termination coordinator, so what its hooks do is
		// done again: end the commands, dispose of the extension host, whose children would keep the process alive, and
		// release the Ollama models (#379), which bounds itself and never throws. The commands are awaited last: the GUI
		// ends this process half a second after it closed stdin, and the writes come first.
		const commandsStopped = stopCommands();
		await acpExtensions.dispose();
		unsubscribeChatShutdown();
		cells.unsubscribeDispatchShutdown?.();
		await dispatch.drain();
		await toolBootstrap.close();
		await releasePancodeLoadedModelsOnExit();
		await Promise.all([result.stop(), commandsStopped]);
		return { exitCode: code, bootTimeMs: timer.snapshot().totalMs };
	} finally {
		// A throw from the serve loop or settlement skips the disposal above,
		// and the runtime children would still hold the process open.
		await acpExtensions.dispose();
		acpWorkerRuns.dispose();
		unsubscribeAcpRoutingNotices();
		unsubscribeAcpLoopGuardStop();
		unsubscribeAcpLedgerWake();
	}
}
