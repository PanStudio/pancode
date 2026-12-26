// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
/**
 * Pure presentation projections over `HarnessFactsSnapshot`.
 *
 * Every glyph, theme token, width calculation, spinner frame, and English chrome phrase
 * lives here (beside the footer renderers), keeping `src/interactive/harness-facts.ts`
 * strictly data-only.
 */

import { dataClassOf } from "../../core/data-class.js";
import { dataClassWord } from "../../core/views/data-class-words.js";
import type { HarnessFactsSnapshot, HarnessRouteReadinessData, HarnessThinkingFacts } from "../harness-facts.js";
import { animationStep } from "../theme/index.js";
import { thinkingNoteWords } from "../thinking-note.js";
import type { ThinkingRailFacts } from "./context-rail.js";
import type { FooterDashboardRenderState } from "./dashboard.js";
import type { ExtensionFact } from "./extension-facts.js";
import { routeFirstOutput, silenceNoteForms } from "./silence-note.js";
import { footerTelemetry } from "./spend.js";

export interface FooterRenderUiContext {
	readonly now: number;
	readonly readiness?: HarnessRouteReadinessData | null;
	readonly extensionFacts?: ReadonlyArray<ExtensionFact>;
	readonly workspaceLine?: string | null;
}

export function projectThinkingRail(facts: HarnessThinkingFacts): ThinkingRailFacts {
	if (facts.alwaysThinks) {
		return { label: "on", note: "this model always thinks" };
	}
	if (facts.unprobed) {
		return { label: facts.requestedLevel };
	}
	const capability = facts.capability;
	const note =
		capability && facts.resolvedModelId !== null
			? thinkingNoteWords({ ...capability, model: facts.resolvedModelId })
			: null;
	return {
		label:
			note !== null && capability
				? capability.display
				: capability?.mechanism === "none"
					? "unavailable"
					: (capability?.display ?? facts.requestedLevel),
		...(note !== null ? { note } : {}),
		...(capability?.mechanism === "none" && (note === null || facts.isDefaultRequest || facts.noteDelivered)
			? { quiet: true }
			: {}),
	};
}

/** Project one immutable data-only `HarnessFactsSnapshot` plus footer UI state into `FooterDashboardRenderState`. */
export function projectFooterRenderState(
	snapshot: HarnessFactsSnapshot,
	ui: FooterRenderUiContext,
): FooterDashboardRenderState {
	const { route, autonomy, activity, context, work, telemetry, workspace, notices } = snapshot;
	const frame = animationStep(ui.now);
	const routeDataClassWord =
		route.connectionStatus?.connection !== undefined
			? dataClassWord(
					dataClassOf(route.connectionStatus.connection, route.effectiveModelId ?? null, route.runtimeTier ?? undefined),
				)
			: undefined;
	const silenceNotes = activity.hasStatusProducer
		? silenceNoteForms(
				activity.status,
				ui.now,
				snapshot.retrySettings,
				() => routeFirstOutput(telemetry.view, route.connectionId, route.modelId),
				route.runtimeTier,
			)
		: null;
	return {
		...(ui.extensionFacts && ui.extensionFacts.length > 0 ? { extensionFacts: ui.extensionFacts } : {}),
		...(ui.workspaceLine ? { workspaceLine: ui.workspaceLine } : {}),
		updateHint: snapshot.extensions.lifecycleHint,
		quota: telemetry.quota,
		...(route.runtimeId && route.wireModelId
			? {
					quotaRoute: {
						runtimeId: route.runtimeId,
						wireModelId: route.wireModelId,
					},
				}
			: {}),
		session: {
			name: workspace.session.name,
			connection: route.connectionId,
			autonomy: autonomy.mode,
			yoloConfinement: autonomy.yoloConfinement,
			...(autonomy.window ? { autonomyWindow: autonomy.window } : {}),
			modelId: route.modelId,
			...(routeDataClassWord !== undefined ? { dataClassWord: routeDataClassWord } : {}),
			hasSessionRoute: route.hasSessionRoute,
			leaderArmed: notices.leaderArmed,
			shutdownArmed: notices.shutdownArmed,
			...(notices.voice !== null ? { voice: notices.voice } : {}),
			duckBadge: workspace.duckBadge,
		},
		context: {
			label: null,
			used: context.used,
			contextWindow: context.contextWindow,
			ledger: context.ledger ?? null,
		},
		agent: {
			statusText: null,
			dispatchRows: work.liveRows,
			contextActivity: activity.contextActivity,
			taskBoard: work.taskBoard,
			...(work.operatorInboxWaiting ? { operatorInboxWaiting: work.operatorInboxWaiting } : {}),
		},
		silenceNotes,
		notices: notices.live,
		status: activity.status,
		dispatchRows: work.liveRows,
		lastCleanTurnSettledAt: work.lastCleanTurnSettledAt,
		telemetry: footerTelemetry(telemetry.view),
		tick: frame,
		now: ui.now,
		thinking: projectThinkingRail(snapshot.thinking),
		loops: snapshot.work.loops,
		...(ui.readiness !== undefined ? { readiness: ui.readiness } : {}),
	};
}
