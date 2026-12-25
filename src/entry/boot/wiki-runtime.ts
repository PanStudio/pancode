// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas

import { modelWikiGenerate } from "../../cli/wiki-generate.js";
import type { PancodeSettings } from "../../core/config.js";
import { createContextOperation } from "../../core/context-operation.js";
import { routeOf } from "../../core/route-layers.js";
import type { RoleSpec } from "../../core/routes.js";
import type { TelemetryHub } from "../../core/telemetry/hub.js";
import type { getTerminationCoordinator } from "../../core/termination.js";
import { wikiRunReason } from "../../core/views/context-work.js";
import type { NoticeLevel } from "../../core/views/notice-words.js";
import {
	computeWikiPreflight,
	createWikiIdleUpdater,
	formatWikiPreflight,
	formatWikiRead,
	readWikiSnapshot,
	runWikiGenerate,
	WIKI_IDLE_BATCH_PAGES,
	type WikiIdleUpdater,
} from "../../domains/context/index.js";
import type { DispatchContract } from "../../domains/dispatch/contract.js";
import type { ProvidersContract } from "../../domains/providers/index.js";
import type { SessionContract } from "../../domains/session/contract.js";
import type { DecisionBoardStore } from "../../domains/session/decision-board.js";
import type { DecisionLedgerEntry } from "../../domains/session/entries.js";
import type { ContextWikiAction } from "../../session-control/slash-command-types.js";

export interface WikiCommandResult {
	level: NoticeLevel;
	text: string;
}

export interface WikiCommandIo {
	notice?: (level: NoticeLevel, text: string) => void;
}

export interface WikiRuntimeDeps {
	cwd: () => string;
	headless: boolean;
	bus: TelemetryHub;
	dispatch: DispatchContract;
	providers: ProvidersContract;
	getSettings: () => Readonly<PancodeSettings>;
	isForegroundActive: () => boolean;
	getSessionId?: () => string | null;
	getDecisionBoard?: () => ReadonlyArray<DecisionLedgerEntry>;
	onNotice?: (level: NoticeLevel, text: string) => void;
}

export interface WikiRuntimeController {
	runCommand(cwd: string, query?: string, action?: ContextWikiAction, io?: WikiCommandIo): Promise<WikiCommandResult>;
	idle: WikiIdleUpdater;
	/**
	 * Stops the run `operationId` names. It outlives the command that started it, so nothing else can. False for any
	 * other id and for none: a stop that names no operation is for the turn, which a wiki run goes on beside.
	 */
	cancelOperation(operationId: string | undefined): boolean;
	stop(): void;
}

const PREFLIGHT_CONTROL_HINTS: ReadonlyArray<string> = [
	"controls: /context wiki stop (pause) | /context wiki continue (resume)",
];

const SIDE_ROUTE_ROLE: RoleSpec = {
	id: "side",
	group: "side",
	wants: "fast",
	verbs: ["chat"],
	tools: false,
	images: false,
	fallsBackToMain: false,
};

function buildConfirmCommand(action: Exclude<ContextWikiAction, { kind: "read" | "stop" }>): string {
	const parts = ["/context", "wiki", action.kind];
	if (action.kind === "generate" && action.depth !== undefined) {
		parts.push("--depth", action.depth);
	}
	if (action.maxPages !== undefined) {
		parts.push("--pages", String(action.maxPages));
	}
	parts.push("--confirm");
	return parts.join(" ");
}

function previewFingerprint(
	action: Exclude<ContextWikiAction, { kind: "read" | "stop" }>,
	preview: {
		pagesToWrite: number;
		maxPagesToWrite: number;
		routeLabel: string;
		likelyCost: string;
		pagePaths: readonly string[];
	},
): string {
	const depth = action.kind === "generate" ? (action.depth ?? "auto") : "";
	const maxPages = action.maxPages !== undefined ? String(action.maxPages) : "";
	return [
		action.kind,
		depth,
		maxPages,
		String(preview.pagesToWrite),
		String(preview.maxPagesToWrite),
		preview.routeLabel,
		preview.likelyCost,
		preview.pagePaths.join(","),
	].join("\0");
}

function createWikiRuntimeController(deps: WikiRuntimeDeps): WikiRuntimeController {
	let activeInteractive: { readonly controller: AbortController; readonly operationId: string } | null = null;
	const lastPreviewFingerprint = new Map<string, string>();

	const idle = createWikiIdleUpdater({
		cwd: deps.cwd(),
		enabled: () => !deps.headless && deps.getSettings().context.wiki.autoUpdate === true,
		isForegroundActive: deps.isForegroundActive,
		isInteractiveWikiActive: () => activeInteractive !== null,
		hasSideRoute: () => {
			const resolution = routeOf(deps.getSettings(), SIDE_ROUTE_ROLE);
			return resolution.status !== "off" && resolution.targets.length > 0;
		},
		runBatch: async (signal, maxPages) => {
			const workspaceCwd = deps.cwd();
			const batchPages = maxPages > 0 ? maxPages : WIKI_IDLE_BATCH_PAGES;
			const preview = computeWikiPreflight({
				cwd: workspaceCwd,
				action: "update",
				settings: deps.getSettings(),
				providers: deps.providers,
				maxPages: batchPages,
				concurrency: 1,
				route: { useSideRoute: true },
			});
			const onlyPages = preview.pagePaths.slice(0, batchPages);
			if (preview.status !== "ready" || preview.pagesToWrite === 0 || onlyPages.length === 0) return;
			const decisions = deps.getDecisionBoard?.();
			const result = await runWikiGenerate({
				cwd: workspaceCwd,
				mode: "update",
				maxPages: batchPages,
				onlyPages,
				signal,
				model: preview.model ?? preview.routeLabel,
				...(decisions !== undefined ? { decisions } : {}),
				generate: modelWikiGenerate({
					dispatch: deps.dispatch,
					route: {
						useSideRoute: true,
						...(preview.connectionId !== null ? { connection: preview.connectionId } : {}),
						...(preview.model !== null ? { model: preview.model } : {}),
					},
					signal,
				}),
			});
			const refreshed = result.writtenThisRun ?? 0;
			if (!signal.aborted && result.status === "generated" && refreshed > 0) {
				deps.onNotice?.(
					"info",
					`Idle wiki update refreshed ${refreshed} page${refreshed === 1 ? "" : "s"} on the side route.`,
				);
			}
		},
	});

	const runCommand: WikiRuntimeController["runCommand"] = async (cwd, query, action, io) => {
		if (!action || action.kind === "read") {
			const effectiveQuery = action?.kind === "read" ? (action.query ?? query) : query;
			const snapshot = await readWikiSnapshot(cwd);
			return { level: "info", text: formatWikiRead(snapshot, effectiveQuery).join("\n") };
		}

		if (action.kind === "stop") {
			if (activeInteractive !== null) {
				activeInteractive.controller.abort();
				return {
					level: "info",
					text: "Stopping active wiki run; completed pages remain checkpointed. Use /context wiki continue to resume.",
				};
			}
			return { level: "info", text: "No active wiki run to stop." };
		}

		const preview = computeWikiPreflight({
			cwd,
			action: action.kind,
			settings: deps.getSettings(),
			providers: deps.providers,
			concurrency: 1,
			...(action.kind === "generate" && action.depth !== undefined ? { depth: action.depth } : {}),
			...(action.kind === "continue" ? { retryPending: true } : {}),
			...(action.maxPages !== undefined ? { maxPages: action.maxPages } : {}),
		});
		const fingerprint = previewFingerprint(action, preview);

		if (!action.confirm) {
			if (preview.status === "ready") lastPreviewFingerprint.set(cwd, fingerprint);
			else lastPreviewFingerprint.delete(cwd);
			const text = formatWikiPreflight(preview, {
				confirmCommand: buildConfirmCommand(action),
				controlHints: PREFLIGHT_CONTROL_HINTS,
			});
			return { level: "info", text };
		}

		if (preview.status !== "ready") {
			lastPreviewFingerprint.delete(cwd);
			return { level: "info", text: formatWikiPreflight(preview) };
		}

		if (lastPreviewFingerprint.get(cwd) !== fingerprint) {
			lastPreviewFingerprint.set(cwd, fingerprint);
			const previewText = formatWikiPreflight(preview, {
				confirmCommand: buildConfirmCommand(action),
				controlHints: PREFLIGHT_CONTROL_HINTS,
			});
			return {
				level: "info",
				text: `Preview required (or workload/route changed since last preview). Review this estimate and run the confirm command to start:\n${previewText}`,
			};
		}

		if (activeInteractive !== null) {
			return {
				level: "warn",
				text: "A wiki run is already in progress. Use /context wiki stop to pause it.",
			};
		}

		lastPreviewFingerprint.delete(cwd);
		idle.notifyForegroundStart();

		const controller = new AbortController();
		const notify = (level: NoticeLevel, text: string): void => {
			if (io?.notice) io.notice(level, text);
			else deps.onNotice?.(level, text);
		};
		const operation = createContextOperation(
			{
				kind: "context-refresh",
				sessionId: deps.getSessionId?.() ?? null,
				cwd,
				origin: "operator",
				reason: wikiRunReason(action.kind),
			},
			(event) => deps.bus.emit("context.activity_changed", event),
		);
		activeInteractive = { controller, operationId: operation.operation.id };
		operation.progress({
			phase: "generate",
			status: "started",
			message: `Starting wiki ${action.kind} (${preview.pagesToWrite} page${preview.pagesToWrite === 1 ? "" : "s"})`,
		});

		const mode = action.kind === "generate" ? "init" : "update";
		const scopedOnlyPages =
			action.kind === "update" || action.kind === "continue"
				? preview.pagePaths.slice(0, preview.pagesToWrite)
				: undefined;
		const decisions = deps.getDecisionBoard?.();
		const route = {
			...(preview.connectionId !== null ? { connection: preview.connectionId } : {}),
			...(preview.model !== null ? { model: preview.model } : {}),
		};

		void runWikiGenerate({
			cwd,
			mode,
			...(action.kind === "generate" && action.depth !== undefined ? { depth: action.depth } : {}),
			...(action.kind === "continue" ? { retryPending: true } : {}),
			...(scopedOnlyPages ? { onlyPages: scopedOnlyPages } : {}),
			...(action.maxPages !== undefined ? { maxPages: action.maxPages } : {}),
			...(decisions !== undefined ? { decisions } : {}),
			signal: controller.signal,
			model: preview.model ?? preview.routeLabel,
			generate: modelWikiGenerate({
				dispatch: deps.dispatch,
				route,
				signal: controller.signal,
			}),
			onProgress: (event) => {
				operation.progress(event);
			},
		})
			.then(
				(result) => {
					if (result.stopped || controller.signal.aborted) {
						const msg = `Wiki run stopped: ${result.pages} page(s) checkpointed in staging, ${result.pending ?? 0} pending. Use /context wiki continue to resume.`;
						operation.finish("cancelled", msg, { notice: msg });
						notify("info", msg);
						return;
					}
					if (result.status === "failed") {
						const detail = result.problems && result.problems.length > 0 ? `: ${result.problems.join("; ")}` : "";
						const msg = `Wiki ${action.kind} failed${detail}`;
						operation.finish("failed", msg, { notice: msg });
						notify("error", msg);
						return;
					}
					if (result.status === "noop") {
						const pending = result.pending ?? 0;
						const msg =
							pending > 0
								? `Wiki ${action.kind} finished with no new pages written (${pending} page${pending === 1 ? "" : "s"} still pending; use /context wiki continue).`
								: `Wiki ${action.kind} complete: all ${result.pages} page${result.pages === 1 ? "" : "s"} already current.`;
						operation.finish("unchanged", msg, { notice: msg });
						notify("info", msg);
						return;
					}
					const pendingSuffix =
						result.pending && result.pending > 0 ? ` (${result.pending} pending; use /context wiki continue)` : "";
					const msg = `Wiki ${action.kind} complete: ${result.pages} page${result.pages === 1 ? "" : "s"} published${pendingSuffix}.`;
					operation.finish("completed", msg, { notice: msg });
					notify("success", msg);
				},
				(error: unknown) => {
					if (controller.signal.aborted) {
						const msg = "Wiki run stopped; completed pages remain checkpointed. Use /context wiki continue to resume.";
						operation.finish("cancelled", msg, { notice: msg });
						notify("info", msg);
						return;
					}
					const msg = `Wiki ${action.kind} failed: ${error instanceof Error ? error.message : String(error)}`;
					operation.finish("failed", msg, { notice: msg });
					notify("error", msg);
				},
			)
			.finally(() => {
				if (activeInteractive?.controller === controller) activeInteractive = null;
			});

		const summary = formatWikiPreflight(preview);
		return {
			level: "info",
			text: `${summary}\nWiki run started in the background. Use /context wiki stop to pause at any time.`,
		};
	};

	return {
		runCommand,
		idle,
		cancelOperation(operationId): boolean {
			if (activeInteractive === null || activeInteractive.operationId !== operationId) return false;
			activeInteractive.controller.abort();
			return true;
		},
		stop(): void {
			activeInteractive?.controller.abort();
			activeInteractive = null;
			idle.stop();
		},
	};
}

export interface BootWikiRuntimeInput {
	bootStderr: (text: string) => void;
	bus: TelemetryHub;
	cells: { deferredWatchdogNoticeSink: ((text: string) => void) | null };
	decisionBoard: Pick<DecisionBoardStore, "snapshot">;
	dispatch: DispatchContract;
	getCurrentSettings: () => Readonly<PancodeSettings>;
	options: { headless?: unknown };
	providers: ProvidersContract;
	session: Pick<SessionContract, "current"> | undefined;
	termination: Pick<ReturnType<typeof getTerminationCoordinator>, "onDrain">;
}

export interface BootWikiRuntimeChat {
	isStreaming(): boolean;
	onEvent(listener: (event: { type: string }) => void): () => void;
}

export function wireBootWikiRuntime(input: BootWikiRuntimeInput, chat: BootWikiRuntimeChat): WikiRuntimeController {
	const wikiRuntime = createWikiRuntimeController({
		cwd: () => process.cwd(),
		headless: input.options.headless !== undefined,
		bus: input.bus,
		dispatch: input.dispatch,
		providers: input.providers,
		getSettings: input.getCurrentSettings,
		isForegroundActive: () => chat.isStreaming(),
		getSessionId: () => input.session?.current()?.id ?? null,
		getDecisionBoard: () => input.decisionBoard.snapshot(),
		onNotice: (_level, text) => {
			if (input.cells.deferredWatchdogNoticeSink) input.cells.deferredWatchdogNoticeSink(text);
			else input.bootStderr(`${text}\n`);
		},
	});
	const unsubscribeWikiChat = chat.onEvent((event) => {
		if (event.type === "turn_start") wikiRuntime.idle.notifyForegroundStart();
		else if (event.type === "turn_end") wikiRuntime.idle.wake();
	});
	const unsubscribeWikiLanding = input.bus.subscribe("context.wiki_landing_offer", () => {
		wikiRuntime.idle.wake();
	});
	input.termination.onDrain(() => {
		unsubscribeWikiChat();
		unsubscribeWikiLanding();
		wikiRuntime.stop();
	});
	return wikiRuntime;
}
