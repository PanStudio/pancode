// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { readFileSync } from "node:fs";
import type { SessionLookbackMeta, SessionLookbackOrigin, SessionMeta } from "./contract.js";
import type { SessionEntry } from "./entries.js";
import { FLOW_RESTRICTION_ENTRY_TYPE, isOperatorMessage, MEMORY_OFF_ENTRY_TYPE } from "./history.js";

export type LiveSurfaceKind = "tui" | "run" | "acp";

export interface SessionLookbackContext {
	surface: LiveSurfaceKind | null | undefined;
	agentLaunched: boolean;
	lookbackEnabled: boolean;
}

export interface SessionLookbackMetaView {
	eligible: boolean;
	flowRestricted: boolean;
	parentSessionId: string | null;
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return value !== null && typeof value === "object" && !Array.isArray(value);
}

function isOperatorOrigin(origin: unknown): origin is "operator-tui" | "operator-acp" {
	return origin === "operator-tui" || origin === "operator-acp";
}

function isLookbackOrigin(origin: unknown): origin is SessionLookbackOrigin {
	return (
		origin === "operator-tui" ||
		origin === "operator-acp" ||
		origin === "headless" ||
		origin === "agent-launched" ||
		origin === "unknown"
	);
}

function resolveLookbackOrigin(
	surface: LiveSurfaceKind | null | undefined,
	agentLaunched: boolean,
): SessionLookbackOrigin {
	if (agentLaunched) return "agent-launched";
	if (surface === "tui") return "operator-tui";
	if (surface === "acp") return "operator-acp";
	if (surface === "run") return "headless";
	return "unknown";
}

function mergeLookbackOrigin(prior: SessionLookbackOrigin, current: SessionLookbackOrigin): SessionLookbackOrigin {
	if (prior === "agent-launched" || current === "agent-launched") return "agent-launched";
	if (prior === "headless" || current === "headless") return "headless";
	if (!isOperatorOrigin(current)) return current;
	if (!isOperatorOrigin(prior)) return prior;
	return prior;
}

export function sameLookbackMeta(a: SessionLookbackMeta | undefined, b: SessionLookbackMeta | undefined): boolean {
	if (a === b) return true;
	if (a === undefined || b === undefined) return false;
	return (
		a.eligibility === b.eligibility &&
		a.confirmedAtClose === b.confirmedAtClose &&
		a.flowRestricted === b.flowRestricted &&
		a.origin === b.origin
	);
}

/**
 * True only for closed, cleanly confirmed, unrestricted, operator-started sessions
 * that opted in to idle Look back. Missing `lookback` metadata (older sessions) is
 * always ineligible.
 */
export function isSessionMetaLookbackEligible(meta: unknown): boolean {
	if (!isRecord(meta)) return false;
	if (typeof meta.endedAt !== "string" || meta.endedAt.trim().length === 0) return false;
	const lookback = meta.lookback;
	if (!isRecord(lookback)) return false;
	return (
		lookback.eligibility === "opted-in" &&
		lookback.confirmedAtClose === true &&
		lookback.flowRestricted === false &&
		isOperatorOrigin(lookback.origin)
	);
}

/**
 * Reads and parses only `meta.json` (never `current.jsonl`) so idle Look back can
 * filter ineligible sessions with zero transcript bytes read.
 */
export function readSessionLookbackMeta(metaPath: string): SessionLookbackMetaView {
	let parsed: unknown;
	try {
		parsed = JSON.parse(readFileSync(metaPath, "utf8"));
	} catch {
		return { eligible: false, flowRestricted: false, parentSessionId: null };
	}
	if (!isRecord(parsed)) {
		return { eligible: false, flowRestricted: false, parentSessionId: null };
	}
	const lookback = isRecord(parsed.lookback) ? parsed.lookback : null;
	const parentSessionId =
		typeof parsed.parentSessionId === "string" && parsed.parentSessionId.trim().length > 0
			? parsed.parentSessionId
			: null;
	return {
		eligible: isSessionMetaLookbackEligible(parsed),
		flowRestricted: lookback?.flowRestricted === true,
		parentSessionId,
	};
}

export function initialSessionLookbackMeta(ctx: SessionLookbackContext): SessionLookbackMeta {
	const origin = resolveLookbackOrigin(ctx.surface, ctx.agentLaunched);
	const eligible = isOperatorOrigin(origin) && !ctx.agentLaunched && ctx.lookbackEnabled;
	return {
		eligibility: eligible ? "opted-in" : "ineligible",
		confirmedAtClose: false,
		flowRestricted: false,
		origin,
	};
}

export function reopenSessionLookbackMeta(
	prior: SessionLookbackMeta | undefined,
	ctx: SessionLookbackContext,
): SessionLookbackMeta | undefined {
	if (prior === undefined) return undefined;
	const priorOrigin = isLookbackOrigin(prior.origin) ? prior.origin : "unknown";
	const currentOrigin = resolveLookbackOrigin(ctx.surface, ctx.agentLaunched);
	const origin = mergeLookbackOrigin(priorOrigin, currentOrigin);
	const flowRestricted = prior.flowRestricted === true;
	const stillOptedIn =
		prior.eligibility === "opted-in" &&
		!flowRestricted &&
		isOperatorOrigin(origin) &&
		!ctx.agentLaunched &&
		ctx.lookbackEnabled;
	return {
		eligibility: stillOptedIn ? "opted-in" : "ineligible",
		confirmedAtClose: false,
		flowRestricted,
		origin,
	};
}

export function forkSessionLookbackMeta(
	parentMeta: Pick<SessionMeta, "lookback">,
	branchEntries: ReadonlyArray<SessionEntry>,
	ctx: SessionLookbackContext,
): SessionLookbackMeta {
	let hasFlowRestriction = false;
	let hasMemoryOff = false;
	for (const entry of branchEntries) {
		if (entry.kind !== "custom") continue;
		if (entry.customType === FLOW_RESTRICTION_ENTRY_TYPE) hasFlowRestriction = true;
		if (entry.customType === MEMORY_OFF_ENTRY_TYPE) hasMemoryOff = true;
	}
	const parentLookback = parentMeta.lookback;
	const flowRestricted = parentLookback?.flowRestricted === true || hasFlowRestriction;
	const origin = resolveLookbackOrigin(ctx.surface, ctx.agentLaunched);
	const parentOptedIn =
		parentLookback?.eligibility === "opted-in" &&
		parentLookback.flowRestricted !== true &&
		isOperatorOrigin(parentLookback.origin);
	const currentOptedIn = isOperatorOrigin(origin) && !ctx.agentLaunched && ctx.lookbackEnabled;
	const eligible = parentOptedIn && currentOptedIn && !flowRestricted && !hasMemoryOff;
	return {
		eligibility: eligible ? "opted-in" : "ineligible",
		confirmedAtClose: false,
		flowRestricted,
		origin,
	};
}

export function downgradeLookbackForUserTurn(
	prior: SessionLookbackMeta | undefined,
	ctx: Pick<SessionLookbackContext, "agentLaunched" | "lookbackEnabled">,
): SessionLookbackMeta | null {
	if (prior === undefined) return null;
	const priorOrigin = isLookbackOrigin(prior.origin) ? prior.origin : "unknown";
	const origin = ctx.agentLaunched ? "agent-launched" : priorOrigin;
	const eligibility =
		prior.eligibility === "opted-in" && !ctx.agentLaunched && ctx.lookbackEnabled ? "opted-in" : "ineligible";
	const next: SessionLookbackMeta = {
		eligibility,
		confirmedAtClose: prior.confirmedAtClose === true,
		flowRestricted: prior.flowRestricted === true,
		origin,
	};
	return sameLookbackMeta(prior, next) ? null : next;
}

export function downgradeLookbackForEntry(
	prior: SessionLookbackMeta | undefined,
	entry: { kind?: unknown; customType?: unknown },
	options?: { atRest?: boolean; endedAt?: string | null },
): SessionLookbackMeta | null {
	if (entry.kind !== "custom") return null;
	const isFlow = entry.customType === FLOW_RESTRICTION_ENTRY_TYPE;
	const isMemoryOff = entry.customType === MEMORY_OFF_ENTRY_TYPE;
	if (!isFlow && !isMemoryOff) return null;
	const priorOrigin = prior?.origin;
	const origin = isLookbackOrigin(priorOrigin) ? priorOrigin : "unknown";
	const atRest = options?.atRest === true;
	const closedAtRest = atRest && typeof options?.endedAt === "string" && options.endedAt.trim().length > 0;
	const next: SessionLookbackMeta = isFlow
		? {
				eligibility: "ineligible",
				confirmedAtClose: closedAtRest,
				flowRestricted: true,
				origin,
			}
		: {
				eligibility: "ineligible",
				confirmedAtClose: atRest ? closedAtRest : prior?.confirmedAtClose === true,
				flowRestricted: prior?.flowRestricted === true,
				origin,
			};
	return sameLookbackMeta(prior, next) ? null : next;
}

export function finalizeSessionLookbackAtClose(input: {
	meta: Pick<SessionMeta, "lookback">;
	readEntries: () => ReadonlyArray<SessionEntry>;
	context: SessionLookbackContext;
}): SessionLookbackMeta | undefined {
	const prior = input.meta.lookback;
	if (prior === undefined) return undefined;
	const priorOrigin = isLookbackOrigin(prior.origin) ? prior.origin : "unknown";
	const currentOrigin = resolveLookbackOrigin(input.context.surface, input.context.agentLaunched);
	const origin = mergeLookbackOrigin(priorOrigin, currentOrigin);
	let entries: ReadonlyArray<SessionEntry>;
	try {
		entries = input.readEntries();
	} catch {
		return {
			eligibility: "ineligible",
			confirmedAtClose: false,
			flowRestricted: true,
			origin,
		};
	}
	let hasFlowRestriction = false;
	let hasMemoryOff = false;
	let hasUserTurn = false;
	let hasOperatorTurn = false;
	for (const entry of entries) {
		if (entry.kind === "custom") {
			if (entry.customType === FLOW_RESTRICTION_ENTRY_TYPE) hasFlowRestriction = true;
			if (entry.customType === MEMORY_OFF_ENTRY_TYPE) hasMemoryOff = true;
		} else if (entry.kind === "message" && entry.role === "user") {
			hasUserTurn = true;
			if (isOperatorMessage(entry)) hasOperatorTurn = true;
		}
	}
	const hasOnlyNonOperatorTurns = hasUserTurn && !hasOperatorTurn;
	const flowRestricted = prior.flowRestricted === true || hasFlowRestriction;
	const stillOptedIn =
		prior.eligibility === "opted-in" &&
		input.context.lookbackEnabled &&
		isOperatorOrigin(origin) &&
		!input.context.agentLaunched &&
		!flowRestricted &&
		!hasMemoryOff &&
		!hasOnlyNonOperatorTurns;
	if (stillOptedIn) {
		return {
			eligibility: "opted-in",
			confirmedAtClose: hasOperatorTurn,
			flowRestricted: false,
			origin,
		};
	}
	return {
		eligibility: "ineligible",
		confirmedAtClose: true,
		flowRestricted,
		origin,
	};
}
