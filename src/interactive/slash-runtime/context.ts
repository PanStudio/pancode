// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas

/**
 * The slash runtime's context stage: the SlashCommandContext every slash command dispatches against. Its session
 * and context operations come from createSlashOperations, spread back as the literal's last members.
 */

import { mainRoute, setRoute } from "../../core/route-layers.js";
import { formatRouteTarget } from "../../core/routes.js";
import { formatWikiRead, readWikiSnapshot } from "../../domains/context/index.js";
import { agentRoleFactsResolver } from "../../domains/dispatch/execution-role.js";
import {
	resolveModelRuntimeCapabilitiesForProviders,
	THINKING_LEVELS,
	type ThinkingLevel,
	thinkingLevelDisplayWord,
} from "../../domains/providers/index.js";
import { archiveCommandHost } from "../../domains/share/index.js";
import type { UserTaskAcceptance } from "../../domains/user-tasks/acceptance.js";
import type { UserTaskEdit, UserTaskPlacement } from "../../domains/user-tasks/store.js";
import { wrapTextWithAnsi } from "../../engine/tui.js";
import type { SlashCommandContext } from "../../session-control/slash-command-types.js";
import { dispatchSlashCommand } from "../../session-control/slash-dispatch.js";
import { runCompactWithNotice } from "../command-fallbacks.js";
import { appendOperatorCommand, appendReferenceCard } from "../command-output.js";
import { resolveThinkingCapability } from "../interactive-slash-runtime.js";
import { renderDoctorReport } from "../renderers/doctor-report.js";
import { renameCurrentSession } from "../session-rename.js";
import { thinkingNoteWords } from "../thinking-note.js";
import { createSlashOperations } from "./operations.js";
import type { SlashRuntimeScope } from "./scope.js";

export function createSlashContext(scope: SlashRuntimeScope): SlashCommandContext {
	const { deps, cwd, resources, userTasks, oracleBriefingSources, appendCommandNotice } = scope;
	let context: SlashCommandContext;
	context = {
		io: deps.io,
		notice: appendCommandNotice,
		echoOperatorCommand: (text) => {
			deps.returnToLiveEdge?.();
			appendOperatorCommand(text, {
				appendReplayBlock: (renderBlock) => deps.chatPanel.appendReplayBlock(renderBlock),
				requestRender: deps.requestRender,
			});
			deps.recordOperatorCommand?.(text);
		},
		showReference: (card) => {
			appendReferenceCard(card, {
				appendReplayBlock: (renderBlock) => deps.chatPanel.appendReplayBlock(renderBlock),
				requestRender: deps.requestRender,
			});
		},
		dispatch: deps.dispatch,
		...(deps.getDecisionBoard ? { getDecisionBoard: deps.getDecisionBoard } : {}),
		bus: deps.bus,
		...(deps.agents
			? { getAgentRoleFacts: agentRoleFactsResolver((agentId: string) => deps.agents?.getSpec(agentId) ?? null) }
			: {}),
		shutdown: () => {
			void deps.shutdown();
		},
		showDoctor: (findings) => {
			deps.chatPanel.appendReplayBlock((width, detail, unbounded) =>
				renderDoctorReport(
					findings,
					width,
					detail?.style ?? deps.getSettings?.().interface.outputDetail ?? "standard",
					unbounded,
				),
			);
			deps.requestRender();
		},
		runDoctor: async ({ deep }) => {
			// Loaded on first use: doctor pulls in every sweep it runs, and a
			// session that never asks for it should not pay for them at boot.
			const { collectDoctorFindings, doctorNotice } = await import("../../cli/doctor.js");
			const autonomy = deps.getSettings?.().safety.autonomy;
			const findings = await collectDoctorFindings({
				workspaceRoot: cwd(),
				deep: deep ? { providers: deps.providers, ...(autonomy ? { autonomy } : {}) } : false,
				...(deps.frameClock ? { render: deps.frameClock } : {}),
			});
			if (scope.settingsReloadFailure !== null)
				findings.unshift({
					ok: false,
					name: "settings reload",
					detail: `last reload rejected; this session keeps its last good settings. ${scope.settingsReloadFailure}`,
				});
			return doctorNotice(findings);
		},
		...(deps.startUpgrade ? { startUpgrade: deps.startUpgrade } : {}),
		listPrompts: () => deps.resources?.prompts(cwd()) ?? { items: [], diagnostics: [] },
		listPromptsForDisplay: () => deps.resources?.promptsForDisplay(cwd()) ?? { items: [], diagnostics: [] },
		...(resources ? { expandPromptTemplate: (text: string) => resources.expandPromptTemplate(text, cwd()) } : {}),
		...(deps.mcpPromptClaims ? { mcpPromptClaims: deps.mcpPromptClaims } : {}),
		openSkillsHub: deps.openSkillsHub,
		clearSkillSurface: () => deps.chat.clearSkillSurface(),
		eggsCommand: (action, id) => deps.chat.eggsCommand?.(action, id) ?? "No active eggs.",
		statesSkillSurface: true,
		listExtensions: () => deps.extensions?.list(cwd(), { all: true }) ?? [],
		...(deps.keyboardActions ? { keyboardActions: deps.keyboardActions } : {}),
		...(deps.operatorExtensions ? { operatorExtensions: deps.operatorExtensions } : {}),
		...(deps.extensionDev ? { extensionDev: deps.extensionDev } : {}),
		...(deps.showExtensionCard ? { showExtensionCard: deps.showExtensionCard } : {}),
		...(deps.showExtensionOutput ? { showExtensionOutput: deps.showExtensionOutput } : {}),
		listAgents: () => deps.agents?.listSpecs().filter((spec) => spec.audience !== "internal") ?? [],
		isExternalAgent: (id) =>
			(deps.getSettings?.().integrations.externalAgents.entries ?? []).some((entry) => entry.id === id),
		...archiveCommandHost(deps.share),
		openUsage: deps.openUsage,
		openSideQuestion: deps.openSideQuestion,
		openDraft: deps.openDraft,
		...(deps.openPromptPreview ? { openPromptPreview: deps.openPromptPreview } : {}),
		...(deps.openPromptTemplate ? { openPromptTemplate: deps.openPromptTemplate } : {}),
		// `/oracle` is refused, never queued, while a turn streams: the digest it
		// packs describes the record as it stands.
		isTurnInFlight: () => deps.chat.isStreaming(),
		// `--allow-tools`/`--delegate-tools` bound every dispatch a command starts, as they bound turns.
		standingTurnConstraints: () => deps.chat.toolLimits?.(),
		oracleBriefing: oracleBriefingSources,
		startHandoff: deps.startHandoff,
		...(deps.openReport ? { openReport: deps.openReport } : {}),
		...(deps.showReportStatus ? { showReportStatus: deps.showReportStatus } : {}),
		...(deps.forgetReport ? { forgetReport: deps.forgetReport } : {}),
		...(deps.startFleetRun ? { startFleetRun: deps.startFleetRun } : {}),
		...(deps.openFleetRuns ? { openFleetRuns: deps.openFleetRuns } : {}),
		...(deps.openCollectives ? { openCollectives: deps.openCollectives } : {}),
		...(deps.openArena ? { openArena: deps.openArena } : {}),
		...(deps.openCampaign ? { openCampaign: deps.openCampaign } : {}),
		...(deps.openResearch ? { openResearch: deps.openResearch } : {}),
		...(deps.getSettings ? { getWorkerRosters: () => deps.getSettings?.().fleet.rosters ?? {} } : {}),
		...(deps.runCouncilDispatch ? { runCouncilDispatch: deps.runCouncilDispatch } : {}),
		openContextView: deps.openContextView,
		toggleContextBoard: deps.toggleContextBoard,
		openTasks: deps.openTasks,
		openDecisions: deps.openDecisions,
		...(userTasks
			? {
					userTasks: {
						add: (title: string, options?: { note?: string; acceptance?: UserTaskAcceptance }) =>
							userTasks.add(title, options?.note, options?.acceptance),
						hand: (id: string, sessionId?: string) => userTasks.hand(id, sessionId ?? deps.chat.getSessionId() ?? undefined),
						edit: (id: string, patch: UserTaskEdit) => userTasks.edit(id, patch),
						reorder: (id: string, placement: UserTaskPlacement) => userTasks.reorder(id, placement),
						block: (id: string, reason: string) => userTasks.block(id, reason),
						unblock: (id: string) => userTasks.unblock(id),
						done: (id: string) => userTasks.done(id),
						drop: (id: string) => userTasks.drop(id),
						currentSessionId: () => deps.chat.getSessionId(),
					},
				}
			: {}),
		openMemory: deps.openMemory,
		seedTaskMemory: () => {
			const result = deps.seedTaskMemory?.() ?? { status: "not-found" as const };
			deps.refreshFooter();
			deps.requestRender();
			return result;
		},
		...(deps.openBoard ? { openBoard: deps.openBoard } : {}),
		...(deps.openWeb ? { openWeb: deps.openWeb } : {}),
		openView: deps.openView,
		...(deps.attach ? { attach: deps.attach } : {}),
		...(deps.voice ? { voice: deps.voice } : {}),
		...(deps.jobs ? { jobs: deps.jobs } : {}),
		setThinkingLevel: (level) => {
			const settings = deps.getSettings?.();
			if (!settings || !deps.onSetThinkingLevel) return { status: "unavailable" };
			const thinking = resolveThinkingCapability(deps.providers, settings);
			// The connection's own supported set is the authority, and its labels are
			// what the settings row and footer already show, so `/thinking on` works
			// on an on-off model exactly as picking `on` in settings does.
			const supported = thinking?.supportedLevels ?? (["off"] as ReadonlyArray<ThinkingLevel>);
			const labelFor = (candidate: ThinkingLevel): string =>
				thinkingLevelDisplayWord(thinking?.mechanism ?? null, candidate);
			const requested = level.trim().toLowerCase();
			// Model labels (on, forced) match only this model's own levels; the fallback takes
			// plain level names, which run through the same clamp a chat.thinkingLevel setting
			// does (high on a model without high runs as xhigh, CLI-P29).
			const listed = supported.find((candidate) => candidate === requested || labelFor(candidate) === requested);
			const match = listed ?? THINKING_LEVELS.find((candidate) => candidate === requested);
			// A model whose thinking cannot be switched (none, always-on) takes only its own level.
			const fixed = !thinking || thinking.mechanism === "none" || thinking.mechanism === "always-on";
			if (!match || (fixed && listed === undefined)) {
				return { status: "unsupported", level, supported: supported.map(labelFor) };
			}
			// Session scope, like Alt+O: onSetThinkingLevel writes the level
			// through to settings.yaml as the new default, which a slash command
			// has no mandate to do.
			const currentMain = mainRoute(settings);
			if (currentMain !== null) {
				setRoute(
					"session",
					"main",
					formatRouteTarget({ connection: currentMain.connection, model: currentMain.model, thinkingLevel: match }),
				);
			} else {
				deps.onSetThinkingLevel(match, "session", "slash-command");
			}
			deps.refreshFooter();
			const resolved = resolveModelRuntimeCapabilitiesForProviders(
				deps.providers,
				currentMain?.connection ?? null,
				currentMain?.model ?? null,
				match,
			);
			const applied = resolved?.thinking;
			const note = applied ? thinkingNoteWords({ ...applied, model: resolved.modelId }) : null;
			return {
				status: "applied",
				level: match,
				display: applied ? applied.display : labelFor(match),
				...(note !== null ? { note } : {}),
			};
		},
		thinkingLevelChoices: () => {
			const settings = deps.getSettings?.();
			if (!settings) return [];
			const thinking = resolveThinkingCapability(deps.providers, settings);
			return (thinking?.supportedLevels ?? (["off"] as ReadonlyArray<ThinkingLevel>)).map((value) => ({
				value,
				label: thinkingLevelDisplayWord(thinking?.mechanism ?? null, value),
			}));
		},
		openThinkingPicker: () => {
			const choices = context.thinkingLevelChoices?.() ?? [];
			if (choices.length === 0) {
				appendCommandNotice("error", "thinking level cannot be set right now");
				return;
			}
			const pick = (level: string): void => {
				dispatchSlashCommand({ kind: "thinking-set", level }, context);
			};
			if (deps.openThinkingLevel) {
				const settings = deps.getSettings?.();
				// The level that runs, so a setting the model cannot carry (`low` on an off-only model) still marks a row.
				const current = settings
					? (resolveThinkingCapability(deps.providers, settings)?.effectiveLevel ??
						mainRoute(settings)?.thinkingLevel ??
						"off")
					: undefined;
				deps.openThinkingLevel(choices, current, pick);
				return;
			}
			void deps
				.openAskUser([
					{
						question: "Choose the thinking level for this chat.",
						header: "Thinking",
						options: choices.map(({ label }) => ({ label })),
						fixedChoices: true,
					},
				])
				.then((result) => {
					const answer = result.cancelled ? undefined : result.answers[0]?.answer;
					const selected = choices.find(({ label }) => label === answer);
					if (selected) pick(selected.value);
				});
		},
		openModel: deps.openModel,
		...(deps.openRoutes ? { openRoutes: deps.openRoutes } : {}),
		providers: deps.providers,
		getChatConnection: () => {
			const settings = deps.getSettings?.();
			return settings ? (mainRoute(settings)?.connection ?? null) : null;
		},
		getChatModel: () => {
			const settings = deps.getSettings?.();
			return settings ? (mainRoute(settings)?.model ?? null) : null;
		},
		getRouting: () => deps.getSettings?.(),
		applyPreset: (name) => {
			const settings = deps.getSettings?.();
			if (!settings) return false;
			setRoute("session", "use", name);
			deps.requestRender();
			return true;
		},
		getAutonomy: () => deps.getSettings?.().safety.autonomy ?? "default",
		applyModelRef: (ref) => {
			// Session scope only: a mid-conversation swap that rewrote settings.yaml
			// could bring the next launch up on a dead endpoint (smoke pass 2, G3).
			// Saving goes through the picker's `s` card.
			if (deps.applyModelSession) {
				deps.applyModelSession(ref);
				return "reported";
			}
			deps.onSelectModel?.({ connection: ref.connection, model: ref.model }, "session", "slash-command");
			if (ref.thinkingLevel) deps.onSetThinkingLevel?.(ref.thinkingLevel, "session", "slash-command");
			deps.requestRender();
			return "applied";
		},
		openSettings: deps.openSettings,
		renameSession: (name) => {
			const session = deps.session;
			if (!session) {
				appendCommandNotice("error", "[/rename] session contract unavailable");
				return;
			}
			void renameCurrentSession(
				{
					session,
					bus: deps.bus,
					entries: () => {
						const id = session.current()?.id;
						return id ? deps.readStructuredEntries(id) : [];
					},
					leaf: () => session.current()?.pinnedLeafTurnId ?? undefined,
					...(deps.openTransientAskUser ? { confirm: deps.openTransientAskUser } : {}),
					notice: appendCommandNotice,
					refresh: () => {
						deps.refreshFooter();
						deps.requestRender();
					},
				},
				name,
			);
		},
		openResume: deps.openResume,
		startNewSession: deps.startNewSession,
		openTree: deps.openTree,
		...(deps.openRewind ? { openRewind: deps.openRewind } : {}),
		openMessagePicker: deps.openMessagePicker,
		openHelp: deps.openHelp,
		...(deps.openTour ? { openTour: deps.openTour } : {}),
		...(deps.openWhatsNew ? { openWhatsNew: deps.openWhatsNew } : {}),
		openExtensions: deps.openExtensions,
		...(deps.reloadExtensions ? { reloadExtensions: deps.reloadExtensions } : {}),
		...(deps.reloadPlugins ? { reloadPlugins: deps.reloadPlugins } : {}),
		...(deps.mcpStatuses ? { mcpStatuses: deps.mcpStatuses } : {}),
		...(deps.reloadClasses ? { reloadClasses: deps.reloadClasses } : {}),
		...(deps.restart ? { restart: deps.restart } : {}),
		...(deps.moveFolder ? { moveFolder: deps.moveFolder } : {}),
		...(deps.openProjectTrust ? { openProjectTrust: deps.openProjectTrust } : {}),
		...(deps.openInterop ? { openInterop: deps.openInterop } : {}),
		...(deps.interop ? { interop: deps.interop } : {}),
		setEditorText: (text) => {
			deps.setEditorText(text);
			deps.requestRender();
		},
		runHandoffRecovery: (handoffId, action) => {
			if (!deps.onRecoverHandoff) {
				appendCommandNotice("error", "[/context recover] native handoff recovery is unavailable");
				return;
			}
			void deps
				.onRecoverHandoff(handoffId, action)
				.catch((error) =>
					appendCommandNotice("error", `[/context recover] ${error instanceof Error ? error.message : String(error)}`),
				);
		},
		runContextWiki: (query, action) => {
			const workspaceCwd = cwd();
			const dispatchedSessionId = deps.chat.getSessionId();
			const dispatchedMetaId = deps.session?.current()?.id ?? null;
			const isStaleSession = (): boolean =>
				deps.chat.getSessionId() !== dispatchedSessionId || (deps.session?.current()?.id ?? null) !== dispatchedMetaId;
			const runCommand = scope.runContextWikiCommand ?? deps.runContextWikiCommand;
			if (runCommand) {
				void runCommand(workspaceCwd, query, action, {
					notice: (level, text) => {
						if (isStaleSession()) return;
						appendCommandNotice(level, text);
					},
				})
					.then((result) => {
						if (isStaleSession()) return;
						if (result.level === "error" || result.level === "warn" || result.level === "success") {
							appendCommandNotice(result.level, result.text);
							return;
						}
						const lines = result.text.split("\n");
						if (lines.length === 0 || (lines.length === 1 && lines[0] === "")) return;
						deps.chatPanel.appendReplayBlock((width) => {
							const safeWidth = Math.max(1, width);
							return lines.flatMap((line) => wrapTextWithAnsi(line, safeWidth));
						});
						deps.requestRender();
					})
					.catch((error: unknown) => {
						if (isStaleSession()) return;
						appendCommandNotice("error", `[/context wiki] ${error instanceof Error ? error.message : String(error)}`);
					});
				return;
			}
			if (action && action.kind !== "read") {
				appendCommandNotice("error", "[/context wiki] wiki actions are not wired in this session");
				return;
			}
			const effectiveQuery = action?.kind === "read" ? (action.query ?? query) : query;
			void readWikiSnapshot(workspaceCwd)
				.then((snapshot) => {
					if (isStaleSession()) return;
					const lines = formatWikiRead(snapshot, effectiveQuery);
					if (lines.length === 0) return;
					deps.chatPanel.appendReplayBlock((width) => {
						const safeWidth = Math.max(1, width);
						return lines.flatMap((line) => wrapTextWithAnsi(line, safeWidth));
					});
					deps.requestRender();
				})
				.catch((error: unknown) => {
					if (isStaleSession()) return;
					appendCommandNotice("error", `[/context wiki] ${error instanceof Error ? error.message : String(error)}`);
				});
		},
		runCompact: (instructions) => {
			runCompactWithNotice(deps.onCompact, appendCommandNotice, instructions);
		},
		...createSlashOperations(scope),
	};
	return context;
}
