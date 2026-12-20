// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas

/** Durable per-session read families invalidated when a context operation completes. */
export const CONTEXT_OPERATION_REFRESH_KEYS = [
	"session-context",
	"session-context-work",
	"session-usage",
	"session-artifacts",
	"session-tree",
	"session-board",
] as const;

/** Session read families invalidated when session configuration changes or a revision gap opens. */
export const CONFIGURED_REFRESH_KEYS: ReadonlySet<string> = new Set([
	"session-settings",
	"session-connections",
	"session-context",
]);

/**
 * Matches a query whose first key segment is an exact member of `topics` and whose second segment is
 * `sessionId`, ignoring any trailing segments (matching TanStack's non-exact `[topic, sessionId]`
 * prefix filter without ever matching neighbor prefixes such as `session-context-push`).
 */
export function matchesSessionReadPrefix(
	queryKey: readonly unknown[],
	sessionId: string,
	topics: ReadonlySet<string>,
): boolean {
	const [topic, id] = queryKey;
	return typeof topic === "string" && topics.has(topic) && id === sessionId;
}
