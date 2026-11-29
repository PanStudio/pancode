// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas

/**
 * TypeBox-free leaf for telemetry DTO version, topics, and fact references (#434 §11.2).
 * Kept separate from `dto.ts` so boot-path callers never evaluate the full DTO schema graph.
 */

export const TELEMETRY_DTO_VERSION = 1;

const FACT_METRICS = [
	"calls",
	"attempts",
	"neverSent",
	"sentUnsettled",
	"settledNoUsage",
	"settled",
	"incomplete",
	"input",
	"output",
	"cacheRead",
	"cacheWrite",
	"cacheWrite1h",
	"reasoning",
	"prompt",
	"total",
	"usd",
	"apiCalls",
	"unmeteredCalls",
	"ttft",
	"firstToken",
	"modelTime",
	"settle",
	"admissionWait",
	"requestBytes",
	"websocketFailures",
	"sseFallbacks",
	"rePrefilled",
	"uncachedPrefill",
	"breakUsd",
	"repairRounds",
	"runs",
	"harnessTime",
	"networkTime",
	"toolTime",
	"bookkeepingRounds",
	"roundTripTax",
	"harnessShare",
	"callShare",
	"cacheShare",
	"contextUsed",
	"contextWindow",
	"contextFree",
	"contextReserve",
	"contextShare",
	"contextTokens",
	"runRecords",
	"toolCalls",
	"toolErrors",
] as const;
export type FactMetric = (typeof FACT_METRICS)[number];

/** `cause` selects a closed failure cause, `wait` an admission hold, `cold` an expected cold reason. */
const FACT_GROUPS = [
	"role",
	"model",
	"connection",
	"session",
	"turn",
	"run",
	"cause",
	"wait",
	"cold",
	"category",
	"turns",
] as const;
export type FactGroup = (typeof FACT_GROUPS)[number];

const FACT_SCOPES = ["own", "runs", "session", "lineage", "run", "repo", "process", "context"] as const;
export type FactScope = (typeof FACT_SCOPES)[number];

/**
 * `<scope>:<owner>[/attempt:<attemptId>]#<metric>[@<group>=<key>]`, the key URI-encoded. Scopes: `own` is the calls a
 * session's journal owns; `runs` the worker runs it referenced; `session` both, what the account was charged; `lineage`
 * a session with its fork ancestors; `run` one run journal; `repo` a repository's sessions and runs over a window, owned
 * as `<cwdHash>-<days>d` or `all-<days>d`; `process` the calls one process's journal owns, those no session or run
 * owned. `context` names a session's latest journaled snapshot. The
 * `turns` group names the comma-separated operator turns one prompt ran. `own` and `runs` also take a `repo` owner,
 * splitting its window into the sessions' own calls and the worker
 * runs. An attempt narrows `own`, `run` or `process` to one attempt.
 */
export const REF_PATTERN = new RegExp(
	`^(${FACT_SCOPES.join("|")}):([A-Za-z0-9_-]{1,128})(?:/attempt:(att_[0-9a-f-]{36}))?#(${FACT_METRICS.join("|")})(?:@(${FACT_GROUPS.join("|")})=([^\\s#@/]{1,512}))?$`,
);

export type FactRef = string;
export interface ParsedFactRef {
	scope: FactScope;
	owner: string;
	attemptId?: string;
	metric: FactMetric;
	group?: { by: FactGroup; key: string };
}

export function factRef(parts: ParsedFactRef): FactRef {
	return `${parts.scope}:${parts.owner}${parts.attemptId ? `/attempt:${parts.attemptId}` : ""}#${parts.metric}${
		parts.group ? `@${parts.group.by}=${encodeURIComponent(parts.group.key)}` : ""
	}`;
}

export function parseFactRef(ref: string): ParsedFactRef | null {
	const match = REF_PATTERN.exec(ref);
	if (!match) return null;
	const [, scope, owner, attemptId, metric, by, key] = match;
	let decoded: string | undefined;
	try {
		decoded = key === undefined ? undefined : decodeURIComponent(key);
	} catch {
		// A malformed escape cannot name a group.
		return null;
	}
	return {
		scope: scope as ParsedFactRef["scope"],
		owner: owner as string,
		...(attemptId ? { attemptId } : {}),
		metric: metric as FactMetric,
		...(by && decoded !== undefined ? { group: { by: by as FactGroup, key: decoded } } : {}),
	};
}

export const TELEMETRY_TOPICS = [
	"session",
	"calls",
	"cost",
	"cache",
	"timeline",
	"runs",
	"quota",
	"health",
	"collectives",
] as const;
export type TelemetryTopic = (typeof TELEMETRY_TOPICS)[number];
