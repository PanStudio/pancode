// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import type { PancodeSettings } from "../../core/config.js";
import { THINKING_LEVELS, type ThinkingLevel } from "../../core/defaults.js";
import { modelRouteRefusalOf } from "../../core/response-model-id.js";
import { planResumedRouting, type ResumedRoute, type RoutingPatch } from "../../core/session-routing.js";
import type { SessionContract } from "./contract.js";
import type { SessionEntry } from "./entries.js";

/**
 * The route a session last ran on, read from its own ledger: the header's
 * connection and model, then every `modelChange` and `thinkingLevelChange` row in
 * file order, so the newest one wins. File order rather than the active path
 * because the question is which model the session most recently used, and a
 * `/tree` switch does not change that.
 *
 * A session without a thinking row leaves that field unset so the caller can
 * use the configured default (AUD-3 finding 2).
 * A row whose selection the route clamped (bt-37) also yields that selection.
 */
export function resumedSessionRoute(
	meta: { connection: string | null; model: string | null },
	entries: ReadonlyArray<SessionEntry>,
): ResumedRoute {
	let connection = meta.connection ?? null;
	let model = meta.model ?? null;
	let thinkingLevel: ThinkingLevel | undefined;
	let thinkingSelection: ThinkingLevel | undefined;
	for (const entry of entries) {
		if (entry.kind === "modelChange") {
			if (entry.connection.length === 0 || entry.modelId.length === 0) continue;
			connection = entry.connection;
			model = entry.modelId;
			continue;
		}
		if (entry.kind === "thinkingLevelChange") {
			const level = THINKING_LEVELS.find((candidate) => candidate === entry.thinkingLevel);
			if (level === undefined) continue;
			thinkingLevel = level;
			thinkingSelection = THINKING_LEVELS.find((candidate) => candidate === entry.requestedThinkingLevel);
		}
	}
	if (thinkingLevel === undefined) return { connection, model };
	return thinkingSelection === undefined
		? { connection, model, thinkingLevel }
		: { connection, model, thinkingLevel, thinkingSelection };
}

/** What restoring a resumed session's route reads and writes; the composition root supplies each. */
export interface ResumedRouteRestorePorts {
	session: Pick<SessionContract, "current" | "readEntries" | "leafId" | "appendEntry"> | null;
	/** The live effective settings, re-read after `applyPatch`. */
	currentSettings(): Readonly<PancodeSettings>;
	/** The configured thinking level a ledger without a thinking row falls back to. */
	defaultThinkingLevel(): ThinkingLevel;
	/** Apply a session-scoped routing patch to the live route. */
	applyPatch(patch: RoutingPatch): void;
	/** Record the live thinking level on the session ledger. */
	persistThinkingLevel(): void;
	/** Configured user chat route, used only to name the fallback option in startup notices. */
	configuredChatRoute?(): { connection: string | null; model: string | null };
	/** True when the connection's live guard reports `modelId` as `not-offered`. */
	isModelNotOffered?(connectionId: string, modelId: string): boolean;
}

function resumedModelFixAdvice(
	effective: { connection: string; model: string },
	configured: { connection: string | null; model: string | null } | undefined,
): string {
	const altModel = configured?.model?.trim();
	const altConn = configured?.connection?.trim();
	if (altModel && (altModel !== effective.model || (altConn && altConn !== effective.connection))) {
		const label = altConn && altConn !== effective.connection ? `${altConn}/${altModel}` : altModel;
		return `pick another model with /model (configured chat model: ${label})`;
	}
	return "pick another model with /model";
}

function resumedModelWarning(
	entries: ReadonlyArray<SessionEntry>,
	effective: { connection?: string | null; model?: string | null },
	configured: { connection: string | null; model: string | null } | undefined,
	isModelNotOffered: ((connectionId: string, modelId: string) => boolean) | undefined,
): string | null {
	const connection = effective.connection?.trim();
	const model = effective.model?.trim();
	if (!connection || !model) return null;
	const fix = resumedModelFixAdvice({ connection, model }, configured);
	for (let i = entries.length - 1; i >= 0; i -= 1) {
		const entry = entries[i];
		if (entry === undefined) continue;
		if (entry.kind === "modelChange") {
			if (entry.connection !== connection || entry.modelId !== model) break;
			continue;
		}
		if (entry.kind !== "message" || entry.role !== "assistant") continue;
		const payload =
			entry.payload !== null && typeof entry.payload === "object"
				? (entry.payload as {
						errorMessage?: unknown;
						model?: unknown;
						stopReason?: unknown;
						failure?: { invoked?: unknown; stage?: unknown };
						failureRoute?: { connectionId?: unknown };
					})
				: null;
		const refusal = modelRouteRefusalOf(entry.payload);
		if (refusal !== null) {
			if (refusal.code === "model_unavailable" && refusal.connection === connection && refusal.requested === model) {
				return `resumed session kept model '${model}' on connection '${connection}', which previously failed (no model ${refusal.requested} on connection ${refusal.connection}); ${fix}.`;
			}
			if (refusal.code === "served_model_mismatch" && refusal.requested === model) {
				return `resumed session kept model '${model}' on connection '${connection}', which previously failed (provider served ${refusal.served} instead of ${refusal.requested}); ${fix}.`;
			}
			continue;
		}
		if (
			payload !== null &&
			payload.stopReason === "error" &&
			payload.model === model &&
			(payload.failureRoute?.connectionId === undefined || payload.failureRoute.connectionId === connection) &&
			typeof payload.errorMessage === "string"
		) {
			const noModelPrefix = `no model ${model} on connection ${connection}`;
			if (payload.errorMessage.startsWith(noModelPrefix)) {
				return `resumed session kept model '${model}' on connection '${connection}', which previously failed (${noModelPrefix}); ${fix}.`;
			}
			const mismatch = /^requested ([^,]+), provider served ([^;.]+)/u.exec(payload.errorMessage);
			if (mismatch !== null && mismatch[1] === model) {
				return `resumed session kept model '${model}' on connection '${connection}', which previously failed (provider served ${mismatch[2]} instead of ${model}); ${fix}.`;
			}
		}
		if (payload !== null && (typeof payload.errorMessage !== "string" || payload.errorMessage.length === 0)) break;
	}
	if (isModelNotOffered?.(connection, model) === true) {
		return `resumed session kept model '${model}' on connection '${connection}', which is absent from ${connection}'s listed model catalog; ${fix}.`;
	}
	return null;
}

/**
 * Put the live route back on the one the current, just-resumed session last
 * ran on (planResumedRouting), at session scope: settings.yaml keeps
 * whatever default some session saved, possibly in another project. When
 * the session is going to run on a different route anyway (an explicit CLI
 * flag, a recorded connection that is gone), record that route immediately so
 * the next resume keeps the accepted choice (AUD-3 findings 2 and 3).
 * Returns the operator notice, if any; the caller knows where it can go.
 */
export function restoreResumedSessionRoute(
	ports: ResumedRouteRestorePorts,
	pinned?: { route?: boolean; thinking?: boolean },
): string | null {
	const session = ports.session;
	const meta = session?.current();
	if (!session || !meta) return null;
	let entries: ReadonlyArray<SessionEntry>;
	let recorded: ResumedRoute;
	try {
		entries = session.readEntries();
		recorded = resumedSessionRoute(meta, entries);
	} catch {
		// An unreadable ledger has no route to offer; the session keeps the
		// current one, which is what resume did before it looked.
		return null;
	}
	const plan = planResumedRouting(recorded, ports.currentSettings(), pinned, ports.defaultThinkingLevel());
	if (plan.patch) ports.applyPatch(plan.patch);
	const settings = ports.currentSettings();
	const effective = settings.chat;
	const parentTurnId = (() => {
		try {
			return session.leafId(meta.id);
		} catch {
			return null;
		}
	})();
	try {
		const runtimeId = effective.connection
			? (settings.connections.find((entry) => entry.id === effective.connection)?.runtime ?? null)
			: null;
		if (
			effective.connection &&
			effective.model &&
			runtimeId &&
			(effective.connection !== recorded.connection || effective.model !== recorded.model)
		) {
			session.appendEntry({
				kind: "modelChange",
				parentTurnId,
				provider: runtimeId,
				modelId: effective.model,
				connection: effective.connection,
			});
		}
		ports.persistThinkingLevel();
	} catch {
		// Best effort, like the chat loop's own markers: a lost row only means
		// the next resume restores the older route.
	}
	if (plan.notice !== null) return plan.notice;
	return resumedModelWarning(entries, effective, ports.configuredChatRoute?.(), ports.isModelNotOffered);
}
